package thread

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// A harness goes on with work of its own when a background task reports, and
// a prompt can reach it in the moment before its turn.started is heard. These
// are the tests for that race: the prompt waits its turn, and nothing is
// reported as a failure.

// resumesOnPrompt makes the next prompt find the harness has just opened turn.
func (s *fakeThread) resumesOnPrompt(turn string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.resumes = turn
}

// runOwnTurn reports the turn the harness opened by itself, start to finish.
func (s *fakeThread) runOwnTurn(turn string) {
	s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: turn}))
	s.mu.Lock()
	s.openTurn = ""
	s.mu.Unlock()
	s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turn, StopReason: proto.StopEndTurn}))
}

// promptSent is the next prompt the harness is sent.
func promptSent(t *testing.T, s *fakeThread) (text, turnID string) {
	t.Helper()
	select {
	case in := <-s.prompts:
		return in.Text, in.TurnID
	case <-time.After(5 * time.Second):
		t.Fatal("no prompt reached the harness")
		return "", ""
	}
}

func wantNoFailure(t *testing.T, a *Actor, st *store.Store) {
	t.Helper()
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range s.Turns {
		if turn.StopReason == proto.StopError {
			t.Fatalf("turn %q failed: %s", turn.Prompt, turn.Error)
		}
	}
	for _, sig := range signalsOf(t, st, a.ID) {
		if sig.Kind == proto.SignalFailed {
			t.Fatalf("a failure was raised: %+v", sig)
		}
	}
	if m, err := st.Thread(context.Background(), a.ID); err != nil || m.FailSeq != 0 {
		t.Fatalf("the row holds failure %d (%v)", m.FailSeq, err)
	}
}

func TestAPromptWaitsForATurnTheHarnessOpenedByItself(t *testing.T) {
	for name, meet := range map[string]func(s *fakeThread){
		// The harness is known to be busy before the prompt goes out.
		"already open": func(s *fakeThread) { s.mu.Lock(); s.openTurn = "own"; s.mu.Unlock() },
		// It opens its turn while the prompt is on its way, and refuses it.
		"opened on the way": func(s *fakeThread) { s.resumesOnPrompt("own") },
	} {
		t.Run(name, func(t *testing.T) {
			_, a, st := signalThread(t, &fakeAdapter{}, "")
			ctx := context.Background()
			sess := fa(t, a)
			meet(sess)

			res, err := a.Prompt(ctx, "also do this", nil, proto.OriginHuman)
			if err != nil || !res.Queued() {
				t.Fatalf("prompt = %+v, %v; want it queued", res, err)
			}
			s, _ := a.State(ctx)
			if len(s.Turns) != 0 || len(s.Queued) != 1 || s.Queued[0].Prompt != "also do this" || s.Queued[0].Origin != proto.OriginHuman || s.Queued[0].Held {
				t.Fatalf("turns %+v queue %+v, want the prompt waiting alone", s.Turns, s.Queued)
			}

			sess.runOwnTurn("own")
			text, turnID := promptSent(t, sess)
			if text != "also do this" {
				t.Fatalf("the harness was sent %q", text)
			}
			sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turnID, StopReason: proto.StopEndTurn}))
			if got := turnOrigins(t, a); !reflect.DeepEqual(got, []proto.Origin{proto.OriginWakeup, proto.OriginHuman}) {
				t.Fatalf("turn origins = %q, want the harness's then the person's", got)
			}
			if s, _ := a.State(ctx); len(s.Queued) != 0 {
				t.Fatalf("still queued: %+v", s.Queued)
			}
			wantNoFailure(t, a, st)
		})
	}
}

// A queued prompt refused as it goes out keeps its place ahead of the ones
// behind it, and none of them is held.
func TestAQueuedPromptRefusedByAResumedHarnessKeepsItsPlace(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)
	if _, err := a.Prompt(ctx, "first", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	_, first := promptSent(t, sess)
	for _, p := range []string{"second", "third"} {
		if res, err := a.Prompt(ctx, p, nil, proto.OriginHuman); err != nil || !res.Queued() {
			t.Fatalf("%s = %+v, %v", p, res, err)
		}
	}
	sess.resumesOnPrompt("own")
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { return sess.OpenTurn() == "own" })
	sess.runOwnTurn("own")
	for _, want := range []string{"second", "third"} {
		text, turnID := promptSent(t, sess)
		if text != want {
			t.Fatalf("the harness was sent %q, want %q", text, want)
		}
		sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turnID, StopReason: proto.StopEndTurn}))
	}
	wantNoFailure(t, a, st)
}

// The same for a schedule: the firing is not spent on a refusal.
func TestAScheduleFiringWaitsForAResumedHarness(t *testing.T) {
	for name, cron := range map[string]string{"one-off": "", "repeating": "*/5 * * * *"} {
		t.Run(name, func(t *testing.T) {
			a, fa, st := newTestActor(t)
			ctx := context.Background()
			p := scheduleInput("tick")
			if cron != "" {
				p = scheduleAt(t, a, proto.ScheduledPrompt{ID: "tick", Prompt: p.Prompt, Cron: cron, TimeZone: "UTC"}, wallMillis(t, "UTC", "2027-01-04 08:58"))
			} else if _, err := a.Schedule(ctx, p); err != nil {
				t.Fatal(err)
			}
			fa.thread().resumesOnPrompt("own")
			if err := a.scheduleTick(ctx, p.DueAt); err != nil {
				t.Fatal(err)
			}
			fa.thread().runOwnTurn("own")
			text, _ := promptSent(t, fa.thread())
			if text != p.Prompt {
				t.Fatalf("the harness was sent %q", text)
			}
			if err := a.scheduleTick(ctx, p.DueAt+1); err != nil {
				t.Fatal(err)
			}
			noFiring(t, fa)
			got := scheduled(t, a, p.ID)
			if got.Error != "" || got.Status == "failed" || got.LastOutcome == "failed" {
				t.Fatalf("schedule = %+v, want no failure on it", got)
			}
			if cron != "" && (got.Status != "pending" || got.DueAt <= p.DueAt) {
				t.Fatalf("schedule = %+v, want it waiting for its next firing", got)
			}
			wantNoFailure(t, a, st)
		})
	}
}

// The server's own continuation of a cut-off turn has nothing to continue
// once the harness is working again.
func TestAContinuationIsDroppedForAResumedHarness(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	sess := fa(t, a)
	sess.resumesOnPrompt("own")
	_, err := a.call(context.Background(), command{kind: cmdPrompt, prompt: "carry on", origin: proto.OriginRecovery, recovery: &proto.TurnRecovery{}})
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("continuation = %v, want ErrBusy", err)
	}
	if s, _ := a.State(context.Background()); len(s.Queued) != 0 || len(s.Turns) != 0 {
		t.Fatalf("turns %+v queue %+v, want nothing left of it", s.Turns, s.Queued)
	}
	wantNoFailure(t, a, st)
}

// A harness that refuses because of a turn the log has already closed is
// stuck, and would refuse every retry: that is a failure, reported once.
func TestAHarnessStuckOnAFinishedTurnIsAFailure(t *testing.T) {
	_, a, _ := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)
	if _, err := a.Prompt(ctx, "first", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	_, first := promptSent(t, sess)
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { s, err := a.State(ctx); return err == nil && s.Phase == "idle" })

	sess.resumesOnPrompt(first)
	if res, err := a.Prompt(ctx, "second", nil, proto.OriginHuman); err == nil {
		t.Fatalf("prompt = %+v, want the refusal", res)
	}
	s, _ := a.State(ctx)
	if n := len(s.Turns); n != 2 || s.Turns[1].StopReason != proto.StopError || len(s.Queued) != 0 {
		t.Fatalf("turns %+v queue %+v, want the second turn failed and nothing queued", s.Turns, s.Queued)
	}
}

// A failure stored under older rules, or since recovered from, is gone after a
// restart; one the person still has to see stays.
func TestSettleFailuresClearsOnlyWhatIsNoLongerOwed(t *testing.T) {
	st := openRecoveryStore(t)
	ctx := context.Background()
	turn := func(id string, origin proto.Origin, stop string) []proto.Emission {
		return []proto.Emission{
			proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: id, Origin: origin}),
			proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: id, StopReason: stop}),
		}
	}
	raise := proto.Emit(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalFailed})
	seed := func(id, parent string, events ...proto.Emission) {
		t.Helper()
		if err := st.CreateThread(ctx, store.ThreadMeta{ID: id, Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle", ParentID: parent}); err != nil {
			t.Fatal(err)
		}
		for _, em := range append([]proto.Emission{proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{})}, events...) {
			if _, err := st.Append(ctx, id, em); err != nil {
				t.Fatal(err)
			}
		}
	}
	seed("own", "", append(turn("t1", proto.OriginHuman, proto.StopError), raise)...)
	seed("child-kickoff", "own", append(turn("t1", proto.OriginKickoff, proto.StopError), raise)...)
	seed("child-human", "own", append(turn("t1", proto.OriginHuman, proto.StopError), raise)...)
	// The signal logged after the turn that got past it, so appending it left
	// the row marked: what a row from an older server looks like.
	recovered := append(turn("t1", proto.OriginHuman, proto.StopError), turn("t2", proto.OriginHuman, proto.StopEndTurn)...)
	seed("recovered", "", append(recovered, raise)...)

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	if err := mgr.SettleFailures(ctx); err != nil {
		t.Fatal(err)
	}
	for id, kept := range map[string]bool{"own": true, "child-kickoff": false, "child-human": true, "recovered": false} {
		if m, err := st.Thread(ctx, id); err != nil || (m.FailSeq != 0) != kept {
			t.Errorf("%s: fail seq %d (%v), want kept %v", id, m.FailSeq, err, kept)
		}
		if _, live := mgr.Peek(id); live {
			t.Errorf("%s was started to look at its failure", id)
		}
	}
}
