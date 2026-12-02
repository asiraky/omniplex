package codexapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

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

// jobOf is job id's rows from es laid over each other, later fields over
// earlier: what the adapter has said about the job so far. Nothing derived.
func jobOf(t *testing.T, es []proto.Emission, id string) proto.JobPayload {
	t.Helper()
	var j proto.JobPayload
	for _, e := range es {
		p, ok := e.Payload.(proto.JobPayload)
		if !ok || p.JobID != id {
			continue
		}
		j.JobID = id
		if p.Kind != "" {
			j.Kind = p.Kind
		}
		if p.ToolCallID != "" {
			j.ToolCallID = p.ToolCallID
		}
		if p.ParentJobID != "" {
			j.ParentJobID = p.ParentJobID
		}
		if p.Name != "" {
			j.Name = p.Name
		}
		if p.Status != "" {
			j.Status = p.Status
		}
		if p.ExitCode != nil {
			j.ExitCode = p.ExitCode
		}
	}
	if j.JobID == "" {
		t.Fatalf("no job %s in %+v", id, es)
	}
	return j
}

// callStatus is the last status the adapter gave tool call id in es.
func callStatus(es []proto.Emission, id string) string {
	var status string
	for _, e := range es {
		switch p := e.Payload.(type) {
		case proto.ToolCallStartedPayload:
			if p.ToolCallID == id && p.Status != "" {
				status = p.Status
			}
		case proto.ToolCallUpdatedPayload:
			if p.ToolCallID == id && p.Status != "" {
				status = p.Status
			}
		}
	}
	return status
}

// outputOf is the output deltas the adapter streamed on tool call id in es.
func outputOf(es []proto.Emission, id string) []string {
	var out []string
	for _, e := range es {
		if p, ok := e.Payload.(proto.ToolCallUpdatedPayload); ok && p.ToolCallID == id && p.OutputDelta != "" {
			out = append(out, p.OutputDelta)
		}
	}
	return out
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
			if started := jobs(got, proto.JobStarted); len(started) != 1 || started[0].JobID != "exec-bg" {
				t.Fatalf("started = %+v, want only the background command", started)
			}
			j := jobOf(t, got, "exec-bg")
			if j.Kind != proto.JobShell || j.ToolCallID != "exec-bg" || j.Status != proto.JobRunning ||
				j.Name != "for i in 1 2 3; do echo tick $i; sleep 6; done; exit 3" {
				t.Fatalf("job = %+v", j)
			}
			if st := callStatus(got, "exec-bg"); st != proto.StatusInProgress {
				t.Fatalf("the turn's end settled the background call: %s", st)
			}

			// Output after the turn is the job showing life: it reaches the
			// call, which is what the job is keyed to.
			notify(s, "item/commandExecution/outputDelta", commandOutput("thread-1", "turn-a", "exec-bg", "tick 2\n"))
			after := drain(s)
			if out := outputOf(after, "exec-bg"); fmt.Sprint(out) != fmt.Sprint([]string{"tick 2\n"}) {
				t.Fatalf("output after the turn = %q, from %+v", out, after)
			}
			got = append(got, after...)

			notify(s, "item/completed", commandItem("thread-1", "turn-a", "exec-bg", "failed", exitCode(3)))
			after = drain(s)
			if fin := jobs(after, proto.JobFinished); len(fin) != 1 || fin[0].JobID != "exec-bg" {
				t.Fatalf("finish = %+v", fin)
			}
			got = append(got, after...)
			j = jobOf(t, got, "exec-bg")
			if j.Status != proto.JobFailed || j.ExitCode == nil || *j.ExitCode != 3 {
				t.Fatalf("finished job = %+v", j)
			}
			if st := callStatus(got, "exec-bg"); st != proto.StatusFailed {
				t.Fatalf("call status = %s", st)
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
	got := drain(s)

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
	j := jobOf(t, got, "exec-c")
	if j.Kind != proto.JobShell || j.ParentJobID != "child-a" || j.Status != proto.JobRunning {
		t.Fatalf("child's command job = %+v", j)
	}
	if st := callStatus(got, "exec-c"); st != proto.StatusInProgress {
		t.Fatalf("the child's finish settled its background call: %s", st)
	}

	notify(s, "item/completed", commandItem("child-a", "ct", "exec-c", "completed", exitCode(0)))
	got = append(got, drain(s)...)
	if j := jobOf(t, got, "exec-c"); j.Status != proto.JobCompleted || j.ExitCode == nil || *j.ExitCode != 0 {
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
