package piapp

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
)

// Pi has no background shells: its bash tool holds the turn until the
// command exits. A long one is still work worth watching, so a shell call
// running past shellAfter becomes a shell job on its own call, fed by the
// tool's streamed output and finished by its result — completed whatever the
// exit code, since the agent has already consumed it. Pi settles a run only
// after its tools end, so the result always comes; a call the turn or the
// process leaves behind finishes interrupted.
const shellAfter = 10 * time.Second

// runningShell is a shell call that has started and not ended. Guarded by
// shellMu.
type runningShell struct {
	name   string
	cancel func() bool // stops the promotion timer
	job    bool        // promoted: it went out as a job
	// out is the output snapshot last seen, so each update sends only what
	// is new.
	out string
}

// realAfter is the session's default timer: time.AfterFunc, returning its
// Stop. Tests set session.after to fire timers by hand.
func realAfter(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

// shellStarted arms the promotion of a shell call. It runs after the call's
// tool.call.started went out, so a job never names a call not yet seen.
func (s *session) shellStarted(itemID, toolName string, name string) {
	if toolKind(toolName) != proto.KindExecute {
		return
	}
	after := s.after
	if after == nil {
		after = realAfter
	}
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	if s.shells == nil {
		s.shells = map[string]*runningShell{}
	}
	if _, seen := s.shells[itemID]; seen {
		return
	}
	sh := &runningShell{name: name}
	s.shells[itemID] = sh
	sh.cancel = after(shellAfter, func() { s.promoteShell(itemID) })
}

// promoteShell makes a call still running a job. The job.started goes out
// under shellMu, so the call's end — which takes the call out under the same
// lock before it finishes the job — can never put a job.finished ahead of it.
func (s *session) promoteShell(itemID string) {
	s.shellMu.Lock()
	defer s.shellMu.Unlock()
	sh := s.shells[itemID]
	if sh == nil || sh.job {
		return
	}
	sh.job = true
	s.emit(proto.Emit(proto.JobStarted, proto.JobPayload{
		JobID: itemID, ToolCallID: itemID, Kind: proto.JobShell, Name: sh.name, Status: proto.JobRunning,
	}))
}

// shellOutput turns a shell call's streamed snapshot into the output it adds,
// for a promoted call only: that is what moves its job's last activity, and a
// call that ends inside ten seconds needs none of it.
func (s *session) shellOutput(itemID, snapshot string) {
	s.shellMu.Lock()
	sh := s.shells[itemID]
	if sh == nil || !sh.job || snapshot == sh.out {
		s.shellMu.Unlock()
		return
	}
	delta := newOutput(sh.out, snapshot)
	sh.out = snapshot
	s.shellMu.Unlock()
	if delta == "" {
		return
	}
	s.emit(proto.Emit(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: itemID, OutputDelta: delta}))
}

// newOutput is what snapshot adds to prev. Pi sends the output so far, cut
// to its tail once it grows long, so the start can move: then what is new is
// whatever follows the end of prev, found by its last line.
func newOutput(prev, snapshot string) string {
	if rest, ok := strings.CutPrefix(snapshot, prev); ok {
		return rest
	}
	anchor := prev
	if i := strings.LastIndexByte(strings.TrimSuffix(prev, "\n"), '\n'); i >= 0 {
		anchor = prev[i+1:]
	}
	if anchor != "" {
		if i := strings.LastIndex(snapshot, anchor); i >= 0 {
			return snapshot[i+len(anchor):]
		}
	}
	return snapshot
}

// shellEnded forgets a call that ended, and returns the row that finishes its
// job if it had become one.
func (s *session) shellEnded(itemID string, isError bool, text string) (proto.JobPayload, bool) {
	s.shellMu.Lock()
	sh := s.shells[itemID]
	delete(s.shells, itemID)
	s.shellMu.Unlock()
	if sh == nil {
		return proto.JobPayload{}, false
	}
	sh.cancel()
	if !sh.job {
		return proto.JobPayload{}, false
	}
	row := proto.JobPayload{JobID: itemID, ToolCallID: itemID}
	row.Status, row.ExitCode = shellOutcome(isError, text)
	return row, true
}

// shellsLeft finishes every call still running as interrupted: the turn
// settled or pi went away without ending them. The rows must go out before
// the turn's finish.
func (s *session) shellsLeft() []proto.JobPayload {
	s.shellMu.Lock()
	left := s.shells
	s.shells = nil
	s.shellMu.Unlock()
	var rows []proto.JobPayload
	for id, sh := range left {
		sh.cancel()
		if sh.job {
			rows = append(rows, proto.JobPayload{JobID: id, ToolCallID: id, Status: proto.JobInterrupted})
		}
	}
	return rows
}

// Pi's bash tool fails a non-zero exit with the output and then this line;
// an abort and a timeout fail it with their own.
var (
	piExit    = regexp.MustCompile(`Command exited with code (-?\d+)\s*$`)
	piAborted = regexp.MustCompile(`Command aborted\s*$`)
)

// shellOutcome reads a shell call's result. The command ran in the
// foreground and the agent has already read how it ended, so a non-zero
// exit or a timeout is not a failure for anyone to dismiss: the job
// completes, carrying the exit code when pi gave one (0 for success). An
// abort is a stop.
func shellOutcome(isError bool, text string) (string, *int) {
	if !isError {
		zero := 0
		return proto.JobCompleted, &zero
	}
	if m := piExit.FindStringSubmatch(text); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil {
			return proto.JobCompleted, &n
		}
	}
	if piAborted.MatchString(text) {
		return proto.JobStopped, nil
	}
	return proto.JobCompleted, nil
}
