package codexapp

import (
	"context"
	"fmt"

	"github.com/asiraky/omniplex/internal/proto"
)

// Codex runs commands through unified exec: a command that has not exited by
// the time its call yields keeps running as a background terminal, and it
// outlives the turn that started it, even an interrupted one. Codex has no
// lifecycle notification for those terminals; what it does do (verified
// against codex-cli 0.169.0) is leave the commandExecution item open: output
// keeps arriving as item/commandExecution/outputDelta after turn/completed,
// and item/completed — with exitCode and the whole aggregatedOutput — lands
// when the process exits, or with exitCode -1 when it is terminated.
//
// So a command still running when its turn ends is a background shell: it
// becomes a shell job on its own call, before the turn's finish (which would
// otherwise cancel the call), and the item's completion finishes the job. A
// subagent's command is the same at the end of the subagent's turn, as a job
// inside the subagent's. A process that dies with the app-server never
// completes its item; the host finishes such jobs as interrupted when the
// process goes away.

// runningCommand is a commandExecution item that has started and not
// completed. Guarded by s.mu.
type runningCommand struct {
	owner     *child // the subagent that ran it, nil for this thread
	processID string
	name      string
	// job is set once the command outlived its turn and went out as a job.
	job bool
	// stopping is set while StopJob's terminate is in flight or done, so the
	// completion it causes reads as stopped rather than failed.
	stopping bool
}

// thread is the codex thread the command's process belongs to.
func (c *runningCommand) thread(s *session) string {
	if c.owner != nil {
		return c.owner.jobID
	}
	return s.threadID
}

func (c *runningCommand) row(id string) proto.JobPayload {
	row := proto.JobPayload{JobID: id, ToolCallID: id}
	if c.owner != nil {
		row.ParentJobID = c.owner.jobID
	}
	return row
}

// commandName is what the job is called: the command the model wrote, not
// the shell invocation codex wraps it in, when codex parsed it as one.
func commandName(it codexItem) string {
	if len(it.CommandActions) == 1 && it.CommandActions[0].Command != "" {
		return firstLine(it.CommandActions[0].Command)
	}
	return toolTitle(it)
}

// commandStarted notes a command execution that can outlive its turn: only
// one with a process behind it can.
func (s *session) commandStarted(owner *child, it codexItem) {
	if it.ProcessID == "" || it.ID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.commands == nil {
		s.commands = map[string]*runningCommand{}
	}
	if _, seen := s.commands[it.ID]; seen {
		return
	}
	s.commands[it.ID] = &runningCommand{owner: owner, processID: it.ProcessID, name: commandName(it)}
}

// backgroundCommands starts a shell job for each command of owner's (nil:
// this thread's) still running as its turn ends. It must go out before the
// turn's finish: the projection cancels a call left running by its turn
// unless it stands for a live job.
func (s *session) backgroundCommands(owner *child) {
	s.mu.Lock()
	var rows []proto.JobPayload
	for id, c := range s.commands {
		if c.owner != owner || c.job {
			continue
		}
		c.job = true
		row := c.row(id)
		row.Kind = proto.JobShell
		row.Name = c.name
		row.Status = proto.JobRunning
		backgrounded := true
		row.Backgrounded = &backgrounded
		rows = append(rows, row)
	}
	s.mu.Unlock()
	for _, row := range rows {
		s.emit(proto.Emit(proto.JobStarted, row))
	}
}

// commandCompleted forgets a completed command, and returns the row that
// finishes its job if it had become one.
func (s *session) commandCompleted(it codexItem) (proto.JobPayload, bool) {
	s.mu.Lock()
	c := s.commands[it.ID]
	delete(s.commands, it.ID)
	s.mu.Unlock()
	if c == nil || !c.job {
		return proto.JobPayload{}, false
	}
	row := c.row(it.ID)
	row.ExitCode = it.ExitCode
	switch {
	case c.stopping:
		// Terminating reports exit -1, which is the kill, not the command's.
		row.Status, row.ExitCode = proto.JobStopped, nil
	case it.Status == "failed" || it.Status == "declined" || (it.ExitCode != nil && *it.ExitCode != 0):
		row.Status = proto.JobFailed
	default:
		row.Status = proto.JobCompleted
	}
	return row, true
}

// stopCommand terminates a background command's process. handled is false
// when jobID is not a command job. The terminate RPC is experimental, so a
// session that did not opt into the experimental API cannot stop one.
func (s *session) stopCommand(ctx context.Context, jobID string) (handled bool, err error) {
	s.mu.Lock()
	c := s.commands[jobID]
	if c == nil || !c.job {
		s.mu.Unlock()
		return false, nil
	}
	if c.stopping {
		s.mu.Unlock()
		return true, nil
	}
	c.stopping = true
	thread, process := c.thread(s), c.processID
	s.mu.Unlock()

	var res struct {
		Terminated bool `json:"terminated"`
	}
	err = s.died(s.conn.Call(ctx, "thread/backgroundTerminals/terminate",
		map[string]any{"threadId": thread, "processId": process}, &res))
	if err == nil && !res.Terminated {
		// Gone already: its completion is on the way, and it is the
		// command's own outcome, not a stop.
		err = fmt.Errorf("codex background command %q is not running", jobID)
	}
	if err != nil {
		s.mu.Lock()
		c.stopping = false
		s.mu.Unlock()
	}
	return true, err
}
