package piapp

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
)

// fakeTimers stands in for time.AfterFunc: nothing fires until the test says.
type fakeTimers struct {
	armed []*fakeTimer
}

type fakeTimer struct {
	d       time.Duration
	f       func()
	stopped bool
}

func (ft *fakeTimers) after(d time.Duration, f func()) func() bool {
	t := &fakeTimer{d: d, f: f}
	ft.armed = append(ft.armed, t)
	return func() bool {
		was := !t.stopped
		t.stopped = true
		return was
	}
}

// elapse fires every armed timer due within d, as if d had passed. A stopped
// timer stays quiet; firing one anyway, as a timer racing its Stop can, is
// what fireAll is for.
func (ft *fakeTimers) elapse(d time.Duration) {
	for _, t := range ft.armed {
		if !t.stopped && t.d <= d {
			t.stopped = true
			t.f()
		}
	}
}

func (ft *fakeTimers) fireAll() {
	for _, t := range ft.armed {
		t.f()
	}
}

func shellSession() (*session, *fakeTimers) {
	s := statusSession()
	ft := &fakeTimers{}
	s.after = ft.after
	return s, ft
}

func bashStart(id, command string) string {
	return fmt.Sprintf(`{"type":"tool_execution_start","toolCallId":%q,"toolName":"bash","args":{"command":%q}}`, id, command)
}

func bashUpdate(id, snapshot string) string {
	return fmt.Sprintf(`{"type":"tool_execution_update","toolCallId":%q,"toolName":"bash","partialResult":{"content":[{"type":"text","text":%q}],"details":{}}}`, id, snapshot)
}

func bashEnd(id string, isError bool, text string) string {
	return fmt.Sprintf(`{"type":"tool_execution_end","toolCallId":%q,"toolName":"bash","isError":%t,"result":{"content":[{"type":"text","text":%q}]}}`, id, isError, text)
}

// fold applies emissions to a projection in order, a second apart.
type fold struct {
	state *projection.State
	seq   int64
}

func newFold(t *testing.T) *fold {
	f := &fold{state: projection.New("t")}
	f.apply(t, []proto.Emission{proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1"})})
	return f
}

func (f *fold) apply(t *testing.T, es []proto.Emission) {
	t.Helper()
	for _, e := range es {
		b, err := json.Marshal(e.Payload)
		if err != nil {
			t.Fatal(err)
		}
		f.seq++
		f.state.Apply(proto.Event{Seq: f.seq, Timestamp: f.seq * 1000, Type: e.Type, Payload: b})
	}
}

func (f *fold) job(t *testing.T, id string) projection.Job {
	t.Helper()
	for _, j := range f.state.Jobs {
		if j.ID == id {
			return j
		}
	}
	t.Fatalf("no job %s in %+v", id, f.state.Jobs)
	return projection.Job{}
}

func jobRows(es []proto.Emission, typ string) []proto.JobPayload {
	var out []proto.JobPayload
	for _, e := range es {
		if p, ok := e.Payload.(proto.JobPayload); ok && e.Type == typ {
			out = append(out, p)
		}
	}
	return out
}

// A shell call that ends inside ten seconds is a call, nothing more, and its
// timer cannot make it a job afterwards. Other tools never arm one.
func TestQuickShellCallIsNoJob(t *testing.T) {
	s, ft := shellSession()
	got := feed(t, s,
		bashStart("c1", "ls"),
		`{"type":"tool_execution_start","toolCallId":"c2","toolName":"read","args":{"path":"a.go"}}`,
		bashUpdate("c1", "a.go\n"),
		bashEnd("c1", false, "a.go\n"),
	)
	ft.fireAll()
	got = append(got, pending(s)...)
	if rows := jobRows(got, proto.JobStarted); len(rows) != 0 {
		t.Fatalf("quick call became a job: %+v", rows)
	}
	if len(ft.armed) != 1 {
		t.Fatalf("armed %d timers, want one for the shell call", len(ft.armed))
	}
	for _, e := range got {
		if p, ok := e.Payload.(proto.ToolCallUpdatedPayload); ok && p.OutputDelta != "" {
			t.Fatalf("a call that is no job streamed output: %+v", p)
		}
	}
}

// A shell call still running at ten seconds becomes a running shell job on
// that call. Its streamed output moves the job's last activity, and its
// result finishes it with the exit code pi reports. A failing command is
// not a failed job: the agent already read the result, so there is nothing
// for the user to dismiss.
func TestLongShellCallIsAShellJob(t *testing.T) {
	cases := []struct {
		name   string
		err    bool
		result string
		status string
		exit   *int
	}{
		{"success", false, "tick 1\ntick 2\n", proto.JobCompleted, intp(0)},
		{"non-zero exit", true, "tick 1\ntick 2\n\n\nCommand exited with code 3", proto.JobCompleted, intp(3)},
		{"aborted", true, "tick 1\n\n\nCommand aborted", proto.JobStopped, nil},
		{"timed out", true, "tick 1\n\n\nCommand timed out after 30 seconds", proto.JobCompleted, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, ft := shellSession()
			f := newFold(t)
			f.apply(t, feed(t, s, bashStart("c1", "./watch.sh --long")))
			ft.elapse(9 * time.Second)
			if rows := jobRows(pending(s), proto.JobStarted); len(rows) != 0 {
				t.Fatalf("job before ten seconds: %+v", rows)
			}
			ft.elapse(shellAfter)
			got := pending(s)
			f.apply(t, got)
			j := f.job(t, "t1:c1")
			if j.Kind != proto.JobShell || j.ToolCallID != "t1:c1" || j.Status != proto.JobRunning || j.Name != "./watch.sh --long" {
				t.Fatalf("job = %+v", j)
			}

			before := j.LastActivityAt
			got = feed(t, s, bashUpdate("c1", "tick 1\n"), bashUpdate("c1", "tick 1\ntick 2\n"))
			var deltas []string
			for _, e := range got {
				if p, ok := e.Payload.(proto.ToolCallUpdatedPayload); ok {
					deltas = append(deltas, p.OutputDelta)
				}
			}
			if fmt.Sprint(deltas) != fmt.Sprint([]string{"tick 1\n", "tick 2\n"}) {
				t.Fatalf("output deltas = %q", deltas)
			}
			f.apply(t, got)
			if j := f.job(t, "t1:c1"); j.LastActivityAt <= before {
				t.Fatalf("output did not move the job's activity: %d <= %d", j.LastActivityAt, before)
			}

			got = feed(t, s, bashEnd("c1", c.err, c.result))
			if len(got) != 2 || got[0].Type != proto.ToolCallUpdated || got[1].Type != proto.JobFinished {
				t.Fatalf("end = %+v, want the call's update then the job's finish", got)
			}
			f.apply(t, got)
			j = f.job(t, "t1:c1")
			if j.Status != c.status || fmt.Sprint(deref(j.ExitCode)) != fmt.Sprint(deref(c.exit)) || j.FinishedSeq == 0 {
				t.Fatalf("finished job = %+v (exit %v), want %s exit %v", j, deref(j.ExitCode), c.status, deref(c.exit))
			}
		})
	}
}

// Pi cuts a long output to its tail, so a snapshot need not extend the last:
// only what follows the last one's end is new.
func TestShellOutputAfterTheSnapshotIsCutToItsTail(t *testing.T) {
	for _, c := range []struct{ prev, next, want string }{
		{"", "a\n", "a\n"},
		{"a\nb\n", "a\nb\nc\n", "c\n"},
		{"a\nb\nc\n", "b\nc\nd\ne\n", "d\ne\n"},
		{"a\nb\npart", "b\npartial\n", "ial\n"},
		{"a\nb\n", "x\ny\n", "x\ny\n"},
	} {
		if got := newOutput(c.prev, c.next); got != c.want {
			t.Errorf("newOutput(%q, %q) = %q, want %q", c.prev, c.next, got, c.want)
		}
	}
}

// A promoted call the turn settles without ending — pi died mid-call, or
// broke its own contract — finishes interrupted before the turn does, and a
// timer that fires after cannot raise it again.
func TestShellCallLeftAtTheTurnsEndIsInterrupted(t *testing.T) {
	s, ft := shellSession()
	f := newFold(t)
	f.apply(t, feed(t, s, bashStart("c1", "sleep 600"), bashStart("c2", "sleep 1")))
	ft.armed[0].stopped = true
	ft.armed[0].f()
	got := append(pending(s), feed(t, s, `{"type":"agent_settled"}`)...)
	ft.fireAll()
	got = append(got, pending(s)...)

	var order []string
	for _, e := range got {
		switch p := e.Payload.(type) {
		case proto.JobPayload:
			order = append(order, e.Type+" "+p.JobID+" "+p.Status)
		case proto.TurnFinishedPayload:
			order = append(order, e.Type)
		}
	}
	want := []string{
		proto.JobStarted + " t1:c1 " + proto.JobRunning,
		proto.JobFinished + " t1:c1 " + proto.JobInterrupted,
		proto.TurnFinished,
	}
	if strings.Join(order, ", ") != strings.Join(want, ", ") {
		t.Fatalf("order = %v, want %v", order, want)
	}
	f.apply(t, got)
	if j := f.job(t, "t1:c1"); j.Status != proto.JobInterrupted {
		t.Fatalf("job = %+v", j)
	}
}

func intp(n int) *int { return &n }

func deref(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}
