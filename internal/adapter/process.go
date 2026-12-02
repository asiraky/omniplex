package adapter

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/asiraky/omniplex/internal/jsonrpc"
	"github.com/asiraky/omniplex/internal/procgroup"
)

// Process watches a started harness process so that, when it dies, the turn
// it took with it can say why: its exit status, and the last lines it wrote
// to stderr. Without it the only trace of a crash is the server log.
//
// Process owns cmd.Wait; the adapter must not call it directly.
type Process struct {
	cmd  *exec.Cmd
	name string

	stderrDone chan struct{}
	mu         sync.Mutex
	tail       []string

	// killed is set once Omniplex has killed the process itself (Kill).
	killed atomic.Bool

	waitOnce sync.Once
	exited   chan struct{}
	waitErr  error
}

const (
	tailLines   = 8
	tailLineMax = 240
	// stderrGrace is how long Wait lets stderr finish before reaping. The
	// pipe can outlive the harness — a child it started may hold it — and
	// reaping closes it, so this is what gets the dying words read first.
	stderrGrace = 500 * time.Millisecond
	// exitGrace is how long awaitExit waits for a process whose stdout has
	// closed to actually exit.
	exitGrace = 2 * time.Second
	// pipeGrace is how long Explain lets a harness whose stdin broke be seen
	// to close its stdout.
	pipeGrace = time.Second
)

// WatchProcess starts draining stderr, logging each line and keeping the last
// few. name is the harness as the person reading the transcript knows it.
// cmd must already be started.
func WatchProcess(cmd *exec.Cmd, stderr io.Reader, logf func(format string, args ...any), name string) *Process {
	p := &Process{cmd: cmd, name: name, stderrDone: make(chan struct{}), exited: make(chan struct{})}
	go func() {
		defer close(p.stderrDone)
		// A long stderr line must not stop the drain: a harness blocked on a
		// full stderr pipe hangs.
		_ = jsonrpc.ReadLines(stderr, 1<<20, func(line []byte) {
			// Leading space stays: it is how a stack trace reads.
			text := strings.TrimRight(string(line), " \t")
			if strings.TrimSpace(text) == "" {
				return
			}
			logf("%s stderr: %s", name, text)
			p.keep(text)
		}, func(head []byte, size int) {
			logf("%s stderr: skipped a %d-byte line: %s", name, size, jsonrpc.Brief(head))
		})
	}()
	return p
}

func (p *Process) keep(line string) {
	if len(line) > tailLineMax {
		line = line[:tailLineMax] + "…"
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tail = append(p.tail, line)
	if len(p.tail) > tailLines {
		p.tail = p.tail[1:]
	}
}

// Tail is the last few stderr lines, oldest first, one per line.
func (p *Process) Tail() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return strings.Join(p.tail, "\n")
}

// Wait reaps the process and returns cmd.Wait's error. It is safe to call
// any number of times from any goroutine; every call waits for the one reap.
func (p *Process) Wait() error {
	p.waitOnce.Do(func() {
		go func() {
			select {
			case <-p.stderrDone:
			case <-time.After(stderrGrace):
			}
			p.waitErr = p.cmd.Wait()
			close(p.exited)
		}()
	})
	<-p.exited
	return p.waitErr
}

// Kill ends the process and everything in tree, which may be nil. Killing it
// any other way makes its death look like someone else's doing.
func (p *Process) Kill(tree procgroup.Group) {
	select {
	case <-p.exited:
		// Already dead, so whatever ended it was not this.
	default:
		p.killed.Store(true)
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	if tree != nil {
		tree.Kill()
	}
}

// Killed reports whether Omniplex killed the process itself.
func (p *Process) Killed() bool { return p.killed.Load() }

// KilledOutside reports whether the process was ended by a SIGKILL Omniplex
// did not send: the kernel's OOM killer, systemd-oomd, or a person.
func (p *Process) KilledOutside() bool {
	if p.Killed() || !p.awaitExit() {
		return false
	}
	var exit *exec.ExitError
	if !errors.As(p.waitErr, &exit) {
		return false
	}
	ws, ok := exit.Sys().(syscall.WaitStatus)
	return ok && ws.Signaled() && ws.Signal() == syscall.SIGKILL
}

// KilledOutsideReason is the reason to give when name, some process of the
// thread's, was killed by a SIGKILL Omniplex did not send.
func KilledOutsideReason(name string) string {
	return "This thread was killed from outside, probably because memory ran out (" + name + " got SIGKILL)."
}

// awaitExit gives a process whose stdout has closed a moment to exit, and
// reports whether it did.
func (p *Process) awaitExit() bool {
	go func() { _ = p.Wait() }()
	select {
	case <-p.exited:
		return true
	case <-time.After(exitGrace):
		return false
	}
}

// ExitReason says why the harness is gone, for a turn that died with it.
// readErr is whatever broke its stdout, if anything did.
func (p *Process) ExitReason(readErr error) string {
	name := p.name
	var status string
	switch {
	case !p.awaitExit():
		status = name + " closed its output but is still running"
	case p.KilledOutside():
		// A SIGKILL leaves no time for last words, so whatever is in the
		// stderr tail is older and not the cause.
		return KilledOutsideReason(name)
	default:
		status = exitStatus(name, p.waitErr)
	}
	if readErr != nil {
		status += "; reading its output failed: " + readErr.Error()
	}
	if tail := p.Tail(); tail != "" {
		status += "\n" + tail
	}
	return status
}

// Explain swaps err, a failed call to the harness, for the reason the harness
// is gone, when it is: such an error can be the first or only word anyone
// gets, as when the handshake fails, or a prompt whose write failed clears
// its turn before the turn can say why. done closes when the harness's
// output ends, and readErr is what ended it.
//
// A write the harness's death broke can fail before its output is seen to
// end, so a broken pipe waits a moment for done; any other error is the
// harness's own answer and is returned at once while it lives.
func (p *Process) Explain(err error, done <-chan struct{}, readErr func() error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, syscall.EPIPE) || errors.Is(err, os.ErrClosed) {
		select {
		case <-done:
		case <-time.After(pipeGrace):
		}
	}
	select {
	case <-done:
		return errors.New(p.ExitReason(readErr()))
	default:
		return err
	}
}

func exitStatus(name string, err error) string {
	var exit *exec.ExitError
	switch {
	case err == nil:
		return name + " exited (exit status 0)"
	case errors.As(err, &exit):
		// "exit status 1", "signal: killed".
		return fmt.Sprintf("%s exited (%s)", name, exit)
	default:
		return fmt.Sprintf("%s exited (%v)", name, err)
	}
}
