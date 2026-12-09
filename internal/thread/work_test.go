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

// jobStatus is job id's status in the actor's state, read through its loop so
// everything the actor did on starting has been done by the time it returns.
func jobStatus(t *testing.T, a *Actor, id string) string {
	t.Helper()
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, j := range s.Jobs {
		if j.ID == id {
			return j.Status
		}
	}
	t.Fatalf("no job %s", id)
	return ""
}

// A thread closed with a shell running and an approval open ends both in its
// log, so opening the transcript afterwards counts neither again.
func TestClosingAThreadWithALiveShellLeavesNothingRunning(t *testing.T) {
	st := openRecoveryStore(t)
	fa := &fakeAdapter{}
	mgr, actor := startRecoveryThread(t, st, fa)
	defer mgr.Shutdown()
	id := actor.ID
	ctx := context.Background()

	startJob(fa, "s1", proto.JobShell, "npm run dev")
	fa.thread().emit(proto.Emit(proto.PermissionRequested, proto.PermissionRequestedPayload{
		RequestID: "r1", TurnID: "t0", ToolCallID: "c1", ToolName: "Bash", Title: "run",
	}))
	waitFor(t, func() bool { return storedWork(t, st, id) == store.Work{S: 1, W: 1} })
	if err := mgr.Close(ctx, id, "closed"); err != nil {
		t.Fatal(err)
	}
	if w := storedWork(t, st, id); w != (store.Work{}) {
		t.Fatalf("stored work after close %+v, want nothing", w)
	}

	view, err := mgr.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if s := jobStatus(t, view, "s1"); s != proto.JobStopped {
		t.Fatalf("closed thread's shell is %q, want stopped", s)
	}
	if s, err := view.State(ctx); err != nil || len(s.Pending) != 0 {
		t.Fatalf("closed thread still asks %+v (%v), want its approval cancelled", s.Pending, err)
	}
	if w, sw := view.Work(), storedWork(t, st, id); w != (store.Work{}) || sw != (store.Work{}) {
		t.Fatalf("reopened closed thread counts %+v (row %+v), want nothing", w, sw)
	}
}

// A thread closed by a server that did not end its jobs on close has a log
// still listing a running shell and an approval nobody answered, and a row
// that may count both. Opening the transcript ends both in the log and counts
// neither.
func TestStaleClosedThreadCountsNothingWhenOpened(t *testing.T) {
	mgr, st, _, id := seedThread(t, "closed",
		proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "s1", Kind: proto.JobShell, Name: "npm run dev", Status: proto.JobRunning}),
		proto.Emit(proto.PermissionRequested, proto.PermissionRequestedPayload{RequestID: "r1", TurnID: "t0", ToolCallID: "c1", ToolName: "Bash", Title: "run"}),
		proto.Emit(proto.ThreadClosed, proto.ThreadClosedPayload{Reason: "closed"}),
	)
	ctx := context.Background()
	if err := st.SetThreadWork(ctx, id, store.Work{S: 1, W: 1}); err != nil {
		t.Fatal(err)
	}
	if err := st.ZeroLiveWork(ctx); err != nil {
		t.Fatal(err)
	}

	view, err := mgr.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if s := jobStatus(t, view, "s1"); s != proto.JobStopped {
		t.Fatalf("shell of a reopened closed thread is %q, want stopped", s)
	}
	if s, err := view.State(ctx); err != nil || len(s.Pending) != 0 {
		t.Fatalf("reopened closed thread still asks %+v (%v), want its approval cancelled", s.Pending, err)
	}
	if w, sw := view.Work(), storedWork(t, st, id); w != (store.Work{}) || sw != (store.Work{}) {
		t.Fatalf("reopened closed thread counts %+v (row %+v), want nothing", w, sw)
	}
}

// Closing a thread no actor holds clears a rollup left counting its work,
// and the transcript opened afterwards ends the shell its log still lists.
func TestClosingAThreadWithNoActorClearsItsWork(t *testing.T) {
	mgr, st, _, id := seedThread(t, "idle",
		proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "s1", Kind: proto.JobShell, Name: "npm run dev", Status: proto.JobRunning}),
		proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "a1", Kind: proto.JobAgent, Name: "review", Status: proto.JobRunning}),
	)
	ctx := context.Background()
	if err := st.SetThreadWork(ctx, id, store.Work{S: 1, A: 1, F: 2}); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Close(ctx, id, "closed"); err != nil {
		t.Fatal(err)
	}
	if w := storedWork(t, st, id); w != (store.Work{F: 2}) {
		t.Fatalf("stored work after closing a thread with no actor %+v, want only its failures", w)
	}

	view, err := mgr.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, j := range []string{"s1", "a1"} {
		if s := jobStatus(t, view, j); s != proto.JobStopped {
			t.Fatalf("job %s of a reopened closed thread is %q, want stopped", j, s)
		}
	}
	// The failures the row claimed are recounted from the log, which has none.
	if w, sw := view.Work(), storedWork(t, st, id); w != (store.Work{}) || sw != (store.Work{}) {
		t.Fatalf("reopened closed thread counts %+v (row %+v), want nothing", w, sw)
	}
}

// After a restart the start's sweep clears a row left counting a shell, and
// opening the thread to read it, which starts no process, does not count the
// dead shell back onto the row.
func TestRestartSweepStaysClearWhenTheThreadIsOpened(t *testing.T) {
	st := openRecoveryStore(t)
	fa := &fakeAdapter{}
	mgr, actor := startRecoveryThread(t, st, fa)
	id := actor.ID
	ctx := context.Background()

	startJob(fa, "s1", proto.JobShell, "npm run dev")
	waitFor(t, func() bool { return storedWork(t, st, id) == store.Work{S: 1} })
	mgr.Shutdown()
	// A crash leaves the rollup the process last wrote.
	if err := st.SetThreadWork(ctx, id, store.Work{S: 1}); err != nil {
		t.Fatal(err)
	}

	mgr2 := newManager(st, func(string, ...any) {}, fa)
	defer mgr2.Shutdown()
	if err := st.ZeroLiveWork(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := mgr2.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if s := jobStatus(t, view, "s1"); s != proto.JobRunning {
		t.Fatalf("viewing rewrote the log: shell is %q, want it left running until a resume", s)
	}
	if w, sw := view.Work(), storedWork(t, st, id); w != (store.Work{}) || sw != (store.Work{}) {
		t.Fatalf("viewed thread counts %+v (row %+v), want nothing: its process is gone", w, sw)
	}
}
