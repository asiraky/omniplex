package thread

import (
	"context"
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// signalThread is a live thread on the fake harness, delegated by parent
// when that is set.
func signalThread(t *testing.T, fa *fakeAdapter, parent string) (*Manager, *Actor, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "signals.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ctx := context.Background()
	meta := store.ThreadMeta{ID: "signals", Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle", ParentID: parent}
	if err := st.CreateThread(ctx, meta); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Append(ctx, meta.ID, proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness})); err != nil {
		t.Fatal(err)
	}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(mgr.Shutdown)
	a, err := mgr.Get(ctx, meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return fa.thread() != nil })
	return mgr, a, st
}

// signalsOf is every signal the thread's log has raised, oldest first.
func signalsOf(t *testing.T, st *store.Store, id string) []proto.SignalPayload {
	t.Helper()
	evs, err := st.ReadEvents(context.Background(), id, 0, 10000)
	if err != nil {
		t.Fatal(err)
	}
	var out []proto.SignalPayload
	for _, ev := range evs {
		if ev.Type != proto.SignalRaised {
			continue
		}
		var p proto.SignalPayload
		if err := json.Unmarshal(ev.Payload, &p); err != nil {
			t.Fatal(err)
		}
		out = append(out, p)
	}
	return out
}

// seqOf is the seq of the first logged event of typ that match accepts.
func seqOf(t *testing.T, st *store.Store, id, typ string, match func(json.RawMessage) bool) int64 {
	t.Helper()
	evs, err := st.ReadEvents(context.Background(), id, 0, 10000)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range evs {
		if ev.Type == typ && match(ev.Payload) {
			return ev.Seq
		}
	}
	t.Fatalf("no %s in the log", typ)
	return 0
}

func turnStartedFor(turnID string) func(json.RawMessage) bool {
	return func(raw json.RawMessage) bool {
		var p proto.TurnStartedPayload
		_ = json.Unmarshal(raw, &p)
		return p.TurnID == turnID
	}
}

func requestSeq(t *testing.T, st *store.Store, id string) int64 {
	t.Helper()
	m, err := st.Thread(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return m.RequestSeq
}

func turnOrigins(t *testing.T, a *Actor) []proto.Origin {
	t.Helper()
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var out []proto.Origin
	for _, turn := range s.Turns {
		out = append(out, turn.Origin)
	}
	return out
}

// A prompt queued behind a running turn keeps who sent it, and the turn it
// starts is theirs: a parent's message does not become a person's request.
func TestAQueuedPromptCarriesWhoSentItToItsTurn(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)

	if _, err := a.Prompt(ctx, "first", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	first := <-sess.prompts
	res, err := a.Prompt(ctx, "from the parent", nil, proto.OriginKickoff)
	if err != nil || !res.Queued() {
		t.Fatalf("prompt behind a running turn = %+v, %v; want queued", res, err)
	}
	s, _ := a.State(ctx)
	if len(s.Queued) != 1 || s.Queued[0].Origin != proto.OriginKickoff {
		t.Fatalf("queue = %+v", s.Queued)
	}

	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	<-sess.prompts
	if got := turnOrigins(t, a); !reflect.DeepEqual(got, []proto.Origin{proto.OriginHuman, proto.OriginKickoff}) {
		t.Fatalf("turn origins = %v", got)
	}
	if got, want := requestSeq(t, st, a.ID), seqOf(t, st, a.ID, proto.TurnStarted, turnStartedFor(first.TurnID)); got != want {
		t.Fatalf("request seq = %d, want the human turn's %d", got, want)
	}
}

// A harness reports a steer it reads as a turn of its own, or as read into a
// running one, naming only the queue entry. Who sent it comes from the entry,
// and is in the payload by the time the store reads it.
func TestASteerTakesItsSendersOrigin(t *testing.T) {
	steered := func(t *testing.T) (*Actor, *fakeThread, *store.Store, string, string) {
		t.Helper()
		_, a, st := signalThread(t, &fakeAdapter{steer: true}, "")
		ctx := context.Background()
		sess := fa(t, a)
		if _, err := a.Prompt(ctx, "carry on", nil, proto.OriginKickoff); err != nil {
			t.Fatal(err)
		}
		first := <-sess.prompts
		if _, err := a.Prompt(ctx, "also this", nil, proto.OriginHuman); err != nil {
			t.Fatal(err)
		}
		steer := <-sess.prompts
		if steer.QueueID == "" {
			t.Fatalf("steer = %+v", steer)
		}
		return a, sess, st, first.TurnID, steer.QueueID
	}

	t.Run("read after its turn ended", func(t *testing.T) {
		a, sess, st, first, queueID := steered(t)
		sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first, StopReason: proto.StopEndTurn}))
		sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Prompt: "also this", QueueID: queueID}))
		waitFor(t, func() bool { return len(turnOrigins(t, a)) == 2 })
		if got := turnOrigins(t, a); !reflect.DeepEqual(got, []proto.Origin{proto.OriginKickoff, proto.OriginHuman}) {
			t.Fatalf("turn origins = %v", got)
		}
		if got, want := requestSeq(t, st, a.ID), seqOf(t, st, a.ID, proto.TurnStarted, turnStartedFor("t2")); got != want {
			t.Fatalf("request seq = %d, want the steer's turn %d", got, want)
		}
	})

	t.Run("read into the running turn", func(t *testing.T) {
		a, sess, st, first, queueID := steered(t)
		sess.emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: queueID, TurnID: first}))
		var want int64
		waitFor(t, func() bool {
			evs, _ := st.ReadEvents(context.Background(), a.ID, 0, 10000)
			for _, ev := range evs {
				if ev.Type == proto.PromptInjected {
					want = ev.Seq
				}
			}
			return want != 0
		})
		if got := requestSeq(t, st, a.ID); got != want {
			t.Fatalf("request seq = %d, want the injection's %d", got, want)
		}
	})
}

// A turn the harness opens with no prompt behind it is the thread waking by
// itself, which owes nobody a done.
func TestATurnTheHarnessStartsItselfIsAWakeup(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	sess := fa(t, a)
	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "w1"}))
	waitFor(t, func() bool { return len(turnOrigins(t, a)) == 1 })
	if got := turnOrigins(t, a); got[0] != proto.OriginWakeup {
		t.Fatalf("origin = %q, want wakeup", got[0])
	}
	if requestSeq(t, st, a.ID) != 0 {
		t.Fatal("a wakeup was recorded as a request")
	}
	if settled, err := a.SettleRequest(context.Background(), requestSeq(t, st, a.ID)); err != nil || settled {
		t.Fatalf("settle after a wakeup = %v, %v; want nothing owed", settled, err)
	}
}

// harnessTurn runs one turn the harness starts by itself to its finish.
func harnessTurn(t *testing.T, a *Actor, sess *fakeThread, id, reply string, fin proto.TurnFinishedPayload) {
	t.Helper()
	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: id}))
	if reply != "" {
		sess.emit(agentText(id, id+"-b", reply))
	}
	fin.TurnID = id
	sess.emit(proto.Emit(proto.TurnFinished, fin))
	waitFor(t, func() bool {
		s, _ := a.State(context.Background())
		i := s.TurnIndex(id)
		return i >= 0 && s.Turns[i].Done
	})
}

// Each finished turn raises what it tells the person, and only that: a tick
// that found nothing raises nothing, and a failure that repeats is one
// failure until a turn gets through.
func TestAFinishedTurnRaisesItsSignals(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	sess := fa(t, a)
	end := proto.TurnFinishedPayload{StopReason: proto.StopEndTurn}
	failed := proto.TurnFinishedPayload{StopReason: proto.StopError, Error: "usage limit"}
	update := proto.SignalPayload{Kind: proto.SignalUpdate}

	steps := []struct {
		reply string
		fin   proto.TurnFinishedPayload
		want  []proto.SignalPayload
	}{
		{"Fixed the flaky test and pushed.", end, []proto.SignalPayload{update}},
		{"No change.", end, nil},
		{"", failed, []proto.SignalPayload{{Kind: proto.SignalFailed, Text: "usage limit"}}},
		{"", failed, nil},
		{"CI is green.\n\nShall I merge it?", end, []proto.SignalPayload{{Kind: proto.SignalAsk, Text: "Shall I merge it?"}, update}},
		{"", failed, []proto.SignalPayload{{Kind: proto.SignalFailed, Text: "usage limit"}}},
	}
	var want []proto.SignalPayload
	for i, step := range steps {
		harnessTurn(t, a, sess, "w"+string(rune('1'+i)), step.reply, step.fin)
		want = append(want, step.want...)
		if got := signalsOf(t, st, a.ID); !reflect.DeepEqual(got, want) {
			t.Fatalf("after turn %d: signals = %+v, want %+v", i+1, got, want)
		}
	}
	m, err := st.Thread(context.Background(), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if m.FailSeq == 0 || m.AskSeq == 0 || m.UpdateSeq == 0 {
		t.Fatalf("row signal seqs = fail %d ask %d update %d", m.FailSeq, m.AskSeq, m.UpdateSeq)
	}
}

// A delegated thread's closing question is for its parent, which reads its
// prose; the person is not asked.
func TestADelegatedThreadAsksNobody(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "the-parent")
	harnessTurn(t, a, fa(t, a), "w1", "Which branch should I use?", proto.TurnFinishedPayload{StopReason: proto.StopEndTurn})
	if got := signalsOf(t, st, a.ID); !reflect.DeepEqual(got, []proto.SignalPayload{{Kind: proto.SignalUpdate}}) {
		t.Fatalf("signals = %+v, want an update only", got)
	}
}

// A turn the server's own restart cut is not a failure to tell anyone of:
// recovery carries the work on.
func TestATurnARestartCutRaisesNothing(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	harnessTurn(t, a, fa(t, a), "w1", "", proto.TurnFinishedPayload{StopReason: proto.StopError, Error: "server restarted during turn", Failure: proto.FailureRestart})
	if got := signalsOf(t, st, a.ID); len(got) != 0 {
		t.Fatalf("signals = %+v", got)
	}
}

// A human request is settled once: the first SettleRequest raises done and
// pushes the list, the next finds nothing owed until the person asks again.
func TestSettleRequestRaisesDoneOncePerRequest(t *testing.T) {
	mgr, a, st := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)

	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || settled {
		t.Fatalf("settle before any request = %v, %v", settled, err)
	}
	ask := func(text string) {
		t.Helper()
		if _, err := a.Prompt(ctx, text, nil, proto.OriginHuman); err != nil {
			t.Fatal(err)
		}
		in := <-sess.prompts
		sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: in.TurnID, StopReason: proto.StopEndTurn}))
		waitFor(t, func() bool { s, _ := a.State(ctx); return s.Phase == "idle" })
	}
	ask("do the thing")

	sub, ch := mgr.SubscribeList()
	defer mgr.UnsubscribeList(sub)
	select {
	case <-ch:
	default:
	}
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || !settled {
		t.Fatalf("settle of an owed request = %v, %v", settled, err)
	}
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal("the done signal never reached the list broadcast")
	}
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || settled {
		t.Fatalf("second settle = %v, %v; want nothing owed", settled, err)
	}
	m, err := st.Thread(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if m.DoneSeq <= m.RequestSeq {
		t.Fatalf("done seq %d does not follow request seq %d", m.DoneSeq, m.RequestSeq)
	}

	ask("and another")
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || !settled {
		t.Fatalf("settle of the next request = %v, %v", settled, err)
	}
	var dones int
	for _, s := range signalsOf(t, st, a.ID) {
		if s.Kind == proto.SignalDone {
			dones++
		}
	}
	if dones != 2 {
		t.Fatalf("done signals = %d, want one per request", dones)
	}
}

// Work started for a request holds its done: a subagent for as long as it
// runs, a shell or monitor until ShellHold after it started. Work from before
// the request holds nothing.
func TestRequestHoldReadsTheJobsARequestStarted(t *testing.T) {
	_, a, _ := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)
	since := proto.NowMillis()
	hold := func(since int64) (bool, int64) {
		t.Helper()
		h, until, err := a.RequestHold(ctx, since)
		if err != nil {
			t.Fatal(err)
		}
		return h, until
	}
	if h, _ := hold(since); h {
		t.Fatal("a thread with no jobs holds")
	}

	sess.emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "sh", Kind: proto.JobShell, Status: proto.JobRunning}))
	waitFor(t, func() bool { s, _ := a.State(ctx); return len(s.Jobs) == 1 })
	s, _ := a.State(ctx)
	if h, until := hold(since); !h || until != s.Jobs[0].StartedAt+projection.ShellHold.Milliseconds() {
		t.Fatalf("shell hold = %v until %d", h, until)
	}

	sess.emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "ag", Kind: proto.JobAgent, Status: proto.JobRunning}))
	waitFor(t, func() bool { s, _ := a.State(ctx); return len(s.Jobs) == 2 })
	if h, until := hold(since); !h || until != 0 {
		t.Fatalf("subagent hold = %v until %d; want open-ended", h, until)
	}
	if h, _ := hold(proto.NowMillis() + 1000); h {
		t.Fatal("jobs from before the request held it")
	}
}

// fa is the fake harness thread behind a live actor.
func fa(t *testing.T, a *Actor) *fakeThread {
	t.Helper()
	s, ok := a.sess.(*fakeThread)
	if ok {
		return s
	}
	if st, ok := a.sess.(steerThread); ok {
		return st.fakeThread
	}
	t.Fatalf("session is %T", a.sess)
	return nil
}

// A thread opened only to be looked at runs no harness, so the jobs its log
// left open after a restart hold nothing.
func TestRequestHoldWithoutAHarnessHoldsNothing(t *testing.T) {
	mgr, _, _, id := seedThread(t, "background",
		proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "ag", Kind: proto.JobAgent, Status: proto.JobRunning}))
	a, err := mgr.View(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if h, until, err := a.RequestHold(context.Background(), 0); err != nil || h || until != 0 {
		t.Fatalf("hold = %v until %d, %v; want none", h, until, err)
	}
}

// A job ending on an idle thread moves no attention, but may be the last
// thing a request waited on, so the list hears of it.
func TestAJobEndingPushesTheList(t *testing.T) {
	mgr, a, _ := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)
	sess.emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "sh", Kind: proto.JobShell, Status: proto.JobRunning}))
	waitFor(t, func() bool { s, _ := a.State(ctx); return len(s.Jobs) == 1 })

	sub, ch := mgr.SubscribeList()
	defer mgr.UnsubscribeList(sub)
	select {
	case <-ch:
	default:
	}
	sess.emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "sh", Status: proto.JobCompleted}))
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal("the job's end never reached the list broadcast")
	}
}

// humanTurn sends a person's prompt and has the harness end its turn with
// stop reason stop.
func humanTurn(t *testing.T, a *Actor, sess *fakeThread, text, stop string) {
	t.Helper()
	ctx := context.Background()
	if _, err := a.Prompt(ctx, text, nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	in := <-sess.prompts
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: in.TurnID, StopReason: stop}))
	waitFor(t, func() bool { s, _ := a.State(ctx); return s.Phase == "idle" })
}

func signalKinds(t *testing.T, st *store.Store, id string) []proto.SignalKind {
	t.Helper()
	var out []proto.SignalKind
	for _, s := range signalsOf(t, st, id) {
		if s.Kind == proto.SignalDone || s.Kind == proto.SignalStopped {
			out = append(out, s.Kind)
		}
	}
	return out
}

// The server judges a thread settled from a list read a moment before the
// actor hears of it. A thread that has moved on since, or whose request's
// work is still to carry on, raises nothing; the next look judges it afresh.
func TestSettleRequestRaisesNothingForAThreadThatHasMovedOn(t *testing.T) {
	future := func() int64 { return time.Now().Add(time.Hour).UnixMilli() }
	for _, c := range []struct {
		name string
		// setup leaves a request owed, and returns the seq the server judged.
		setup func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64
		want  bool
	}{
		{"idle with the request judged", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			humanTurn(t, a, sess, "do it", proto.StopEndTurn)
			return requestSeq(t, st, a.ID)
		}, true},
		{"a newer request since", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			humanTurn(t, a, sess, "do it", proto.StopEndTurn)
			judged := requestSeq(t, st, a.ID)
			humanTurn(t, a, sess, "and this", proto.StopEndTurn)
			return judged
		}, false},
		{"a turn running", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			if _, err := a.Prompt(context.Background(), "do it", nil, proto.OriginHuman); err != nil {
				t.Fatal(err)
			}
			<-sess.prompts
			return requestSeq(t, st, a.ID)
		}, false},
		{"a prompt queued behind a limit", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			hitLimit(t, a, sess, 0, "later")
			if s, _ := a.State(context.Background()); len(s.Queued) != 1 || len(limitSchedules(t, a)) != 0 {
				t.Fatalf("queue %+v, continuations %+v; want one queued and none armed", s.Queued, limitSchedules(t, a))
			}
			return requestSeq(t, st, a.ID)
		}, false},
		{"a usage-limit continuation armed", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			hitLimit(t, a, sess, future(), "")
			if got := limitSchedules(t, a); len(got) != 1 || got[0].Status != "pending" {
				t.Fatalf("continuations = %+v; want one pending", got)
			}
			return requestSeq(t, st, a.ID)
		}, false},
		{"a usage limit with nothing to follow it", func(t *testing.T, a *Actor, sess *fakeThread, st *store.Store) int64 {
			hitLimit(t, a, sess, 0, "")
			return requestSeq(t, st, a.ID)
		}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, a, st := signalThread(t, &fakeAdapter{}, "")
			judged := c.setup(t, a, fa(t, a), st)
			if judged == 0 {
				t.Fatal("no request was recorded")
			}
			settled, err := a.SettleRequest(context.Background(), judged)
			if err != nil || settled != c.want {
				t.Fatalf("settle = %v, %v; want %v", settled, err, c.want)
			}
			var want []proto.SignalKind
			if c.want {
				want = []proto.SignalKind{proto.SignalDone}
			}
			if got := signalKinds(t, st, a.ID); !reflect.DeepEqual(got, want) {
				t.Fatalf("settle signals = %v, want %v", got, want)
			}
		})
	}
}

// A request whose last turn the person stopped settles quietly: whoever
// stopped it already knows. It owes nothing more, and the next request is
// done as usual.
func TestAStoppedRequestSettlesWithoutADone(t *testing.T) {
	_, a, st := signalThread(t, &fakeAdapter{}, "")
	ctx := context.Background()
	sess := fa(t, a)

	humanTurn(t, a, sess, "do it", proto.StopCancelled)
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || !settled {
		t.Fatalf("settle of a stopped request = %v, %v", settled, err)
	}
	if got := signalKinds(t, st, a.ID); !reflect.DeepEqual(got, []proto.SignalKind{proto.SignalStopped}) {
		t.Fatalf("signals = %v, want stopped only", got)
	}
	m, err := st.Thread(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if m.RequestSeq != 0 || m.DoneSeq != 0 {
		t.Fatalf("row after a stop: request %d, done %d; want nothing owed and no done", m.RequestSeq, m.DoneSeq)
	}
	if settled, err := a.SettleRequest(ctx, 0); err != nil || settled {
		t.Fatalf("second settle = %v, %v; want nothing owed", settled, err)
	}

	humanTurn(t, a, sess, "try again", proto.StopEndTurn)
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || !settled {
		t.Fatalf("settle of the next request = %v, %v", settled, err)
	}
	if got := signalKinds(t, st, a.ID); !reflect.DeepEqual(got, []proto.SignalKind{proto.SignalStopped, proto.SignalDone}) {
		t.Fatalf("signals = %v, want stopped then done", got)
	}
}
