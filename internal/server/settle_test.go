package server

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

func TestSettling(t *testing.T) {
	never := func(string) bool { return false }
	none := func(string) int64 { return 0 }
	// The parent's request was made at 1000 and is owed its done.
	parent := func(att string) store.ThreadMeta {
		return store.ThreadMeta{ID: "p", Attention: att, CreatedAt: 1, RequestSeq: 10, RequestAt: 1000}
	}
	kid := func(id, parentID, att string, created int64) store.ThreadMeta {
		return store.ThreadMeta{ID: id, ParentID: parentID, Attention: att, CreatedAt: created}
	}
	idle, working, bg := projection.AttentionNeedsPrompt, projection.AttentionWorking, projection.AttentionBackground
	for _, c := range []struct {
		name       string
		list       []store.ThreadMeta
		wakeDue    []string
		owedAt     map[string]int64
		want       bool
		background []string
	}{
		{name: "idle with nothing below", list: []store.ThreadMeta{parent(idle)}, want: true},
		{name: "its jobs running in the background", list: []store.ThreadMeta{parent(bg)}, want: true},
		{name: "a child made during the request still running", list: []store.ThreadMeta{parent(idle), kid("c", "p", working, 1500)}, owedAt: map[string]int64{"c": 1500}},
		{name: "a child made during the request finished", list: []store.ThreadMeta{parent(idle), kid("c", "p", idle, 1500)}, want: true},
		{name: "a child made during the request finished, its result not yet in", list: []store.ThreadMeta{parent(idle), kid("c", "p", idle, 1500)}, owedAt: map[string]int64{"c": 1500}},
		{name: "a child made before the request still running", list: []store.ThreadMeta{parent(idle), kid("c", "p", working, 500)}, owedAt: map[string]int64{"c": 500}, want: true},
		{name: "a child made before the request sent work during it", list: []store.ThreadMeta{parent(idle), kid("c", "p", working, 500)}, owedAt: map[string]int64{"c": 1200}},
		{name: "a child made before the request sent work during it, its result in", list: []store.ThreadMeta{parent(idle), kid("c", "p", idle, 500)}, want: true},
		{name: "a child waiting on an approval", list: []store.ThreadMeta{parent(idle), kid("c", "p", projection.AttentionNeedsPermission, 1500)}, owedAt: map[string]int64{"c": 1500}},
		{name: "a grandchild made during the request running under an older child", list: []store.ThreadMeta{parent(idle), kid("c", "p", idle, 500), kid("g", "c", working, 1600)}},
		{name: "a finished child with news on its way from its own delegates", list: []store.ThreadMeta{parent(idle), kid("c", "p", idle, 1500)}, wakeDue: []string{"c"}},
		{name: "a wake on its way", list: []store.ThreadMeta{parent(idle)}, wakeDue: []string{"p"}},
		{name: "a child made during the request with only jobs running is its actor's to judge", list: []store.ThreadMeta{parent(idle), kid("c", "p", bg, 1500)}, want: true, background: []string{"c"}},
		{name: "a child made before the request with jobs running", list: []store.ThreadMeta{parent(idle), kid("c", "p", bg, 500)}, want: true},
		{name: "asking the person for permission", list: []store.ThreadMeta{parent(projection.AttentionNeedsPermission)}},
		{name: "in a turn", list: []store.ThreadMeta{parent(working)}},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := settling(c.list, func(id string) bool { return slices.Contains(c.wakeDue, id) }, func(id string) int64 { return c.owedAt[id] })
			i := slices.IndexFunc(got, func(s settleCheck) bool { return s.id == "p" })
			if (i >= 0) != c.want {
				t.Fatalf("settling = %v, want p settled %v", got, c.want)
			}
			if i >= 0 && !slices.Equal(got[i].background, c.background) {
				t.Fatalf("background = %v, want %v", got[i].background, c.background)
			}
		})
	}

	t.Run("already done", func(t *testing.T) {
		m := parent(idle)
		m.DoneSeq = m.RequestSeq
		if got := settling([]store.ThreadMeta{m}, never, none); len(got) != 0 {
			t.Fatalf("settling = %v, want nothing for a request already done", got)
		}
	})
	t.Run("no request", func(t *testing.T) {
		m := parent(idle)
		m.RequestSeq = 0
		if got := settling([]store.ThreadMeta{m}, never, none); len(got) != 0 {
			t.Fatalf("settling = %v, want nothing for a thread nobody asked anything", got)
		}
	})
}

// dones counts the done signals in a thread's log.
func (r *orchRig) dones(id string) int {
	r.t.Helper()
	evs, err := r.st.ReadEvents(context.Background(), id, 0, 1<<20)
	if err != nil {
		r.t.Fatal(err)
	}
	n := 0
	for _, ev := range evs {
		var p proto.SignalPayload
		if ev.Type == proto.SignalRaised && json.Unmarshal(ev.Payload, &p) == nil && p.Kind == proto.SignalDone {
			n++
		}
	}
	return n
}

// idleAfter waits for the thread's latest turn, at least its nth, to end.
func (r *orchRig) idleAfter(id string, n int) {
	r.t.Helper()
	eventually(r.t, id+" goes idle", func() bool {
		d := r.digest(id)
		return d.Turns >= n && d.Last != nil && d.Last.Done
	})
}

func TestARequestThatDelegatesIsDoneOnceWhenItsChildrenHaveFinished(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "HOLD parent", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD parent")
	one := r.delegate(parent, "HOLD one")
	two := r.delegate(parent, "HOLD two")

	// Its turn ends with both children out: nothing is done yet.
	r.h.release(t, "HOLD parent")
	r.idleAfter(parent, 1)
	time.Sleep(3 * wakeWindow)
	if n := r.dones(parent); n != 0 {
		t.Fatalf("%d done signals with both children running", n)
	}

	// One child's result wakes it, and it answers: the other still holds it.
	r.h.release(t, "HOLD one")
	eventually(t, "the first wake", func() bool { return len(r.wakes(parent)) == 1 })
	r.idleAfter(parent, 2)
	time.Sleep(3 * wakeWindow)
	if n := r.dones(parent); n != 0 {
		t.Fatalf("%d done signals with a child still running", n)
	}

	r.h.release(t, "HOLD two")
	eventually(t, "the second wake", func() bool { return len(r.wakes(parent)) == 2 })
	eventually(t, "done", func() bool { return r.dones(parent) == 1 })
	time.Sleep(3 * wakeWindow)
	if n := r.dones(parent); n != 1 {
		t.Fatalf("%d done signals, want one", n)
	}
	// What a parent sent its children is not a person's request.
	for _, id := range []string{one, two} {
		if n := r.dones(id); n != 0 {
			t.Fatalf("delegated thread %s raised %d done signals", id, n)
		}
	}
}

// A child the thread delegated before the person asked anything holds
// nothing of theirs: their request is done when its own work is.
func TestAChildFromBeforeARequestDoesNotHoldItsDone(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	r.delegate(parent, "HOLD old")
	time.Sleep(5 * time.Millisecond)
	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "quick", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.idleAfter(parent, 1)
	eventually(t, "done with the older child still running", func() bool { return r.dones(parent) == 1 })
	r.h.release(t, "HOLD old")
}

// A child from an earlier request that the thread sends more work during
// this one holds its done like a child made for it.
func TestAnOlderChildSentWorkDuringARequestHoldsItsDone(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	child := r.delegate(parent, "first")
	eventually(t, "the first result's wake", func() bool { return len(r.wakes(parent)) == 1 })
	r.idleAfter(parent, 1)
	time.Sleep(5 * time.Millisecond)

	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	turns := r.digest(parent).Turns
	if _, err := a.Prompt(ctx, "HOLD parent", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD parent")
	r.ok(parent, "thread_send", map[string]any{"id": child, "prompt": "HOLD again"})
	r.running("HOLD again")
	r.h.release(t, "HOLD parent")
	r.idleAfter(parent, turns+1)
	time.Sleep(3 * wakeWindow)
	if n := r.dones(parent); n != 0 {
		t.Fatalf("%d done signals with the re-tasked child still running", n)
	}

	r.h.release(t, "HOLD again")
	eventually(t, "the second wake", func() bool { return len(r.wakes(parent)) == 2 })
	eventually(t, "done", func() bool { return r.dones(parent) == 1 })
}

// A delegated thread's failure is the parent's to deal with, and it is woken
// with it. Only a turn the person sent there themselves is pushed to them when
// it fails, once per episode.
func TestADelegatedThreadsFailuresArePushedOnlyForThePersonsTurns(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	failures := func(id string) int {
		r.pushMu.Lock()
		defer r.pushMu.Unlock()
		n := 0
		for _, m := range r.pushes {
			if m.ThreadID == id && strings.Contains(m.Title, "failed") {
				n++
			}
		}
		return n
	}
	child := r.delegate(parent, "FAIL one")
	r.idleAfter(child, 1)
	eventually(t, "the parent is woken with the failure", func() bool { return len(r.wakes(parent)) == 1 })
	time.Sleep(3 * wakeWindow)
	if n := failures(child); n != 0 {
		t.Fatalf("%d failure pushes for the parent's own turn, want none", n)
	}
	if m, err := r.st.Thread(context.Background(), child); err != nil || m.FailSeq != 0 {
		t.Fatalf("the row holds failure %d (%v), want none", m.FailSeq, err)
	}

	a, err := r.mgr.Get(context.Background(), child)
	if err != nil {
		t.Fatal(err)
	}
	mine := func(prompt string, turns int) {
		t.Helper()
		if _, err := a.Prompt(context.Background(), prompt, nil, proto.OriginHuman); err != nil {
			t.Fatal(err)
		}
		r.idleAfter(child, turns)
	}
	mine("FAIL two", 2)
	eventually(t, "the person's failure is pushed", func() bool { return failures(child) == 1 })

	// It fails again before any turn succeeds: the same episode.
	mine("FAIL three", 3)
	time.Sleep(3 * wakeWindow)
	if n := failures(child); n != 1 {
		t.Fatalf("%d failure pushes after a second failure in a row, want 1", n)
	}

	// A turn that succeeds ends the episode; the next failure is news.
	mine("fine", 4)
	mine("FAIL four", 5)
	eventually(t, "the new failure is pushed", func() bool { return failures(child) == 2 })
}

// A thread with no actor listed as background is one a restart cut off with
// work out. Recovery carries that work on, so its done waits; the same
// thread once idle is done.
func TestADoneWaitsForRecoveryOnAThreadARestartLeftInTheBackground(t *testing.T) {
	r := newOrchRig(t)
	ctx := context.Background()
	owed := func(id, phase string) {
		t.Helper()
		now := proto.NowMillis()
		meta := store.ThreadMeta{ID: id, Cwd: t.TempDir(), Harness: "orch", Model: "test-model", Mode: "edits", Phase: phase, CreatedAt: now, UpdatedAt: now}
		if err := r.st.CreateThread(ctx, meta); err != nil {
			t.Fatal(err)
		}
		for _, em := range []proto.Emission{
			proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness}),
			proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginHuman}),
			proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopEndTurn}),
		} {
			if _, err := r.st.Append(ctx, id, em); err != nil {
				t.Fatal(err)
			}
		}
		if _, live := r.mgr.Peek(id); live {
			t.Fatalf("%s is live", id)
		}
	}
	owed("cut-off", "background")
	owed("idle", "idle")

	// One scan settles the idle thread and passes over the cut-off one.
	r.srv.orch.poke()
	eventually(t, "the idle thread's done", func() bool { return r.dones("idle") == 1 })
	if n := r.dones("cut-off"); n != 0 {
		t.Fatalf("%d done signals on a thread a restart left with work out", n)
	}

	if err := r.st.SetPhase(ctx, "cut-off", "idle"); err != nil {
		t.Fatal(err)
	}
	r.srv.orch.poke()
	eventually(t, "the recovered thread's done", func() bool { return r.dones("cut-off") == 1 })
}
