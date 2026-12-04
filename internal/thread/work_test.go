package thread

import (
	"context"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

func storedWork(t *testing.T, st *store.Store, id string) store.Work {
	t.Helper()
	meta, err := st.Thread(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Work == nil {
		return store.Work{}
	}
	return *meta.Work
}

// A thread's work rollup is stored as it changes, its list pings are held
// to the debounce, an event that leaves it alone pings nothing, a failed
// shell is not a failure, and a stopped thread keeps only its undismissed
// failed subagents.
func TestWorkRollupIsStoredOnChangeAndDebounced(t *testing.T) {
	st := openRecoveryStore(t)
	fa := &fakeAdapter{}
	mgr, actor := startRecoveryThread(t, st, fa)
	id := actor.ID
	sub, ch := mgr.SubscribeListChanges()
	defer mgr.UnsubscribeList(sub)

	// Three shells in a burst: shells move neither phase nor attention, so
	// only the rollup changes, and its pings are debounced.
	for _, s := range []string{"s1", "s2", "s3"} {
		startJob(fa, s, proto.JobShell, "npm run "+s)
	}
	at, _ := pings(mgr, sub, ch, RollupDebounce+400*time.Millisecond)
	if len(at) == 0 || len(at) > 2 {
		t.Fatalf("%d pings at %v for a burst of rollup changes, want one or two", len(at), at)
	}
	if len(at) == 2 && at[1]-at[0] < RollupDebounce-50*time.Millisecond {
		t.Fatalf("pings at %v, want the second held by the debounce", at)
	}
	if w := storedWork(t, st, id); w != (store.Work{S: 3}) {
		t.Fatalf("stored work %+v, want three shells", w)
	}
	if row, err := mgr.Row(context.Background(), id); err != nil || row.Work == nil || *row.Work != (store.Work{S: 3}) {
		t.Fatalf("row work %+v (%v), want three shells", row.Work, err)
	}

	// Activity on a running shell leaves the rollup as it was.
	fa.thread().emit(proto.Emit(proto.JobUpdated, proto.JobPayload{JobID: "s1", Activity: "compiling"}))
	waitFor(t, func() bool {
		s, err := actor.State(context.Background())
		return err == nil && s.Jobs[0].Activity == "compiling"
	})
	if at, ids := pings(mgr, sub, ch, RollupDebounce+200*time.Millisecond); len(at) != 0 {
		t.Fatalf("an event that changed no work pinged the list: %v", ids)
	}

	// One shell fails, one completes, and a subagent fails; then the thread
	// stops with s3 running.
	startJob(fa, "a1", proto.JobAgent, "review")
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "s1", Status: proto.JobFailed}))
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "s2", Status: proto.JobCompleted}))
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "a1", Status: proto.JobFailed}))
	waitFor(t, func() bool { return storedWork(t, st, id) == store.Work{S: 1, F: 1} })
	mgr.Shutdown()
	if w := storedWork(t, st, id); w != (store.Work{F: 1}) {
		t.Fatalf("stored work after shutdown %+v, want only the failure", w)
	}
}

// Dismissing failed subagents is monotonic and recounts F on the live actor;
// a thread nothing has loaded is brought up to recount.
func TestAckWorkRecountsFailures(t *testing.T) {
	st := openRecoveryStore(t)
	fa := &fakeAdapter{}
	mgr, actor := startRecoveryThread(t, st, fa)
	defer mgr.Shutdown()
	id := actor.ID
	ctx := context.Background()

	startJob(fa, "f1", proto.JobAgent, "test")
	startJob(fa, "f2", proto.JobAgent, "lint")
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "f1", Status: proto.JobFailed}))
	waitFor(t, func() bool { return actor.Work().F == 1 })
	first := actor.Head()
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "f2", Status: proto.JobFailed}))
	waitFor(t, func() bool { return actor.Work().F == 2 })

	if err := mgr.AckWork(ctx, id, first); err != nil {
		t.Fatal(err)
	}
	if w := actor.Work(); w.F != 1 {
		t.Fatalf("F after acking the first failure = %d, want 1", w.F)
	}
	if err := mgr.AckWork(ctx, id, 1); err != nil {
		t.Fatal(err)
	}
	row, err := mgr.Row(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if row.WorkAckSeq != first || row.Work == nil || row.Work.F != 1 {
		t.Fatalf("row after an older ack: ack %d work %+v, want ack %d and F 1", row.WorkAckSeq, row.Work, first)
	}

	// Restarted, the thread sleeps with its failure stored; an ack to the
	// head clears it without anyone opening the thread.
	head := actor.Head()
	mgr.Shutdown()
	mgr2 := newManager(st, func(string, ...any) {}, fa)
	defer mgr2.Shutdown()
	if _, ok := mgr2.Peek(id); ok {
		t.Fatal("thread loaded before the ack")
	}
	if err := mgr2.AckWork(ctx, id, head); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return storedWork(t, st, id).F == 0 })
	if row, err := mgr2.Row(ctx, id); err != nil || (row.Work != nil && row.Work.F != 0) || row.WorkAckSeq != head {
		t.Fatalf("row after acking a sleeping thread: %+v (%v), want F 0 at ack %d", row.Work, err, head)
	}
}

// A rollup stored by a server that counted failed shells and monitors is
// recounted at start from the thread's log, without starting it: the shells
// go, a failed subagent not yet dismissed stays, and one dismissed goes too.
func TestRecountFailuresFixesStoredCounts(t *testing.T) {
	st := openRecoveryStore(t)
	fa := &fakeAdapter{}
	mgr, actor := startRecoveryThread(t, st, fa)
	id := actor.ID
	ctx := context.Background()

	for _, s := range []string{"s1", "s2", "s3"} {
		startJob(fa, s, proto.JobShell, "npm run "+s)
	}
	startJob(fa, "m1", proto.JobMonitor, "watch")
	startJob(fa, "a1", proto.JobAgent, "review")
	for _, j := range []string{"s1", "s2", "s3", "m1", "a1"} {
		fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: j, Status: proto.JobFailed}))
	}
	waitFor(t, func() bool { return actor.Work() == store.Work{F: 1} })
	head := actor.Head()
	mgr.Shutdown()

	restart := func(stored store.Work) (store.Work, bool) {
		t.Helper()
		if err := st.SetThreadWork(ctx, id, stored); err != nil {
			t.Fatal(err)
		}
		mgr := newManager(st, func(string, ...any) {}, fa)
		defer mgr.Shutdown()
		if err := st.ZeroLiveWork(ctx); err != nil {
			t.Fatal(err)
		}
		if err := mgr.RecountFailures(ctx); err != nil {
			t.Fatal(err)
		}
		_, live := mgr.Peek(id)
		return storedWork(t, st, id), live
	}
	if w, live := restart(store.Work{S: 2, F: 46}); w != (store.Work{F: 1}) || live {
		t.Fatalf("recounted %+v (actor started: %v), want the subagent's failure alone and no actor", w, live)
	}
	if err := st.AckWork(ctx, id, head); err != nil {
		t.Fatal(err)
	}
	if w, _ := restart(store.Work{F: 46}); w != (store.Work{}) {
		t.Fatalf("recounted after the ack %+v, want nothing", w)
	}
}
