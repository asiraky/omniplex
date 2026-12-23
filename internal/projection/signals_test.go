package projection

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
)

// thread folds events into a State with seqs assigned in order, so a test
// reads as the log it stands for.
type thread struct {
	t   *testing.T
	s   *State
	seq int64
}

func newThread(t *testing.T) *thread { return &thread{t: t, s: New("s1")} }

func (h *thread) add(typ string, payload any) int64 {
	h.seq++
	h.s.Apply(event(h.t, h.seq, typ, payload))
	return h.seq
}

// turn runs one whole turn: started with origin, the final message, and the
// finish with stop reason stop (an error carries errText).
func (h *thread) turn(id string, origin proto.Origin, final, stop, errText string) {
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: id, Origin: origin})
	if final != "" {
		h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: id, Role: "agent", Kind: "text", BlockID: "m-" + id, Delta: final})
	}
	h.add(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: id, StopReason: stop, Error: errText})
}

// signals is what turn id raises, and folds them in as the actor would.
func (h *thread) signals(id string, delegated bool) []proto.SignalPayload {
	out := TurnSignals(h.s, id, delegated)
	for _, sig := range out {
		h.add(proto.SignalRaised, sig)
	}
	return out
}

func kinds(sigs []proto.SignalPayload) []proto.SignalKind {
	out := []proto.SignalKind{}
	for _, s := range sigs {
		out = append(out, s.Kind)
	}
	return out
}

func wantKinds(t *testing.T, step string, got []proto.SignalPayload, want ...proto.SignalKind) {
	t.Helper()
	if want == nil {
		want = []proto.SignalKind{}
	}
	if k := kinds(got); !reflect.DeepEqual(k, want) {
		t.Fatalf("%s: signals %v, want %v (%+v)", step, k, want, got)
	}
}

// A usage limit that fails every tick of a loop is one failure, not one per
// tick. An interrupt neither ends the episode nor starts one; a clean turn
// ends it, and the next failure is news again.
func TestTurnSignalsFailOncePerEpisode(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginWakeup, "", proto.StopError, "usage limit")
	got := h.signals("t1", false)
	wantKinds(t, "first failure", got, proto.SignalFailed)
	if got[0].Text != "usage limit" {
		t.Fatalf("failed signal text = %q, want the error", got[0].Text)
	}

	h.turn("t2", proto.OriginWakeup, "", proto.StopError, "usage limit")
	wantKinds(t, "repeat failure", h.signals("t2", false))

	h.turn("t3", proto.OriginHuman, "", proto.StopCancelled, "")
	if !h.s.Failing {
		t.Fatal("an interrupt ended the failure episode")
	}
	h.turn("t4", proto.OriginWakeup, "", proto.StopError, "usage limit")
	wantKinds(t, "failure after an interrupt", h.signals("t4", false))

	h.turn("t5", proto.OriginWakeup, "Back to work: the build passes now.", proto.StopEndTurn, "")
	if h.s.Failing {
		t.Fatal("a clean turn did not end the failure episode")
	}
	h.signals("t5", false)
	h.turn("t6", proto.OriginWakeup, "", proto.StopError, "usage limit")
	wantKinds(t, "failure in a new episode", h.signals("t6", false), proto.SignalFailed)
}

// Somebody stopped a cancelled turn, so it raises nothing, even ending on a
// question.
func TestTurnSignalsCancelledRaisesNothing(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginHuman, "Shall I go on?", proto.StopCancelled, "")
	wantKinds(t, "cancelled", h.signals("t1", false))
}

func TestTurnSignalsUnknownOrOpenTurnRaisesNothing(t *testing.T) {
	h := newThread(t)
	wantKinds(t, "unknown turn", TurnSignals(h.s, "ghost", false))
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1"})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", Role: "agent", Kind: "text", BlockID: "b", Delta: "Shall I?"})
	wantKinds(t, "open turn", TurnSignals(h.s, "t1", false))
}

// Each distinct closing question asks once; the same one at the end of every
// later tick does not ask again, though what came before it may still be an
// update.
func TestTurnSignalsAskOncePerQuestion(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginWakeup, "Found two failing tests in auth.\n\nShall I fix them?", proto.StopEndTurn, "")
	got := h.signals("t1", false)
	wantKinds(t, "first ask", got, proto.SignalAsk, proto.SignalUpdate)
	if got[0].Text != "Shall I fix them?" {
		t.Fatalf("ask text = %q, want the closing paragraph", got[0].Text)
	}

	h.turn("t2", proto.OriginWakeup, "Found a third failing test.\n\nShall I fix them?", proto.StopEndTurn, "")
	wantKinds(t, "same question again", h.signals("t2", false), proto.SignalUpdate)

	h.turn("t3", proto.OriginWakeup, "Fixed.\n\n**Want me to push it?**", proto.StopEndTurn, "")
	wantKinds(t, "new question in markdown", h.signals("t3", false), proto.SignalAsk, proto.SignalUpdate)
}

// A question the agent went on past is not left open.
func TestTurnSignalsQuestionMidMessageIsNotAnAsk(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginWakeup, "Why did it fail?\n\nA stale lockfile. Regenerated it.", proto.StopEndTurn, "")
	wantKinds(t, "answered question", h.signals("t1", false), proto.SignalUpdate)
}

// A turn the person started owes them a done, so its final is no quiet
// update; it still asks what it leaves open.
func TestTurnSignalsUpdateIsForTurnsTheThreadStarted(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginHuman, "Regenerated the lockfile.", proto.StopEndTurn, "")
	wantKinds(t, "human turn", h.signals("t1", false))
	h.turn("t2", proto.OriginHuman, "Built it.\n\nShall I deploy?", proto.StopEndTurn, "")
	wantKinds(t, "human turn ending on a question", h.signals("t2", false), proto.SignalAsk)
	for _, origin := range []proto.Origin{proto.OriginScheduled, proto.OriginWakeup, proto.OriginTask, proto.OriginChildResult, proto.OriginRecovery, proto.OriginKickoff} {
		id := "t-" + string(origin)
		h.turn(id, origin, "Report from "+string(origin)+": three tests fixed.", proto.StopEndTurn, "")
		wantKinds(t, string(origin), h.signals(id, false), proto.SignalUpdate)
	}
}

// A loop that alternates between open questions asks each one once, not
// again whenever it comes back round.
func TestTurnSignalsEachDistinctQuestionAsksOnce(t *testing.T) {
	h := newThread(t)
	a, b := "Merge PR 12?", "Merge PR 13?"
	for i, q := range []string{a, b, a, b, a} {
		id := "t" + string(rune('1'+i))
		h.turn(id, proto.OriginScheduled, "Checked the queue, tick "+id+".\n\n"+q, proto.StopEndTurn, "")
		want := []proto.SignalKind{proto.SignalUpdate}
		if i < 2 {
			want = []proto.SignalKind{proto.SignalAsk, proto.SignalUpdate}
		}
		wantKinds(t, id+" "+q, h.signals(id, false), want...)
	}
	// It forgets only the oldest past maxAsked.
	for i := range maxAsked {
		h.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalAsk, Text: "Other question " + string(rune('A'+i)) + "?"})
	}
	h.turn("t9", proto.OriginScheduled, "Again.\n\n"+a, proto.StopEndTurn, "")
	wantKinds(t, "past the cap", h.signals("t9", false), proto.SignalAsk, proto.SignalUpdate)
}

// A delegated thread's question is its parent's to answer.
func TestTurnSignalsDelegatedNeverAsks(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginKickoff, "Tests are red.\n\nShall I fix them?", proto.StopEndTurn, "")
	wantKinds(t, "delegated", h.signals("t1", true), proto.SignalUpdate)
}

// A failure in a delegated thread goes to the parent, which is woken with it,
// so only a turn the person sent there themselves raises one. A parent's
// failures before it do not swallow it, and the parent getting its own turn
// through ends it.
func TestADelegatedFailureIsTheParentsUnlessThePersonSentTheTurn(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginKickoff, "", proto.StopError, "usage limit")
	wantKinds(t, "the kickoff failing", h.signals("t1", true))
	if h.s.FailureOwed(true) {
		t.Fatal("a kickoff that failed is owed to the person")
	}
	// What an older server logged, which told the person about it anyway.
	old := newThread(t)
	old.turn("t1", proto.OriginKickoff, "", proto.StopError, "usage limit")
	old.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalFailed})
	if old.s.FailureOwed(true) || !old.s.FailureOwed(false) {
		t.Fatal("a raised failure is owed only where nobody delegated the thread")
	}

	h.turn("t2", proto.OriginHuman, "", proto.StopError, "usage limit")
	wantKinds(t, "the person's own turn failing", h.signals("t2", true), proto.SignalFailed)
	h.turn("t3", proto.OriginKickoff, "", proto.StopError, "usage limit")
	wantKinds(t, "the parent failing after", h.signals("t3", true))
	if !h.s.FailureOwed(true) {
		t.Fatal("the parent's failure hid the person's")
	}

	h.turn("t4", proto.OriginKickoff, "All good now.", proto.StopEndTurn, "")
	if h.s.FailureOwed(true) {
		t.Fatal("still owed after a turn that worked")
	}
}

// Rewinding the failed turn away ends its episode: nothing in the thread
// failed any more, and the next failure is news.
func TestRewindingAFailedTurnEndsItsEpisode(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginHuman, "Built it.", proto.StopEndTurn, "")
	h.turn("t2", proto.OriginHuman, "", proto.StopError, "limit")
	h.signals("t2", false)
	h.add(proto.ThreadRewound, proto.ThreadRewoundPayload{TurnID: "t2", At: len(h.s.Items)})
	if h.s.FailureOwed(false) {
		t.Fatal("the rewound failure is still owed")
	}
	h.turn("t3", proto.OriginHuman, "", proto.StopError, "limit")
	wantKinds(t, "a failure after the rewind", h.signals("t3", false), proto.SignalFailed)
}

// A loop's "nothing happened" ticks raise nothing; a short message only
// starts the no-op list, so a long report that opens "Still" is an update.
func TestTurnSignalsNoOpTicksRaiseNothing(t *testing.T) {
	h := newThread(t)
	for i, text := range []string{"No change.", "**Still progressing** — 3 of 5 encodes done.", "Waiting on CI", "…"} {
		id := "noop" + string(rune('a'+i))
		h.turn(id, proto.OriginWakeup, text, proto.StopEndTurn, "")
		wantKinds(t, text, h.signals(id, false))
	}
	long := "Still on it. " + strings.Repeat("Recorded S2E01 and checked the levels on every track. ", 4)
	h.turn("long", proto.OriginWakeup, long, proto.StopEndTurn, "")
	wantKinds(t, "long report", h.signals("long", false), proto.SignalUpdate)
}

// The same final message as the turn before is not news, even with a failed
// tick between them; anything else substantive is.
func TestTurnSignalsRepeatIsNotAnUpdate(t *testing.T) {
	h := newThread(t)
	report := "S2E01 and S3E01 are recording."
	h.turn("t1", proto.OriginWakeup, report, proto.StopEndTurn, "")
	wantKinds(t, "first report", h.signals("t1", false), proto.SignalUpdate)
	h.turn("t2", proto.OriginWakeup, "s2e01 and  S3E01 are recording", proto.StopEndTurn, "")
	wantKinds(t, "repeat", h.signals("t2", false))
	h.turn("t3", proto.OriginWakeup, "", proto.StopError, "overloaded")
	h.signals("t3", false)
	h.turn("t4", proto.OriginWakeup, report, proto.StopEndTurn, "")
	wantKinds(t, "repeat after a failure", h.signals("t4", false))
	h.turn("t5", proto.OriginWakeup, "S2E01 is done; S3E01 still recording.", proto.StopEndTurn, "")
	wantKinds(t, "news", h.signals("t5", false), proto.SignalUpdate)
}

// The final message is the turn's own last prose: not a subagent's, not a
// thought, not a message from another turn.
func TestFinalTextIsTheTurnsLastTopLevelText(t *testing.T) {
	h := newThread(t)
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1"})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", Role: "agent", Kind: "text", BlockID: "a", Delta: "first"})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", Role: "agent", Kind: "text", BlockID: "b", Delta: "last"})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", Role: "agent", Kind: "thought", BlockID: "c", Delta: "hmm"})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", Role: "agent", Kind: "text", BlockID: "d", Delta: "sub", ParentToolCallID: "task1"})
	if got := h.s.FinalText("t1"); got != "last" {
		t.Fatalf("FinalText = %q, want last", got)
	}
	if got := h.s.FinalText("t2"); got != "" {
		t.Fatalf("FinalText of an unknown turn = %q", got)
	}
}

func TestJobHold(t *testing.T) {
	const since, min = int64(100_000), int64(60_000)
	shellCap, grace := ShellHold.Milliseconds(), WakeGrace.Milliseconds()
	running := func(kind string, startedAt int64) Job {
		return Job{ID: kind, Kind: kind, Status: proto.JobRunning, StartedAt: startedAt}
	}
	finished := func(kind string, startedAt, finishedAt int64) Job {
		return Job{ID: kind, Kind: kind, Status: proto.JobCompleted, StartedAt: startedAt, FinishedAt: finishedAt}
	}
	for _, c := range []struct {
		name      string
		jobs      []Job
		now       int64
		hold      bool
		wantUntil int64
	}{
		{name: "nothing", now: since},
		{name: "agent", jobs: []Job{running(proto.JobAgent, since)}, now: since + time.Hour.Milliseconds(), hold: true},
		{name: "monitor within its cap", jobs: []Job{running(proto.JobMonitor, since+1)}, now: since, hold: true, wantUntil: since + 1 + shellCap},
		{name: "monitor past its cap", jobs: []Job{running(proto.JobMonitor, since)}, now: since + shellCap},
		{name: "monitor with an agent is open-ended", jobs: []Job{running(proto.JobMonitor, since), running(proto.JobAgent, since)}, now: since, hold: true},
		{name: "agent from an earlier request", jobs: []Job{running(proto.JobAgent, since-1)}, now: since},
		{name: "finished agent", jobs: []Job{finished(proto.JobAgent, since, since)}, now: since + grace},
		{name: "inert", jobs: []Job{running(proto.JobInert, since)}, now: since},
		{name: "shell within its cap", jobs: []Job{running(proto.JobShell, since)}, now: since + min, hold: true, wantUntil: since + shellCap},
		{name: "latest shell deadline", jobs: []Job{running(proto.JobShell, since+5*min), running(proto.JobShell, since)}, now: since + min, hold: true, wantUntil: since + 5*min + shellCap},
		{name: "shell past its cap", jobs: []Job{running(proto.JobShell, since)}, now: since + shellCap},
		{name: "one shell expired, one not", jobs: []Job{running(proto.JobShell, since), running(proto.JobShell, since+10*min)}, now: since + shellCap + min, hold: true, wantUntil: since + 10*min + shellCap},
		{name: "shell with an agent is open-ended", jobs: []Job{running(proto.JobShell, since), running(proto.JobAgent, since)}, now: since, hold: true},
		{name: "agent just finished, its wake turn not yet open", jobs: []Job{finished(proto.JobAgent, since, since+min)}, now: since + min + 1, hold: true, wantUntil: since + min + grace},
		{name: "shell finished past the grace", jobs: []Job{finished(proto.JobShell, since, since+min)}, now: since + min + grace},
		{name: "finished agent from an earlier request", jobs: []Job{finished(proto.JobAgent, since-1, since+min)}, now: since + min},
		{name: "a finished shell's grace outlasts a running shell's cap", jobs: []Job{running(proto.JobShell, since), finished(proto.JobShell, since, since+shellCap-1)}, now: since + shellCap, hold: true, wantUntil: since + shellCap - 1 + grace},
		{name: "finished inert", jobs: []Job{finished(proto.JobInert, since, since+min)}, now: since + min},
	} {
		t.Run(c.name, func(t *testing.T) {
			hold, until := JobHold(&State{Jobs: c.jobs}, since, c.now)
			if hold != c.hold || until != c.wantUntil {
				t.Fatalf("JobHold = %v, %d; want %v, %d", hold, until, c.hold, c.wantUntil)
			}
		})
	}
}

// Only a human request owes a done; a turn the thread started by itself
// leaves an owed done owed and a settled one settled.
func TestRequestFromHumanTurnsOnly(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginWakeup, "tick", proto.StopEndTurn, "")
	if h.s.Owed() || h.s.RequestSeq != 0 {
		t.Fatalf("a wakeup owes a done: request %d", h.s.RequestSeq)
	}
	req := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginHuman})
	h.add(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t2", StopReason: proto.StopEndTurn})
	if !h.s.Owed() || h.s.RequestSeq != req || h.s.RequestAt != req*1000 {
		t.Fatalf("human turn: owed %v, request %d at %d; want seq %d", h.s.Owed(), h.s.RequestSeq, h.s.RequestAt, req)
	}
	h.turn("t3", proto.OriginChildResult, "both children done", proto.StopEndTurn, "")
	if !h.s.Owed() {
		t.Fatal("a child-result turn paid off the owed done")
	}
	done := h.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalDone})
	if h.s.Owed() || h.s.DoneSeq != done {
		t.Fatalf("after done: owed %v, done %d", h.s.Owed(), h.s.DoneSeq)
	}
	h.turn("t4", proto.OriginScheduled, "tick", proto.StopEndTurn, "")
	if h.s.Owed() {
		t.Fatal("a scheduled turn owes a done")
	}
}

// A turn from a queued prompt takes the entry's origin when its own is empty.
func TestTurnTakesItsQueueEntrysOrigin(t *testing.T) {
	h := newThread(t)
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "q1", Prompt: "go", Origin: proto.OriginHuman})
	start := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", QueueID: "q1"})
	if h.s.Turns[0].Origin != proto.OriginHuman || h.s.RequestSeq != start {
		t.Fatalf("turn origin %q, request %d; want human at %d", h.s.Turns[0].Origin, h.s.RequestSeq, start)
	}

	// The turn's own origin wins over the entry's.
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "q2", Prompt: "go", Origin: proto.OriginHuman})
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", QueueID: "q2", Origin: proto.OriginRecovery})
	if h.s.Turns[1].Origin != proto.OriginRecovery || h.s.RequestSeq != start {
		t.Fatalf("turn origin %q, request %d; want recovery and the request unmoved", h.s.Turns[1].Origin, h.s.RequestSeq)
	}
}

// A human prompt read into a turn the thread started itself is a request; a
// parent's message read the same way is not.
func TestInjectedPromptRequestFollowsItsOrigin(t *testing.T) {
	h := newThread(t)
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginWakeup})
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "k", Prompt: "more", Origin: proto.OriginKickoff})
	h.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "k", TurnID: "t1"})
	if h.s.Owed() {
		t.Fatal("a kickoff read mid-turn owes a done")
	}
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "q", Prompt: "and this", Origin: proto.OriginHuman})
	inj := h.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q", TurnID: "t1"})
	if !h.s.Owed() || h.s.RequestSeq != inj {
		t.Fatalf("human prompt read mid-turn: request %d, want %d", h.s.RequestSeq, inj)
	}
	// The payload's own origin counts even with the entry gone.
	inj2 := h.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "gone", TurnID: "t1", Origin: proto.OriginHuman})
	if h.s.RequestSeq != inj2 {
		t.Fatalf("injection naming its origin: request %d, want %d", h.s.RequestSeq, inj2)
	}
}

// What the signals rest on outlives a snapshot: a restarted actor must not
// re-raise a failure, re-ask a question, or forget a request it owes.
func TestSignalStateSurvivesSnapshot(t *testing.T) {
	h := newThread(t)
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "q", Prompt: "later", Origin: proto.OriginHuman})
	h.turn("t1", proto.OriginHuman, "Built it.", proto.StopEndTurn, "")
	h.signals("t1", false)
	h.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalDone})
	h.turn("t2", proto.OriginHuman, "Done.\n\nShall I deploy?", proto.StopEndTurn, "")
	h.signals("t2", false)
	h.turn("t3", proto.OriginWakeup, "", proto.StopError, "limit")
	h.signals("t3", false)

	blob, err := json.Marshal(h.s)
	if err != nil {
		t.Fatal(err)
	}
	back, err := FromSnapshot(blob)
	if err != nil {
		t.Fatal(err)
	}
	if back.RequestSeq != h.s.RequestSeq || back.RequestAt != h.s.RequestAt || back.DoneSeq != h.s.DoneSeq ||
		!back.Failing || !reflect.DeepEqual(back.Asked, []string{"Shall I deploy?"}) || !back.Owed() {
		t.Fatalf("signal state lost in a snapshot: %+v", back)
	}
	if back.Turns[0].Origin != proto.OriginHuman || back.Queued[0].Origin != proto.OriginHuman {
		t.Fatalf("origins lost in a snapshot: turn %q, queued %q", back.Turns[0].Origin, back.Queued[0].Origin)
	}
	wantKinds(t, "restored failing thread", TurnSignals(back, "t3", false))
}

// A request made while an earlier one is still owed carries it on: the done
// it owes is the earlier one's, so the request keeps its start. Once nothing
// is owed, the next request starts afresh.
func TestARequestWhileOneIsOwedKeepsItsStart(t *testing.T) {
	h := newThread(t)
	first := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginHuman})
	h.add(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "q", Prompt: "and this", Origin: proto.OriginHuman})
	inj := h.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q", TurnID: "t1"})
	if h.s.RequestSeq != inj || h.s.RequestAt != first*1000 {
		t.Fatalf("prompt read mid-request: request %d at %d; want %d at %d", h.s.RequestSeq, h.s.RequestAt, inj, first*1000)
	}
	h.add(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopEndTurn})
	next := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginHuman})
	h.add(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t2", StopReason: proto.StopEndTurn})
	if h.s.RequestSeq != next || h.s.RequestAt != first*1000 {
		t.Fatalf("turn while owed: request %d at %d; want %d at %d", h.s.RequestSeq, h.s.RequestAt, next, first*1000)
	}

	h.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalDone})
	fresh := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t3", Origin: proto.OriginHuman})
	if h.s.RequestSeq != fresh || h.s.RequestAt != fresh*1000 {
		t.Fatalf("request after done: request %d at %d; want %d at %d", h.s.RequestSeq, h.s.RequestAt, fresh, fresh*1000)
	}
}

// A request the person stopped owes nothing, and the next request starts
// afresh.
func TestAStoppedRequestOwesNothing(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginHuman, "", proto.StopCancelled, "")
	h.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalStopped})
	if h.s.Owed() || h.s.RequestSeq != 0 || h.s.DoneSeq != 0 {
		t.Fatalf("after stopped: owed %v, request %d, done %d", h.s.Owed(), h.s.RequestSeq, h.s.DoneSeq)
	}
	next := h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginHuman})
	if !h.s.Owed() || h.s.RequestSeq != next || h.s.RequestAt != next*1000 {
		t.Fatalf("request after a stop: owed %v, request %d at %d; want %d at %d", h.s.Owed(), h.s.RequestSeq, h.s.RequestAt, next, next*1000)
	}
}

// A loop that keeps ending on the same question asks it once, but once the
// person has answered, the same question is news again.
func TestTheSameQuestionAfterAnAnswerAsksAgain(t *testing.T) {
	h := newThread(t)
	h.turn("t1", proto.OriginWakeup, "Built it.\n\nShall I deploy?", proto.StopEndTurn, "")
	wantKinds(t, "first ask", h.signals("t1", false), proto.SignalAsk, proto.SignalUpdate)
	h.turn("t2", proto.OriginWakeup, "Built it again.\n\nShall I deploy?", proto.StopEndTurn, "")
	wantKinds(t, "same question, no answer", h.signals("t2", false), proto.SignalUpdate)
	h.turn("t3", proto.OriginHuman, "Rebuilt with your fix.\n\nShall I deploy?", proto.StopEndTurn, "")
	wantKinds(t, "same question after an answer", h.signals("t3", false), proto.SignalAsk)

	// An answer read into a running turn counts the same.
	h.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t4", Origin: proto.OriginWakeup})
	h.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q", TurnID: "t4", Origin: proto.OriginHuman})
	h.add(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t4", Role: "agent", Kind: "text", BlockID: "m-t4", Delta: "Rebuilt once more.\n\nShall I deploy?"})
	h.add(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t4", StopReason: proto.StopEndTurn})
	wantKinds(t, "same question after an answer read mid-turn", h.signals("t4", false), proto.SignalAsk, proto.SignalUpdate)
}

func TestHoldResult(t *testing.T) {
	const start, ended, minute = int64(100_000), int64(200_000), int64(60_000)
	shellCap, grace := ShellHold.Milliseconds(), WakeGrace.Milliseconds()
	turns := []Turn{
		{ID: "t0", Done: true, StartedAt: start - 10*minute, FinishedAt: start - 9*minute},
		{ID: "t1", Done: true, StartedAt: start, FinishedAt: ended},
	}
	running := func(name, kind string, startedAt int64) Job {
		return Job{ID: name, Name: name, Kind: kind, Status: proto.JobRunning, StartedAt: startedAt}
	}
	finished := func(name, kind string, startedAt, finishedAt int64) Job {
		return Job{ID: name, Name: name, Kind: kind, Status: proto.JobCompleted, StartedAt: startedAt, FinishedAt: finishedAt}
	}
	for _, c := range []struct {
		name      string
		turns     []Turn
		jobs      []Job
		since     int
		now       int64
		wantLive  []string
		wantUntil int64
	}{
		{name: "nothing", now: ended},
		{name: "finished in the millisecond of the turn that answered it", turns: []Turn{
			{ID: "t0", Done: true, StartedAt: start, FinishedAt: start + 1},
			{ID: "t1", Done: true, StartedAt: ended, FinishedAt: ended},
		}, jobs: []Job{finished("tests", proto.JobShell, start, ended)}, since: 0, now: ended},
		{name: "no turns", turns: []Turn{}, jobs: []Job{running("tests", proto.JobShell, start)}, now: ended},
		{name: "turn still running", turns: []Turn{{ID: "t1", StartedAt: start}}, jobs: []Job{running("tests", proto.JobShell, start)}, now: ended},
		{name: "shell within the bound", jobs: []Job{running("tests", proto.JobShell, start+1)}, since: 1, now: ended + minute, wantLive: []string{"tests"}, wantUntil: ended + shellCap},
		{name: "monitor holds like a shell", jobs: []Job{running("ci", proto.JobMonitor, start+1)}, since: 1, now: ended, wantLive: []string{"ci"}, wantUntil: ended + shellCap},
		{name: "shell past the bound is named but holds no more", jobs: []Job{running("tests", proto.JobShell, start)}, since: 1, now: ended + shellCap, wantLive: []string{"tests"}},
		{name: "unnamed job goes by its kind", jobs: []Job{{ID: "x", Kind: proto.JobShell, Status: proto.JobRunning, StartedAt: start}}, since: 1, now: ended, wantLive: []string{proto.JobShell}, wantUntil: ended + shellCap},
		{name: "shell from before the owed turn", jobs: []Job{running("dev server", proto.JobShell, start-10*minute)}, since: 1, now: ended},
		{name: "owed from an earlier turn reaches its shells, bound from the turn they outlived", jobs: []Job{running("dev server", proto.JobShell, start-10*minute)}, since: 0, now: ended, wantLive: []string{"dev server"}, wantUntil: start - 9*minute + shellCap},
		{name: "a later turn does not start the bound again", jobs: []Job{running("dev server", proto.JobShell, start-10*minute)}, since: 0, now: start - 9*minute + shellCap, wantLive: []string{"dev server"}},
		{name: "owed from a turn not yet started counts from the latest", jobs: []Job{running("tests", proto.JobShell, start)}, since: 5, now: ended, wantLive: []string{"tests"}, wantUntil: ended + shellCap},
		{name: "nothing owed: a shell from an earlier request", turns: []Turn{
			{ID: "t0", Origin: proto.OriginKickoff, Done: true, StartedAt: start - 10*minute, FinishedAt: start - 9*minute},
			{ID: "t1", Origin: proto.OriginKickoff, Done: true, StartedAt: start, FinishedAt: ended},
		}, jobs: []Job{running("dev server", proto.JobShell, start-10*minute)}, since: -1, now: ended},
		{name: "nothing owed: the request spans the turns the harness carried on with", turns: []Turn{
			{ID: "t0", Origin: proto.OriginKickoff, Done: true, StartedAt: start - 10*minute, FinishedAt: start - 9*minute},
			{ID: "t1", Origin: proto.OriginTask, Done: true, StartedAt: start, FinishedAt: ended},
		}, jobs: []Job{running("tests", proto.JobShell, start-10*minute)}, since: -1, now: ended, wantLive: []string{"tests"}, wantUntil: start - 9*minute + shellCap},
		{name: "hidden", jobs: []Job{{ID: "h", Name: "h", Kind: proto.JobShell, Status: proto.JobRunning, StartedAt: start, Hidden: true}}, since: 1, now: ended},
		{name: "inert", jobs: []Job{running("plan", proto.JobInert, start)}, since: 1, now: ended},
		{name: "finished during the turn", jobs: []Job{finished("build", proto.JobShell, start, ended-1)}, since: 1, now: ended},
		{name: "finished after the turn, its turn not yet open", jobs: []Job{finished("tests", proto.JobShell, start, ended+minute)}, since: 1, now: ended + minute + 1, wantUntil: ended + minute + grace},
		{name: "finished after the turn, past the grace", jobs: []Job{finished("tests", proto.JobShell, start, ended+minute)}, since: 1, now: ended + minute + grace},
		{name: "one finished, one still out", jobs: []Job{finished("lint", proto.JobShell, start, ended+minute), running("tests", proto.JobShell, start)}, since: 1, now: ended + minute, wantLive: []string{"tests"}, wantUntil: ended + shellCap},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := &State{Turns: turns, Jobs: c.jobs}
			if c.turns != nil {
				s.Turns = c.turns
			}
			h := HoldResult(s, c.since, c.now)
			if !slices.Equal(h.Live, c.wantLive) || h.Until != c.wantUntil || h.Held() != (c.wantUntil > 0) {
				t.Fatalf("HoldResult = %+v; want live %q until %d", h, c.wantLive, c.wantUntil)
			}
		})
	}
}
