package codexapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
)

// commandItem is a unified-exec commandExecution item as codex-cli 0.169.0
// sends it: the shell-wrapped command, the parsed one, and its process.
func commandItem(thread, turn, id, status string, exit *int) string {
	item := map[string]any{
		"type": "commandExecution", "id": id, "processId": "7192", "source": "unifiedExecStartup",
		"command":        "/bin/bash -lc 'for i in 1 2 3; do echo tick $i; sleep 6; done; exit 3'",
		"commandActions": []any{map[string]any{"type": "unknown", "command": "for i in 1 2 3; do echo tick $i; sleep 6; done; exit 3"}},
		"cwd":            "/repo", "status": status, "exitCode": exit,
	}
	if status != "inProgress" {
		item["aggregatedOutput"] = "tick 1\ntick 2\ntick 3\n"
	}
	b, _ := json.Marshal(map[string]any{"threadId": thread, "turnId": turn, "item": item})
	return string(b)
}

func commandOutput(thread, turn, id, text string) string {
	return fmt.Sprintf(`{"threadId":%q,"turnId":%q,"itemId":%q,"delta":%q}`, thread, turn, id, text)
}

func exitCode(n int) *int { return &n }

// fold applies emissions to a projection in order, each a second apart.
type fold struct {
	state *projection.State
	seq   int64
}

func newFold() *fold { return &fold{state: projection.New("t")} }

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

func (f *fold) tool(t *testing.T, id string) projection.Item {
	t.Helper()
	it, ok := f.state.ItemByID(id)
	if !ok {
		t.Fatalf("no item %s", id)
	}
	return it
}

// A command still running when its turn ends — an interrupted turn too: codex
// does not kill it — is a background shell. It becomes a job before the
// turn's finish, so the call keeps running; its output keeps the job live;
// and the item completing at process exit finishes the job with the exit
// code. A command that finished inside its turn is no job.
func TestCommandOutlivingItsTurnIsAShellJob(t *testing.T) {
	for _, turnStatus := range []string{"completed", "interrupted"} {
		t.Run(turnStatus, func(t *testing.T) {
			s := subagentSession(t)
			s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "turn-a"}))
			openTurn(s, "turn-a")
			f := newFold()

			notify(s, "item/started", commandItem("thread-1", "turn-a", "exec-quick", "inProgress", nil))
			notify(s, "item/completed", commandItem("thread-1", "turn-a", "exec-quick", "completed", exitCode(0)))
			notify(s, "item/started", commandItem("thread-1", "turn-a", "exec-bg", "inProgress", nil))
			notify(s, "item/commandExecution/outputDelta", commandOutput("thread-1", "turn-a", "exec-bg", "tick 1\n"))
			notify(s, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-a","status":"`+turnStatus+`","error":null}}`)
			got := drain(s)
			start, finish := -1, -1
			for i, e := range got {
				switch e.Type {
				case proto.JobStarted:
					start = i
				case proto.TurnFinished:
					finish = i
				}
			}
			if start < 0 || finish < 0 || start > finish {
				t.Fatalf("job must start before the turn finishes: %+v", got)
			}
			f.apply(t, got)
			if n := len(f.state.Jobs); n != 1 {
				t.Fatalf("jobs = %+v, want only the background command", f.state.Jobs)
			}
			j := f.job(t, "exec-bg")
			if j.Kind != proto.JobShell || j.ToolCallID != "exec-bg" || j.Status != proto.JobRunning ||
				j.Name != "for i in 1 2 3; do echo tick $i; sleep 6; done; exit 3" {
				t.Fatalf("job = %+v", j)
			}
			if it := f.tool(t, "exec-bg"); it.Status != proto.StatusInProgress {
				t.Fatalf("the turn's end settled the background call: %+v", it)
			}
			before := j.LastActivityAt

			notify(s, "item/commandExecution/outputDelta", commandOutput("thread-1", "turn-a", "exec-bg", "tick 2\n"))
			f.apply(t, drain(s))
			if j := f.job(t, "exec-bg"); j.LastActivityAt <= before {
				t.Fatalf("output after the turn did not move the job's activity: %d <= %d", j.LastActivityAt, before)
			}

			notify(s, "item/completed", commandItem("thread-1", "turn-a", "exec-bg", "failed", exitCode(3)))
			f.apply(t, drain(s))
			j = f.job(t, "exec-bg")
			if j.Status != proto.JobFailed || j.ExitCode == nil || *j.ExitCode != 3 || j.FinishedSeq == 0 {
				t.Fatalf("finished job = %+v", j)
			}
			if it := f.tool(t, "exec-bg"); it.Status != proto.StatusFailed {
				t.Fatalf("call = %+v", it)
			}
		})
	}
}

// A subagent's command outliving the subagent's turn is a shell job inside
// the subagent's, started before the subagent's own finish (which would
// otherwise cancel it), and finished by its exit.
func TestChildCommandOutlivingItsTurnIsAJobInsideTheChild(t *testing.T) {
	s := subagentSession(t)
	s.turnID = "turn-a"
	spawn(s, "spawn-1", "x", "child-a")
	childTurn(s, "child-a", "ct")
	notify(s, "item/started", commandItem("child-a", "ct", "exec-c", "inProgress", nil))
	childDone(s, "child-a", "ct", "completed")
	f := newFold()
	got := drain(s)
	f.apply(t, got)

	var order []string
	for _, e := range got {
		if p, ok := e.Payload.(proto.JobPayload); ok && e.Type != proto.JobUpdated {
			order = append(order, e.Type+" "+p.JobID)
		}
	}
	want := []string{proto.JobStarted + " child-a", proto.JobStarted + " exec-c", proto.JobFinished + " child-a"}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Fatalf("job rows = %v, want %v", order, want)
	}
	j := f.job(t, "exec-c")
	if j.Kind != proto.JobShell || j.ParentJobID != "child-a" || j.Depth != f.job(t, "child-a").Depth+1 || j.Status != proto.JobRunning {
		t.Fatalf("child's command job = %+v", j)
	}
	if it := f.tool(t, "exec-c"); it.Status != proto.StatusInProgress {
		t.Fatalf("the child's finish settled its background call: %+v", it)
	}

	notify(s, "item/completed", commandItem("child-a", "ct", "exec-c", "completed", exitCode(0)))
	f.apply(t, drain(s))
	if j := f.job(t, "exec-c"); j.Status != proto.JobCompleted || j.ExitCode == nil || *j.ExitCode != 0 {
		t.Fatalf("finished = %+v", j)
	}
}

// Stopping a background command terminates its process on its own thread;
// the -1 that kill reports is a stop, not a failure. A refused terminate (an
// app-server without the experimental API) is an error, and the command's
// own later exit is then what it is.
func TestStopJobTerminatesABackgroundCommand(t *testing.T) {
	background := func(s *session) {
		openTurn(s, "turn-a")
		notify(s, "item/started", commandItem("thread-1", "turn-a", "exec-bg", "inProgress", nil))
		notify(s, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-a","status":"completed","error":null}}`)
		drain(s)
	}

	s, rec := stopSession(t, map[string]any{"thread/backgroundTerminals/terminate": map[string]any{"terminated": true}})
	background(s)
	if err := s.StopJob(context.Background(), "exec-bg"); err != nil {
		t.Fatalf("StopJob: %v", err)
	}
	var p struct{ ThreadID, ProcessID string }
	if err := json.Unmarshal(rec.sent("thread/backgroundTerminals/terminate"), &p); err != nil {
		t.Fatal(err)
	}
	if p.ThreadID != "thread-1" || p.ProcessID != "7192" {
		t.Fatalf("terminate = %+v", p)
	}
	notify(s, "item/completed", commandItem("thread-1", "turn-a", "exec-bg", "failed", exitCode(-1)))
	fin := jobs(drain(s), proto.JobFinished)
	if len(fin) != 1 || fin[0].Status != proto.JobStopped || fin[0].ExitCode != nil {
		t.Fatalf("finish = %+v", fin)
	}
	if err := s.StopJob(context.Background(), "exec-bg"); err == nil {
		t.Fatal("stopping a finished command succeeded")
	}

	s, _ = stopSession(t, map[string]any{
		"thread/backgroundTerminals/terminate": errors.New("thread/backgroundTerminals/terminate requires experimentalApi capability"),
	})
	background(s)
	if err := s.StopJob(context.Background(), "exec-bg"); err == nil {
		t.Fatal("a refused terminate reported success")
	}
	notify(s, "item/completed", commandItem("thread-1", "turn-a", "exec-bg", "failed", exitCode(3)))
	fin = jobs(drain(s), proto.JobFinished)
	if len(fin) != 1 || fin[0].Status != proto.JobFailed || fin[0].ExitCode == nil || *fin[0].ExitCode != 3 {
		t.Fatalf("finish after a refused stop = %+v", fin)
	}
}
