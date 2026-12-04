package projection

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
)

// apply is add, as the work tests read it. Each event's timestamp is its
// seq*1000 (see event).
func (th *thread) apply(typ string, payload any) int64 {
	th.t.Helper()
	th.seq++
	th.s.Apply(event(th.t, th.seq, typ, payload))
	return th.seq
}

func (th *thread) tool(id, parent, title string) int64 {
	return th.apply(proto.ToolCallStarted, proto.ToolCallStartedPayload{
		TurnID: "t1", ToolCallID: id, ParentToolCallID: parent, Kind: proto.KindExecute, Title: title, Status: proto.StatusInProgress,
	})
}

func (th *thread) startJob(id, call, taskType string) int64 {
	return th.apply(proto.JobStarted, proto.JobPayload{JobID: id, ToolCallID: call, TaskType: taskType, Status: proto.JobRunning})
}

func (th *thread) finishJob(id, status string) int64 {
	return th.apply(proto.JobFinished, proto.JobPayload{JobID: id, Status: status})
}

// subagent opens turn t1 with a Task call c1 whose job is agent a1.
func subagent(t *testing.T) *thread {
	th := newThread(t)
	th.apply(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "go"})
	th.tool("c1", "", "Task: look")
	th.startJob("a1", "c1", "local_agent")
	return th
}

func roundTrip(t *testing.T, s *State) *State {
	t.Helper()
	blob, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	back, err := FromSnapshot(blob)
	if err != nil {
		t.Fatal(err)
	}
	return back
}

// Claude never names a job's parent. A shell a subagent started is placed
// under it through its spawn call: the shell's Bash call runs inside the
// subagent's Task call, which is the subagent's job. It works whichever of
// the job row and its call lands first, and nests a level deeper each time.
func TestJobParentDerivedFromItsSpawnCall(t *testing.T) {
	t.Run("call first", func(t *testing.T) {
		th := subagent(t)
		th.tool("b1", "c1", "sleep 100")
		th.startJob("sh1", "b1", "local_bash")
		if j := th.s.job("sh1"); j.ParentJobID != "a1" || j.Depth != 1 {
			t.Fatalf("shell = %+v, want under a1 at depth 1", j)
		}
	})
	t.Run("job first", func(t *testing.T) {
		th := subagent(t)
		th.startJob("sh1", "b1", "local_bash")
		if j := th.s.job("sh1"); j.ParentJobID != "" {
			t.Fatalf("shell before its call = %+v, want no parent yet", j)
		}
		th.tool("b1", "c1", "sleep 100")
		if j := th.s.job("sh1"); j.ParentJobID != "a1" || j.Depth != 1 {
			t.Fatalf("shell after its call = %+v, want under a1 at depth 1", j)
		}
	})
	t.Run("nested agents", func(t *testing.T) {
		th := subagent(t)
		th.tool("c2", "c1", "Task: deeper")
		th.startJob("a2", "c2", "local_agent")
		th.tool("b1", "c2", "make")
		th.startJob("sh1", "b1", "local_bash")
		if j := th.s.job("sh1"); j.ParentJobID != "a2" || j.Depth != 2 {
			t.Fatalf("shell = %+v, want under a2 at depth 2", j)
		}
	})
	t.Run("a named parent wins", func(t *testing.T) {
		th := subagent(t)
		th.startJob("a9", "", "local_agent")
		th.tool("b1", "c1", "make")
		th.apply(proto.JobStarted, proto.JobPayload{JobID: "sh1", ToolCallID: "b1", ParentJobID: "a9", TaskType: "local_bash"})
		if j := th.s.job("sh1"); j.ParentJobID != "a9" {
			t.Fatalf("shell = %+v, want the parent its row named", j)
		}
	})
	t.Run("the thread's own shell", func(t *testing.T) {
		th := subagent(t)
		th.tool("b1", "", "make")
		th.startJob("sh1", "b1", "local_bash")
		if j := th.s.job("sh1"); j.ParentJobID != "" || j.Depth != 0 {
			t.Fatalf("top-level shell = %+v, want no parent", j)
		}
	})
}

// The spawn-call index survives a snapshot and a clone, so a job starting
// after either still finds its parent; the clone's index is its own.
func TestJobParentAcrossSnapshotAndClone(t *testing.T) {
	th := subagent(t)
	th.s = roundTrip(t, th.s)
	th.tool("b1", "c1", "make")
	th.startJob("sh1", "b1", "local_bash")
	if j := th.s.job("sh1"); j.ParentJobID != "a1" {
		t.Fatalf("after snapshot: shell = %+v, want under a1", j)
	}

	c := th.s.Clone()
	c.Apply(event(t, 100, proto.ToolCallStarted, proto.ToolCallStartedPayload{TurnID: "t1", ToolCallID: "c9", Title: "Task"}))
	c.Apply(event(t, 101, proto.JobStarted, proto.JobPayload{JobID: "a9", ToolCallID: "c9", TaskType: "local_agent"}))
	th.tool("b2", "c9", "make")
	th.startJob("sh2", "b2", "local_bash")
	if j := th.s.job("sh2"); j.ParentJobID != "" {
		t.Fatalf("original found a parent only its clone has: %+v", j)
	}
}

// A snapshot stored by an older projection is refused, so the actor folds the
// whole log again and old threads gain everything derived since.
func TestOldSnapshotIsRefused(t *testing.T) {
	s := New("s1")
	s.SnapshotVersion = 0
	blob, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := FromSnapshot(blob); err != ErrStaleSnapshot {
		t.Fatalf("FromSnapshot(old) error = %v, want ErrStaleSnapshot", err)
	}
	if _, err := FromSnapshot(mustMarshal(t, New("s1"))); err != nil {
		t.Fatalf("FromSnapshot(current) error = %v", err)
	}
}

func mustMarshal(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// Claude reports a Monitor's task as local_bash. Its spawn call's title, the
// tool's name, makes it a monitor, from either side of the job row; a kind
// the adapter stamped holds; and nothing later turns a monitor back into a
// shell.
func TestMonitorTaskIsAMonitor(t *testing.T) {
	t.Run("call first", func(t *testing.T) {
		th := subagent(t)
		th.tool("m1", "", "Monitor")
		th.startJob("bm", "m1", "local_bash")
		if k := th.s.job("bm").Kind; k != proto.JobMonitor {
			t.Fatalf("kind = %q, want monitor", k)
		}
	})
	t.Run("job first", func(t *testing.T) {
		th := subagent(t)
		th.startJob("bm", "m1", "local_bash")
		th.tool("m1", "", "Monitor")
		if k := th.s.job("bm").Kind; k != proto.JobMonitor {
			t.Fatalf("kind = %q, want monitor", k)
		}
	})
	t.Run("a later shell row", func(t *testing.T) {
		th := subagent(t)
		th.apply(proto.JobStarted, proto.JobPayload{JobID: "bm", Kind: proto.JobMonitor, TaskType: "local_bash"})
		th.apply(proto.JobUpdated, proto.JobPayload{JobID: "bm", Kind: proto.JobShell, OutputFile: "/tmp/x"})
		if k := th.s.job("bm").Kind; k != proto.JobMonitor {
			t.Fatalf("kind = %q, want monitor", k)
		}
	})
	t.Run("a Bash call stays a shell", func(t *testing.T) {
		th := subagent(t)
		th.tool("b1", "", "sleep 30")
		th.startJob("sh", "b1", "local_bash")
		if k := th.s.job("sh").Kind; k != proto.JobShell {
			t.Fatalf("kind = %q, want shell", k)
		}
	})
}

// A job records the seq of the event that first finished it; a later
// terminal row merges without moving it, and a reopen clears it.
func TestJobFinishedSeq(t *testing.T) {
	th := subagent(t)
	at := th.finishJob("a1", proto.JobStopped)
	th.apply(proto.JobFinished, proto.JobPayload{JobID: "a1", Status: proto.JobCompleted, Activity: "done"})
	if j := th.s.job("a1"); j.FinishedSeq != at {
		t.Fatalf("finishedSeq = %d, want %d", j.FinishedSeq, at)
	}
	th.apply(proto.JobUpdated, proto.JobPayload{JobID: "a1", Status: proto.JobRunning})
	if j := th.s.job("a1"); j.FinishedSeq != 0 {
		t.Fatalf("finishedSeq after reopen = %d, want 0", j.FinishedSeq)
	}
	// A done status on an update finishes it too.
	at = th.apply(proto.JobUpdated, proto.JobPayload{JobID: "a1", Status: proto.JobFailed})
	if j := th.s.job("a1"); j.FinishedSeq != at {
		t.Fatalf("finishedSeq after failed update = %d, want %d", j.FinishedSeq, at)
	}
}

// A job's last activity is its latest row, or the latest event from its
// spawn call or anything inside it, while it runs.
func TestJobLastActivity(t *testing.T) {
	th := subagent(t)
	if got := th.s.job("a1").LastActivityAt; got != 3000 {
		t.Fatalf("after start = %d, want 3000", got)
	}
	th.tool("r1", "c1", "Read x")
	if got := th.s.job("a1").LastActivityAt; got != 4000 {
		t.Fatalf("after a child tool = %d, want 4000", got)
	}
	th.apply(proto.MessageChunk, proto.MessageChunkPayload{TurnID: "t1", BlockID: "m", Role: "agent", Kind: "text", Delta: "hm", ParentToolCallID: "c1"})
	if got := th.s.job("a1").LastActivityAt; got != 5000 {
		t.Fatalf("after its narration = %d, want 5000", got)
	}
	// A child's update that names no parent still counts, through the item.
	th.apply(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: "r1", OutputDelta: "x"})
	if got := th.s.job("a1").LastActivityAt; got != 6000 {
		t.Fatalf("after a child's output = %d, want 6000", got)
	}
	// Output on the job's own call (a Codex shell) counts.
	th.tool("e1", "", "npm run dev")
	th.startJob("sh", "e1", "shell")
	th.apply(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: "e1", OutputDelta: "ready"})
	if got := th.s.job("sh").LastActivityAt; got != 9000 {
		t.Fatalf("shell after output = %d, want 9000", got)
	}
	// Another job's work does not.
	if got := th.s.job("a1").LastActivityAt; got != 6000 {
		t.Fatalf("a1 after unrelated work = %d, want 6000", got)
	}
	// Nor does a straggler once the job is done.
	th.finishJob("a1", proto.JobCompleted)
	th.apply(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: "r1", Status: proto.StatusCompleted})
	if got := th.s.job("a1").LastActivityAt; got != 10000 {
		t.Fatalf("after a straggler = %d, want 10000 (its finish)", got)
	}
}

// A shell's exit status comes from its finishing row when the harness sends
// one, or from the end of Claude's summary when it does not. An agent's
// summary is never read for one, and a reopen clears it.
func TestJobExitCode(t *testing.T) {
	code := func(j *Job) string {
		if j.ExitCode == nil {
			return "nil"
		}
		return strconv.Itoa(*j.ExitCode)
	}
	th := subagent(t)
	th.startJob("sh1", "", "local_bash")
	th.apply(proto.JobFinished, proto.JobPayload{JobID: "sh1", Status: proto.JobFailed, Activity: `Background command "make" failed with exit code 2`})
	if got := code(th.s.job("sh1")); got != "2" {
		t.Fatalf("from summary = %s, want 2", got)
	}

	seven := 7
	th.startJob("sh2", "", "shell")
	th.apply(proto.JobFinished, proto.JobPayload{JobID: "sh2", Status: proto.JobFailed, ExitCode: &seven, Activity: "exit code 3"})
	if got := code(th.s.job("sh2")); got != "7" {
		t.Fatalf("from the row = %s, want 7", got)
	}

	// The kill lands first with no summary; the notification carries it.
	th.startJob("sh3", "", "local_bash")
	th.finishJob("sh3", proto.JobStopped)
	th.apply(proto.JobFinished, proto.JobPayload{JobID: "sh3", Status: proto.JobStopped, Activity: `Background command "x" completed (exit code 143)`})
	if got := code(th.s.job("sh3")); got != "143" {
		t.Fatalf("from a later summary = %s, want 143", got)
	}

	th.apply(proto.JobFinished, proto.JobPayload{JobID: "a1", Status: proto.JobCompleted, Activity: "ran it (exit code 1)"})
	if got := code(th.s.job("a1")); got != "nil" {
		t.Fatalf("agent = %s, want nil", got)
	}

	th.apply(proto.JobUpdated, proto.JobPayload{JobID: "sh1", Status: proto.JobRunning})
	if got := code(th.s.job("sh1")); got != "nil" {
		t.Fatalf("after reopen = %s, want nil", got)
	}
}

// A permission asked by a tool running inside a subagent names that
// subagent's job; the thread's own tool, and a request whose call is not
// here, name none. It holds across a snapshot.
func TestPendingPermissionNamesItsJob(t *testing.T) {
	th := subagent(t)
	th.tool("w1", "c1", "Write x")
	th.tool("own", "", "rm -rf")
	ask := func(req, call string) {
		th.apply(proto.PermissionRequested, proto.PermissionRequestedPayload{RequestID: req, TurnID: "t1", ToolCallID: call, Title: req})
	}
	ask("r1", "w1")
	ask("r2", "own")
	ask("r3", "missing")
	th.s = roundTrip(t, th.s)
	th.tool("w2", "c1", "Edit y")
	ask("r4", "w2")
	got := map[string]string{}
	for _, p := range th.s.Pending {
		got[p.RequestID] = p.JobID
	}
	want := map[string]string{"r1": "a1", "r2": "", "r3": "", "r4": "a1"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("jobs = %v, want %v", got, want)
	}
}

// OwnWork counts live jobs by kind, and failed subagents after the ack seq.
// A stop or interrupt is not a failure, a reopened failure stops counting,
// and the counts follow a snapshot and a rewind.
func TestOwnWork(t *testing.T) {
	th := subagent(t)
	th.startJob("a2", "", "local_agent")
	th.startJob("sh1", "", "local_bash")
	th.apply(proto.JobStarted, proto.JobPayload{JobID: "m1", Kind: proto.JobMonitor})
	th.startJob("p1", "", "plan")
	check := func(ack int64, a, sh, m, f int) {
		t.Helper()
		ga, gs, gm, gf := th.s.OwnWork(ack)
		if ga != a || gs != sh || gm != m || gf != f {
			t.Fatalf("OwnWork(%d) = %d,%d,%d,%d, want %d,%d,%d,%d", ack, ga, gs, gm, gf, a, sh, m, f)
		}
	}
	check(0, 2, 1, 1, 0)

	f1 := th.finishJob("a1", proto.JobFailed)
	th.finishJob("m1", proto.JobStopped)
	th.finishJob("sh1", proto.JobInterrupted)
	f2 := th.apply(proto.JobUpdated, proto.JobPayload{JobID: "a2", Status: proto.JobFailed})
	check(0, 0, 0, 0, 2)
	check(f1, 0, 0, 0, 1)
	check(f2, 0, 0, 0, 0)

	th.s = roundTrip(t, th.s)
	check(f1, 0, 0, 0, 1)

	// A failure reported running again is not a failure any more.
	th.apply(proto.JobUpdated, proto.JobPayload{JobID: "a2", Status: proto.JobRunning})
	check(0, 1, 0, 0, 1)

	// A rewind past the turn takes its jobs and their counts with it.
	th.apply(proto.ThreadRewound, proto.ThreadRewoundPayload{TurnID: "t1", At: 0})
	check(0, 0, 0, 0, 0)
}

// A job the harness hides, and its own housekeeping, are never listed in
// the work view, so they are never counted either: no running count, no
// failure to dismiss, nothing in the window, the history or its count.
func TestUnlistedJobsAreLeftOutOfWork(t *testing.T) {
	for _, tc := range []struct {
		name  string
		start proto.JobPayload
	}{
		{"hidden", proto.JobPayload{JobID: "x", TaskType: "local_agent", Status: proto.JobRunning, Hidden: true}},
		{"inert", proto.JobPayload{JobID: "x", TaskType: "plan", Status: proto.JobRunning}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			th := newThread(t)
			th.apply(proto.JobStarted, tc.start)
			th.startJob("y", "", "local_agent")
			th.finishJob("y", proto.JobCompleted)
			if a, sh, m, f := th.s.OwnWork(0); a+sh+m+f != 0 {
				t.Fatalf("live: OwnWork = %d,%d,%d,%d, want nothing", a, sh, m, f)
			}
			if jobs, _ := th.s.WorkJobs(0, 0); !reflect.DeepEqual(jobIDs(jobs), []string{"y"}) {
				t.Fatalf("live: WorkJobs = %v, want y alone", jobIDs(jobs))
			}

			th.finishJob("x", proto.JobFailed)
			for _, s := range []*State{th.s, roundTrip(t, th.s)} {
				if a, sh, m, f := s.OwnWork(0); a+sh+m+f != 0 {
					t.Fatalf("failed: OwnWork = %d,%d,%d,%d, want nothing", a, sh, m, f)
				}
				jobs, history := s.WorkJobs(0, 0)
				if !reflect.DeepEqual(jobIDs(jobs), []string{"y"}) || history != 0 {
					t.Fatalf("failed: WorkJobs = %v history %d, want y and 0", jobIDs(jobs), history)
				}
				if _, history := s.WorkJobs(th.seq, th.seq); history != 1 {
					t.Fatalf("failed, viewed: history = %d, want 1 (y)", history)
				}
				if w := s.WireCopyWindow(0, WireWindow{LastViewedSeq: th.seq, WorkAckSeq: 0}); len(w.Jobs) != 0 || w.HistoryCount != 1 {
					t.Fatalf("failed: window = %v history %d, want none and 1", jobIDs(w.Jobs), w.HistoryCount)
				}
				turns, _ := s.WorkHistory(0, 0)
				if len(turns) != 1 || !reflect.DeepEqual(jobIDs(turns[0].Jobs), []string{"y"}) {
					t.Fatalf("failed: history = %+v, want y alone", turns)
				}
			}
		})
	}

	// Hidden on a later row takes back a failure already counted.
	th := newThread(t)
	th.startJob("x", "", "local_agent")
	th.finishJob("x", proto.JobFailed)
	if _, _, _, f := th.s.OwnWork(0); f != 1 {
		t.Fatalf("failed = %d, want 1", f)
	}
	th.apply(proto.JobUpdated, proto.JobPayload{JobID: "x", Hidden: true})
	if _, _, _, f := th.s.OwnWork(0); f != 0 {
		t.Fatalf("failed after hidden = %d, want 0", f)
	}
}

// A shell or monitor that fails is finished work, not a failure: at any depth
// it adds nothing to the failed count and is never held in the window as one.
// It is in the window while it finished since the thread was last viewed, and
// in history after. A failed subagent beside them counts until acked. Neither
// a shell turning out to be a monitor after it failed nor a later row hiding
// it brings a count back.
func TestFailedShellsAndMonitorsAreFinishedWork(t *testing.T) {
	th := subagent(t)
	th.startJob("sh", "", "local_bash")
	th.apply(proto.JobStarted, proto.JobPayload{JobID: "m", Kind: proto.JobMonitor})
	// Run by the subagent: its call runs inside a1's Task call.
	th.tool("b-sub", "c1", "sleep 100")
	th.startJob("sub-sh", "b-sub", "local_bash")
	th.tool("b-mon", "c1", "Monitor")
	th.startJob("sub-mon", "b-mon", "local_bash")
	// Its call lands after it has failed, and says it is a monitor.
	th.startJob("late-mon", "b-late", "local_bash")
	// Hidden by a row after it has failed.
	th.startJob("hid", "", "local_bash")
	viewed := th.seq

	shells := []string{"sh", "m", "sub-sh", "sub-mon", "late-mon", "hid"}
	for _, id := range shells {
		th.finishJob(id, proto.JobFailed)
	}
	th.tool("b-late", "c1", "Monitor")
	th.apply(proto.JobUpdated, proto.JobPayload{JobID: "hid", Hidden: true})
	for id, want := range map[string]string{"sub-sh": proto.JobShell, "sub-mon": proto.JobMonitor, "late-mon": proto.JobMonitor} {
		if j := th.s.job(id); j.Kind != want || j.ParentJobID != "a1" || j.Depth != 1 {
			t.Fatalf("%s = %+v, want a %s under a1 at depth 1", id, j, want)
		}
	}
	finished := []string{"sh", "m", "sub-sh", "sub-mon", "late-mon"}

	for _, s := range []*State{th.s, roundTrip(t, th.s)} {
		if _, _, _, f := s.OwnWork(0); f != 0 {
			t.Fatalf("failed = %d, want 0", f)
		}
		// Since viewed, with nothing acked: in the window as finished work.
		jobs, history := s.WorkJobs(viewed, 0)
		if got, want := jobIDs(jobs), append([]string{"a1"}, finished...); !reflect.DeepEqual(got, want) || history != 0 {
			t.Fatalf("since viewed: WorkJobs = %v history %d, want %v and 0", got, history, want)
		}
		// Viewed since: out of the window, and in history.
		jobs, history = s.WorkJobs(th.seq, 0)
		if got := jobIDs(jobs); !reflect.DeepEqual(got, []string{"a1"}) || history != len(finished) {
			t.Fatalf("viewed: WorkJobs = %v history %d, want a1 and %d", got, history, len(finished))
		}
		turns, _ := s.WorkHistory(0, 0)
		var got []string
		for _, tu := range turns {
			got = append(got, jobIDs(tu.Jobs)...)
		}
		slices.Sort(got)
		want := slices.Clone(finished)
		slices.Sort(want)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("history = %v, want %v", got, want)
		}
	}

	// The subagent that ran them failing is a failure, until it is acked.
	f := th.finishJob("a1", proto.JobFailed)
	if _, _, _, n := th.s.OwnWork(0); n != 1 {
		t.Fatalf("agent failed: failed = %d, want 1", n)
	}
	if jobs, _ := th.s.WorkJobs(th.seq, 0); !reflect.DeepEqual(jobIDs(jobs), []string{"a1"}) {
		t.Fatalf("agent failed, viewed: WorkJobs = %v, want a1 held", jobIDs(jobs))
	}
	if _, _, _, n := th.s.OwnWork(f); n != 0 {
		t.Fatalf("agent failed, acked: failed = %d, want 0", n)
	}
	if jobs, _ := th.s.WorkJobs(th.seq, f); len(jobs) != 0 {
		t.Fatalf("agent failed, acked and viewed: WorkJobs = %v, want none", jobIDs(jobs))
	}
}

// The snapshot's work window holds live jobs, failed subagents not yet dismissed,
// the newest jobs finished since the thread was last viewed, the jobs the
// transcript window spawned, and their ancestors. Everything else finished
// is counted as history, never sent.
func TestWireCopyWindowHoldsTheWorkWindow(t *testing.T) {
	th := newThread(t)
	th.apply(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t0", Prompt: "go"})
	// Old, finished before the user last looked.
	th.apply(proto.ToolCallStarted, proto.ToolCallStartedPayload{TurnID: "t0", ToolCallID: "c-old", Title: "Task: old", Status: proto.StatusInProgress})
	th.startJob("old", "c-old", "local_agent")
	th.finishJob("old", proto.JobCompleted)
	th.startJob("old-shell", "", "local_bash")
	th.finishJob("old-shell", proto.JobCompleted)
	th.startJob("old-fail", "", "local_agent")
	acked := th.finishJob("old-fail", proto.JobFailed)
	th.apply(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t0", StopReason: proto.StopEndTurn})
	th.apply(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "more"})
	th.tool("c-parent", "", "Task: parent")
	th.startJob("parent", "c-parent", "local_agent")
	th.finishJob("parent", proto.JobCompleted)
	viewed := th.seq
	// Since.
	th.startJob("new-fail", "", "local_agent")
	th.finishJob("new-fail", proto.JobFailed)
	th.startJob("new-shell", "", "local_bash")
	th.finishJob("new-shell", proto.JobCompleted)
	th.tool("b-live", "c-parent", "sleep")
	th.startJob("live", "b-live", "local_bash")
	// A failure after the ack.
	th.startJob("fail2", "", "local_agent")
	th.finishJob("fail2", proto.JobFailed)

	w := th.s.WireCopyWindow(1, WireWindow{LastViewedSeq: viewed, WorkAckSeq: acked})
	// The transcript window is turn t1, so the only job it spawned is
	// parent's (b-live, a settled call's child, is left out).
	want := []string{"parent", "new-fail", "new-shell", "live", "fail2"}
	if got := jobIDs(w.Jobs); !reflect.DeepEqual(got, want) {
		t.Fatalf("jobs = %v, want %v", got, want)
	}
	if w.HistoryCount != 3 {
		t.Fatalf("historyCount = %d, want 3 (old, old-shell, old-fail)", w.HistoryCount)
	}
	if w.SnapshotVersion != 0 {
		t.Fatalf("snapshotVersion = %d, want unset", w.SnapshotVersion)
	}

	// GET …/work has no transcript window: only the work rules and the
	// ancestors of what they keep.
	jobs, history := th.s.WorkJobs(17, 21)
	if got := jobIDs(jobs); !reflect.DeepEqual(got, []string{"parent", "live", "fail2"}) {
		t.Fatalf("WorkJobs = %v, want parent live fail2", got)
	}
	if history != 5 {
		t.Fatalf("WorkJobs history = %d, want 5", history)
	}
}

// Jobs finished since the thread was last viewed are capped at the newest
// WorkSinceViewed; the rest are history. Unacked failed subagents are not
// capped.
func TestWorkJobsCapsWhatFinishedSince(t *testing.T) {
	th := newThread(t)
	for i := range WorkSinceViewed + 5 {
		id := "j" + strconv.Itoa(i)
		th.startJob(id, "", "local_bash")
		th.finishJob(id, proto.JobCompleted)
	}
	for i := range 3 {
		id := "f" + strconv.Itoa(i)
		th.startJob(id, "", "local_agent")
		th.finishJob(id, proto.JobFailed)
	}
	jobs, history := th.s.WorkJobs(0, 0)
	if len(jobs) != WorkSinceViewed+3 || history != 5 {
		t.Fatalf("jobs = %d, history = %d; want %d and 5", len(jobs), history, WorkSinceViewed+3)
	}
	if jobs[0].ID != "j5" {
		t.Fatalf("oldest kept = %s, want j5", jobs[0].ID)
	}
}

// History pages back through finished jobs by finish, newest first, grouped
// by the turn that started them, with the turn's start seq. The cursor walks
// every job exactly once.
func TestWorkHistoryPages(t *testing.T) {
	th := newThread(t)
	t1 := th.apply(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "go"})
	th.startJob("a", "", "local_bash")
	th.startJob("b", "", "local_bash")
	th.startJob("live", "", "local_bash")
	th.apply(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopEndTurn})
	t2 := th.apply(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Prompt: "more"})
	th.startJob("c", "", "local_bash")
	th.finishJob("a", proto.JobCompleted)
	th.finishJob("c", proto.JobFailed)
	th.finishJob("b", proto.JobStopped)

	type group struct {
		turn string
		seq  int64
		jobs []string
	}
	flat := func(turns []WorkTurn) []group {
		out := []group{}
		for _, t := range turns {
			out = append(out, group{t.TurnID, t.TurnSeq, jobIDs(t.Jobs)})
		}
		return out
	}
	turns, next := th.s.WorkHistory(0, 0)
	if want := []group{{"t1", t1, []string{"b", "a"}}, {"t2", t2, []string{"c"}}}; !reflect.DeepEqual(flat(turns), want) || next != 0 {
		t.Fatalf("all = %+v next %d, want %+v", flat(turns), next, want)
	}

	var seen []string
	before := int64(0)
	for range 4 {
		turns, next = th.s.WorkHistory(before, 2)
		for _, g := range turns {
			seen = append(seen, jobIDs(g.Jobs)...)
		}
		if next == 0 {
			break
		}
		before = next
	}
	if !reflect.DeepEqual(seen, []string{"b", "c", "a"}) {
		t.Fatalf("paged = %v, want b c a", seen)
	}
}

// A job's output activity is the later of its own and its output file's
// last write.
func TestOutputActivity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "out")
	if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	wrote := time.UnixMilli(5_000_000)
	if err := os.Chtimes(path, wrote, wrote); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		job  Job
		want int64
	}{
		{Job{LastActivityAt: 1000, OutputFile: path}, 5_000_000},
		{Job{LastActivityAt: 9_000_000, OutputFile: path}, 9_000_000},
		{Job{LastActivityAt: 1000, OutputFile: path + "-gone"}, 1000},
		{Job{LastActivityAt: 1000}, 1000},
	} {
		if got := OutputActivity(tc.job); got != tc.want {
			t.Errorf("OutputActivity(%+v) = %d, want %d", tc.job, got, tc.want)
		}
	}
}

// A job row goes to a client with the parent the projection derived written
// in, since the subagent's call that says it may not be in the client's copy.
// A row that named its own parent, and one for a job with none, go unchanged.
func TestWithJobParent(t *testing.T) {
	th := subagent(t)
	th.tool("b1", "c1", "sleep 100")
	th.startJob("sh1", "b1", "local_bash")
	th.tool("b2", "", "make")
	th.startJob("sh2", "b2", "local_bash")
	parentOf := func(ev proto.Event) string {
		t.Helper()
		var p proto.JobPayload
		if err := json.Unmarshal(ev.Payload, &p); err != nil {
			t.Fatal(err)
		}
		return p.ParentJobID
	}
	for _, typ := range []string{proto.JobStarted, proto.JobUpdated, proto.JobFinished} {
		ev := event(t, 99, typ, proto.JobPayload{JobID: "sh1", Status: proto.JobRunning})
		if got := parentOf(th.s.WithJobParent(ev)); got != "a1" {
			t.Errorf("%s for sh1: parent %q, want a1", typ, got)
		}
	}
	own := event(t, 99, proto.JobUpdated, proto.JobPayload{JobID: "sh2"})
	if got := th.s.WithJobParent(own); string(got.Payload) != string(own.Payload) {
		t.Errorf("top-level job's row changed: %s", got.Payload)
	}
	named := event(t, 99, proto.JobUpdated, proto.JobPayload{JobID: "sh1", ParentJobID: "a9"})
	if got := parentOf(th.s.WithJobParent(named)); got != "a9" {
		t.Errorf("row naming a9 now names %q", got)
	}
	unknown := event(t, 99, proto.JobUpdated, proto.JobPayload{JobID: "nope"})
	if got := th.s.WithJobParent(unknown); string(got.Payload) != string(unknown.Payload) {
		t.Errorf("unknown job's row changed: %s", got.Payload)
	}
}

// A subagent resumed by SendMessage keeps its Task call: the resume's row
// names the SendMessage call, but the agent's new work still runs inside the
// Task call, so a shell it starts nests under it — after a snapshot too — and
// its finish settles the calls it left mid-flight.
func TestResumedSubagentKeepsItsSpawnCall(t *testing.T) {
	th := subagent(t)
	th.tool("m1", "", "SendMessage")
	th.startJob("a1", "m1", "local_agent")
	if j := th.s.job("a1"); j.ToolCallID != "c1" {
		t.Fatalf("resumed agent's call = %q, want c1", j.ToolCallID)
	}
	th.s = roundTrip(t, th.s)
	th.tool("b1", "c1", "sleep 100")
	th.startJob("sh1", "b1", "local_bash")
	if j := th.s.job("sh1"); j.ParentJobID != "a1" {
		t.Fatalf("resumed agent's shell = %+v, want under a1", j)
	}
	th.tool("r1", "c1", "Read")
	th.finishJob("a1", proto.JobCompleted)
	if it, _ := th.s.ItemByID("r1"); it.Status != proto.StatusCancelled {
		t.Fatalf("agent's call after it finished = %q, want cancelled", it.Status)
	}
}
