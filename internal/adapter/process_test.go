package adapter

import (
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// start runs script under sh with stderr watched.
func start(t *testing.T, script string) (*exec.Cmd, *Process) {
	t.Helper()
	cmd := exec.Command("sh", "-c", script)
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := WatchProcess(cmd, stderr, func(string, ...any) {}, "pi")
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = p.Wait() })
	return cmd, p
}

// A harness that dies mid-turn must leave its exit status and its last words
// on the turn, not just in the server log; and only the last few, so a chatty
// harness cannot flood the card.
func TestExitReasonQuotesStatusAndStderrTail(t *testing.T) {
	_, p := start(t, `for i in 1 2 3 4 5 6 7 8 9 10; do echo "line $i" >&2; done; exit 3`)

	got := p.ExitReason(nil)
	var want []string
	for i := 3; i <= 10; i++ {
		want = append(want, fmt.Sprintf("line %d", i))
	}
	if exp := "pi exited (exit status 3)\n" + strings.Join(want, "\n"); got != exp {
		t.Fatalf("ExitReason =\n%s\nwant\n%s", got, exp)
	}

	got = p.ExitReason(errors.New("pipe broke"))
	if !strings.HasPrefix(got, "pi exited (exit status 3); reading its output failed: pipe broke\nline 3") {
		t.Fatalf("ExitReason with a read error =\n%s", got)
	}
}

// startNoisy starts a harness that writes noise to stderr and then sits there,
// and returns once the noise has been read.
func startNoisy(t *testing.T) (*exec.Cmd, *Process) {
	t.Helper()
	cmd, p := start(t, `echo noise >&2; exec sleep 30`)
	for deadline := time.Now().Add(5 * time.Second); p.Tail() == ""; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("stderr was never read")
		}
	}
	return cmd, p
}

// A harness killed from outside (the OOM killer, systemd-oomd, a stray kill)
// had no last words, so neither its old stderr nor the pipe its death broke
// may stand in for the cause. One Omniplex killed, or that any other signal
// ended, is reported as it always was.
func TestExitReasonForSignals(t *testing.T) {
	for name, tc := range map[string]struct {
		end     func(*exec.Cmd, *Process)
		outside bool
		want    string
	}{
		"killed outside": {
			end:     func(c *exec.Cmd, _ *Process) { _ = c.Process.Kill() },
			outside: true,
			want:    KilledOutsideReason("pi"),
		},
		"killed by us": {
			end:  func(_ *exec.Cmd, p *Process) { p.Kill(nil) },
			want: "pi exited (signal: killed); reading its output failed: pipe broke\nnoise",
		},
		"other signal": {
			end:  func(c *exec.Cmd, _ *Process) { _ = c.Process.Signal(syscall.SIGTERM) },
			want: "pi exited (signal: terminated); reading its output failed: pipe broke\nnoise",
		},
	} {
		t.Run(name, func(t *testing.T) {
			cmd, p := startNoisy(t)
			tc.end(cmd, p)
			if got := p.ExitReason(errors.New("pipe broke")); got != tc.want {
				t.Errorf("ExitReason = %q, want %q", got, tc.want)
			}
			if got := p.KilledOutside(); got != tc.outside {
				t.Errorf("KilledOutside = %v, want %v", got, tc.outside)
			}
		})
	}
}

// Closing a session whose harness was already killed from outside does not
// make that death Omniplex's.
func TestKillAfterDeathDoesNotClaimIt(t *testing.T) {
	cmd, p := start(t, `exec sleep 30`)
	_ = cmd.Process.Kill()
	_ = p.Wait()
	p.Kill(nil)
	if !p.KilledOutside() {
		t.Fatal("a kill after the harness died took the blame for it")
	}
}

type killRecorder struct{ killed bool }

func (g *killRecorder) Kill() { g.killed = true }

// Kill takes the tree with the process, dead or not: what the harness started
// outlives it.
func TestKillTakesTheTree(t *testing.T) {
	_, p := start(t, `exit 0`)
	_ = p.Wait()
	g := &killRecorder{}
	p.Kill(g)
	if !g.killed {
		t.Fatal("tree left running")
	}
}

// A harness that closed its output but hangs on must not hang the turn with
// it: the reason says it is still running.
func TestExitReasonForHungProcess(t *testing.T) {
	t.Parallel()
	_, p := start(t, `echo bye >&2; exec 2>&-; exec sleep 30`)
	if got := p.ExitReason(nil); got != "pi closed its output but is still running\nbye" {
		t.Fatalf("ExitReason = %q", got)
	}
}

// Close, watchExit and ExitReason all reap the same process, from different
// goroutines; each must get the one result rather than a second-Wait error.
func TestWaitIsShared(t *testing.T) {
	_, p := start(t, `exit 5`)
	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Add(1)
		go func() { defer wg.Done(); errs[i] = p.Wait() }()
	}
	wg.Wait()
	errs = append(errs, p.Wait())
	for i, err := range errs {
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 5 || err != errs[0] {
			t.Fatalf("Wait #%d = %v, want the shared exit status 5", i, err)
		}
	}
}

// A runaway stderr line is cut to fit the card, and one past the read limit
// is dropped without stopping the drain: a harness blocked on a full stderr
// pipe hangs.
func TestStderrLongLines(t *testing.T) {
	_, p := start(t, `printf '%300s\n' x | tr ' ' a >&2; head -c 2000000 /dev/zero | tr '\0' b >&2; echo >&2; echo last >&2`)
	_ = p.Wait()
	lines := strings.Split(p.Tail(), "\n")
	if len(lines) != 2 || lines[1] != "last" {
		t.Fatalf("tail = %d lines, last %q", len(lines), lines[len(lines)-1])
	}
	if want := strings.Repeat("a", tailLineMax) + "…"; lines[0] != want {
		t.Fatalf("long line kept as %d bytes, want %d + ellipsis", len(lines[0]), tailLineMax)
	}
}

// A prompt written as the harness dies can fail with a broken pipe before its
// output is seen to end. That error must still become the reason, or the
// prompt clears its turn and the death goes unexplained.
func TestExplainWaitsOutABrokenPipe(t *testing.T) {
	_, p := start(t, `echo "dying" >&2; exit 3`)
	done := make(chan struct{})
	time.AfterFunc(50*time.Millisecond, func() { close(done) })

	err := p.Explain(fmt.Errorf("write |1: %w", syscall.EPIPE), done, func() error { return nil })
	if want := "pi exited (exit status 3)\ndying"; err == nil || err.Error() != want {
		t.Fatalf("Explain = %v, want %q", err, want)
	}
}

// A live harness's refusal is its answer, passed through at once.
func TestExplainPassesALiveRefusalThrough(t *testing.T) {
	_, p := start(t, `sleep 10`)
	refusal := errors.New("jsonrpc -32600: bad request")
	began := time.Now()
	if got := p.Explain(refusal, make(chan struct{}), func() error { return nil }); got != refusal {
		t.Fatalf("Explain = %v, want the refusal", got)
	}
	if waited := time.Since(began); waited >= pipeGrace {
		t.Fatalf("Explain held a live refusal for %v", waited)
	}
}
