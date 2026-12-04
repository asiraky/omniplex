package thread

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
)

// A thread restart kills the old process's background work. These cover how
// the agent hears of it (#485): woken on the new process when a subagent or a
// monitor died, told with the next prompt when only shells did.

func isThreadRestartWake(in adapter.PromptInput) bool {
	return strings.HasPrefix(in.Text, threadRestartIntro)
}

// pastLastTurn waits until the clock has moved past the newest turn's start,
// so work killed now is later than the last prompt the agent heard: the log's
// timestamps are milliseconds, and a fast test can land in the same one.
func pastLastTurn(t *testing.T, a *Actor) {
	t.Helper()
	started := lastTurnOf(stateOf(t, a)).StartedAt
	waitFor(t, func() bool { return proto.NowMillis() > started })
}

// startedBefore starts a job before the thread's first request: a request
// stays owed until its done, and projection.JobHold counts only jobs started
// since it began. The job then holds no done of its own, and whatever holds
// it is the restart's doing.
func startedBefore(t *testing.T, a *Actor, fa *fakeAdapter, id, kind, name string) {
	t.Helper()
	startJob(fa, id, kind, name)
	waitJobs(t, a, 1)
	started := stateOf(t, a).Jobs[0].StartedAt
	waitFor(t, func() bool { return proto.NowMillis() > started })
}

func heldNoteOf(t *testing.T, a *Actor) (held, owed string) {
	t.Helper()
	type notes struct{ held, owed string }
	v, err := a.read(context.Background(), func(*projection.State) any {
		return notes{a.heldNote, a.owedPhase()}
	})
	if err != nil {
		t.Fatal(err)
	}
	n := v.(notes)
	return n.held, n.owed
}

func recoveryTurns(s *projection.State) []projection.Turn {
	var out []projection.Turn
	for _, turn := range s.Turns {
		if turn.Recovery != nil {
			out = append(out, turn)
		}
	}
	return out
}

// An idle thread waiting on a subagent or a monitor is woken on the new
// process, told what died, and told the truth about why.
func TestThreadRestartWakesTheAgentForWorkItWasWaitingOn(t *testing.T) {
	for _, kind := range []string{proto.JobAgent, proto.JobMonitor} {
		t.Run(kind, func(t *testing.T) {
			fa := &fakeAdapter{}
			mgr, a, _ := restartSetup(t, fa)
			ctx := context.Background()
			first := runTurn(t, a, fa, "explore", "r1")
			startJob(fa, "j1", kind, "watch the build")
			waitJobs(t, a, 1)
			pastLastTurn(t, a)
			old := fa.thread()

			if pending, err := mgr.RestartThread(ctx, a.ID); err != nil || pending {
				t.Fatalf("restart = pending %v, %v; want done", pending, err)
			}
			if fa.thread() == old {
				t.Fatal("no new process was started")
			}
			in := recvPrompt(t, fa.thread().prompts)
			if !isThreadRestartWake(in) || !strings.Contains(in.Text, "- "+kind+": watch the build") {
				t.Fatalf("wake prompt = %q; want the thread restart's note naming the dead %s", in.Text, kind)
			}
			if strings.Contains(in.Text, restartPrompt) {
				t.Fatalf("wake prompt claims the server restarted: %q", in.Text)
			}
			waitFor(t, func() bool { return len(stateOf(t, a).Turns) == 2 })
			woke := lastTurnOf(stateOf(t, a))
			if woke.ID != in.TurnID {
				t.Fatalf("harness was prompted for turn %q; log started %q", in.TurnID, woke.ID)
			}
			want := proto.TurnRecovery{ResumeOf: first, Attempt: 1, Cause: proto.RecoveryThreadRestart}
			if woke.Recovery == nil || *woke.Recovery != want {
				t.Fatalf("wake turn recovery = %+v; want %+v", woke.Recovery, want)
			}
			noPrompt(t, fa.thread().prompts, 50*time.Millisecond)
		})
	}
}

// Shells alone do not wake the thread, which is then done; the next prompt
// carries their news ahead of what the human wrote.
func TestThreadRestartHoldsShellNewsForTheNextPrompt(t *testing.T) {
	fa := &fakeAdapter{}
	mgr, a, st := restartSetup(t, fa)
	ctx := context.Background()
	startedBefore(t, a, fa, "s1", proto.JobShell, "npm run dev")
	runTurn(t, a, fa, "check the dev server", "r1")
	pastLastTurn(t, a)

	if _, err := mgr.RestartThread(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	noPrompt(t, fa.thread().prompts, 100*time.Millisecond)
	if n := len(stateOf(t, a).Turns); n != 1 {
		t.Fatalf("turns = %d; want no wake", n)
	}
	// Nothing is owed the thread, so the request it was working on settles.
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || !settled {
		t.Fatalf("settle after a shell-only restart = %v, %v; want done", settled, err)
	}

	if _, err := a.Prompt(ctx, "next", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	in := recvPrompt(t, fa.thread().prompts)
	if !strings.Contains(in.Text, "- shell: npm run dev") || !strings.HasSuffix(in.Text, "\n\nnext") {
		t.Fatalf("next prompt = %q; want the shell note ahead of the human's text", in.Text)
	}
}

// A message queued behind a pending restart is the one turn after it, and it
// carries the news: no separate wake. A turn that failed still lets the
// queue run, so the same holds behind one.
func TestQueuedPromptCarriesTheRestartsNewsInsteadOfAWake(t *testing.T) {
	for _, stop := range []string{proto.StopEndTurn, proto.StopError} {
		t.Run(stop, func(t *testing.T) {
			fa := &fakeAdapter{}
			_, a, _ := restartSetup(t, fa)
			ctx := context.Background()
			runTurn(t, a, fa, "first", "r1")
			res, err := a.Prompt(ctx, "work", nil, proto.OriginHuman)
			if err != nil {
				t.Fatal(err)
			}
			old := fa.thread()
			<-old.prompts
			startJob(fa, "j1", proto.JobAgent, "map the auth flow")
			waitJobs(t, a, 1)
			if pending, err := a.Restart(ctx); err != nil || !pending {
				t.Fatalf("restart mid-turn = pending %v, %v; want pending", pending, err)
			}
			if q, err := a.Prompt(ctx, "queued", nil, proto.OriginHuman); err != nil || !q.Queued() {
				t.Fatalf("prompt mid-turn = %+v, %v; want queued", q, err)
			}
			pastLastTurn(t, a)

			old.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: res.TurnID, StopReason: stop}))
			waitFor(t, func() bool { return fa.thread() != old })
			in := recvPrompt(t, fa.thread().prompts)
			if !strings.Contains(in.Text, "- agent: map the auth flow") || !strings.HasSuffix(in.Text, "\n\nqueued") {
				t.Fatalf("first prompt on the new process = %q; want the queued prompt carrying the note", in.Text)
			}
			noPrompt(t, fa.thread().prompts, 100*time.Millisecond)
			s := stateOf(t, a)
			if len(s.Turns) != 3 || len(recoveryTurns(s)) != 0 || lastTurnOf(s).Prompt != "queued" {
				t.Fatalf("turns = %+v; want the queued prompt as the one turn after the restart", s.Turns)
			}
		})
	}
}

// With nothing running, a restart is only a restart.
func TestThreadRestartWithNothingRunningDoesNotWake(t *testing.T) {
	fa := &fakeAdapter{}
	mgr, a, _ := restartSetup(t, fa)
	ctx := context.Background()
	runTurn(t, a, fa, "hello", "r1")
	if _, err := mgr.RestartThread(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	noPrompt(t, fa.thread().prompts, 100*time.Millisecond)
	if n := len(stateOf(t, a).Turns); n != 1 {
		t.Fatalf("turns = %d; want none started", n)
	}
	if held, owed := heldNoteOf(t, a); held != "" || owed != "" {
		t.Fatalf("held %q owed %q; want nothing", held, owed)
	}
}

// A restart whose new process never started has nothing to wake: no turn is
// tried, nothing is owed, and the news waits for the prompt that brings a
// process back. The ordinary start that follows does not wake it either.
func TestFailedThreadRestartHoldsTheNewsInsteadOfWaking(t *testing.T) {
	fa := &fakeAdapter{}
	refusal := errors.New("no prompt snapshot in the transcript")
	mgr, a, _ := restartSetup(t, failRestartAdapter{fakeAdapter: fa, err: refusal})
	ctx := context.Background()
	runTurn(t, a, fa, "explore", "r1")
	startJob(fa, "j1", proto.JobAgent, "map the auth flow")
	waitJobs(t, a, 1)
	pastLastTurn(t, a)

	if _, err := mgr.RestartThread(ctx, a.ID); !errors.Is(err, refusal) {
		t.Fatalf("restart = %v; want the start's error", err)
	}
	held, owed := heldNoteOf(t, a)
	if owed != "" {
		t.Fatalf("owed %q after a failed restart; want no wake planned", owed)
	}
	if !strings.Contains(held, "- agent: map the auth flow") {
		t.Fatalf("held note = %q; want the dead subagent", held)
	}
	if n := len(stateOf(t, a).Turns); n != 1 {
		t.Fatalf("turns = %d; want none started", n)
	}

	b, err := mgr.Get(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	noPrompt(t, fa.thread().prompts, 100*time.Millisecond)
	if _, err := b.Prompt(ctx, "next", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	in := recvPrompt(t, fa.thread().prompts)
	if !strings.Contains(in.Text, "- agent: map the auth flow") || !strings.HasSuffix(in.Text, "\n\nnext") {
		t.Fatalf("next prompt = %q; want the note ahead of the human's text", in.Text)
	}
}

// The new harness reporting the dead jobs as stopped, before the wake or
// after it, neither wakes the thread again nor rewrites what happened to them.
func TestLateStopReportsDoNotWakeTheThreadAgain(t *testing.T) {
	fa := &fakeAdapter{}
	mgr, a, _ := restartSetup(t, fa)
	ctx := context.Background()
	runTurn(t, a, fa, "explore", "r1")
	startJob(fa, "j1", proto.JobAgent, "map the auth flow")
	startJob(fa, "j2", proto.JobAgent, "read the tests")
	waitJobs(t, a, 2)
	pastLastTurn(t, a)

	if _, err := mgr.RestartThread(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	sess := fa.thread()
	sess.emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "j1", Status: proto.JobStopped}))
	in := recvPrompt(t, sess.prompts)
	if !isThreadRestartWake(in) {
		t.Fatalf("first prompt = %q; want the wake", in.Text)
	}
	sess.emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "j2", Status: proto.JobStopped}))
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: in.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		s := stateOf(t, a)
		return s.Phase == "idle" && lastTurnOf(s).ID == in.TurnID && lastTurnOf(s).Done
	})
	noPrompt(t, sess.prompts, 100*time.Millisecond)

	s := stateOf(t, a)
	if n := len(recoveryTurns(s)); n != 1 || len(s.Turns) != 2 {
		t.Fatalf("turns = %d, recoveries %d; want exactly one wake", len(s.Turns), n)
	}
	for _, j := range s.Jobs {
		if j.Status != proto.JobInterrupted {
			t.Fatalf("job %s = %q after the late stop; want interrupted", j.ID, j.Status)
		}
	}
}

// While the wake is owed the request it serves is not done: a wake the
// harness turned away for now is still coming.
func TestOwedWakeHoldsTheDoneSignal(t *testing.T) {
	sa := &scriptedAdapter{fakeAdapter: &fakeAdapter{}}
	sa.script(func(in adapter.PromptInput) error {
		if isThreadRestartWake(in) {
			return errors.New("harness hiccup")
		}
		return nil
	})
	mgr, a, st := restartSetup(t, sa)
	mgr.recoveryRetries = []time.Duration{time.Hour}
	ctx := context.Background()
	startedBefore(t, a, sa.fakeAdapter, "j1", proto.JobAgent, "map the auth flow")
	runTurn(t, a, sa.fakeAdapter, "explore", "r1")
	pastLastTurn(t, a)

	if _, err := mgr.RestartThread(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return sa.callsWhere(isThreadRestartWake) == 1 })
	waitFor(t, func() bool {
		s := stateOf(t, a)
		return len(s.Turns) == 2 && lastTurnOf(s).Done
	})
	if _, owed := heldNoteOf(t, a); owed == "" {
		t.Fatal("the refused wake was dropped; want it kept for a retry")
	}
	if settled, err := a.SettleRequest(ctx, requestSeq(t, st, a.ID)); err != nil || settled {
		t.Fatalf("settle while the wake is owed = %v, %v; want not done", settled, err)
	}
}

// The shape the issue was seen in: a prompt saved mid-turn while a subagent
// runs waits for the turn, and once the restart has happened the thread wakes
// by itself, once, with no prompt queued to carry the news.
func TestPendingRestartWakesTheThreadOnceTheTurnEnds(t *testing.T) {
	fa := &fakeAdapter{}
	_, a, _ := restartSetup(t, fa)
	ctx := context.Background()
	runTurn(t, a, fa, "first", "r1")
	res, err := a.Prompt(ctx, "launch the supervisors", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	old := fa.thread()
	<-old.prompts
	startJob(fa, "j1", proto.JobAgent, "supervise #12")
	waitJobs(t, a, 1)
	if pending, err := a.Restart(ctx); err != nil || !pending {
		t.Fatalf("restart mid-turn = pending %v, %v; want pending", pending, err)
	}
	pastLastTurn(t, a)

	old.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: res.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { return fa.thread() != old })
	in := recvPrompt(t, fa.thread().prompts)
	if !isThreadRestartWake(in) || !strings.Contains(in.Text, "- agent: supervise #12") {
		t.Fatalf("first prompt on the new process = %q; want the wake naming the dead subagent", in.Text)
	}
	noPrompt(t, fa.thread().prompts, 100*time.Millisecond)
	s := stateOf(t, a)
	if woke := recoveryTurns(s); len(woke) != 1 || woke[0].Recovery.Cause != proto.RecoveryThreadRestart || woke[0].Recovery.ResumeOf != res.TurnID {
		t.Fatalf("recovery turns = %+v; want one thread-restart wake resuming %q", woke, res.TurnID)
	}
}
