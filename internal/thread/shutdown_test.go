package thread

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// deafAdapter is a harness whose start never answers and ignores its
// context too, as a CLI stuck on an auth prompt does: CreateSession returns
// only once release is closed.
type deafAdapter struct {
	fakeAdapter
	started chan struct{}
	release chan struct{}
}

func (d *deafAdapter) CreateSession(ctx context.Context, host adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	d.started <- struct{}{}
	<-d.release
	return d.fakeAdapter.CreateSession(context.Background(), host, o)
}

// logRecorder keeps what a manager logs.
type logRecorder struct {
	mu    sync.Mutex
	lines []string
}

func (l *logRecorder) logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

func (l *logRecorder) has(substrs ...string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, line := range l.lines {
		all := true
		for _, s := range substrs {
			all = all && strings.Contains(line, s)
		}
		if all {
			return true
		}
	}
	return false
}

// interruptedThread is a thread the last server left mid-turn: its row says
// turn, and its log has a turn that never finished. extra is appended after.
func interruptedThread(t *testing.T, st *store.Store, id string, extra ...proto.Emission) {
	t.Helper()
	ctx := context.Background()
	meta := store.ThreadMeta{ID: id, Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "turn"}
	if err := st.CreateThread(ctx, meta); err != nil {
		t.Fatal(err)
	}
	ems := append([]proto.Emission{
		proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness}),
		proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "work"}),
	}, extra...)
	for _, em := range ems {
		if _, err := st.Append(ctx, id, em); err != nil {
			t.Fatal(err)
		}
	}
}

// shutdownWithin runs Shutdown and fails the test if it has not returned by
// limit.
func shutdownWithin(t *testing.T, m *Manager, limit time.Duration) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		m.Shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatalf("Shutdown still running after %s", limit)
	}
}

// expectRecovered starts the thread on a working harness and waits for the
// continuation of its interrupted turn: the state the shutdown left was
// resumable.
func expectRecovered(t *testing.T, st *store.Store, id string) {
	t.Helper()
	fa := &fakeAdapter{}
	m := newManager(st, func(string, ...any) {}, fa)
	defer m.Shutdown()
	if _, err := m.Get(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		th := fa.thread()
		if th == nil {
			return false
		}
		select {
		case p := <-th.prompts:
			return strings.Contains(p.Text, "restarted")
		default:
			return false
		}
	})
}

func TestShutdownCancelsAHarnessStartThatNeverAnswers(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "cancel-start.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	// A restart was waiting when the last server went down; this start is
	// the one that would carry it out.
	interruptedThread(t, st, "stuck", proto.Emit(proto.ThreadRestartRequested, proto.ThreadRestartRequestedPayload{}))

	started := make(chan struct{}, 1)
	fa := &fakeAdapter{createGate: make(chan struct{}), createStarted: started}
	m := newManager(st, func(string, ...any) {}, fa)
	// Long enough that only the cancelled start can explain a quick return.
	m.shutdownWait = time.Minute
	got := make(chan error, 1)
	go func() {
		_, err := m.Get(ctx, "stuck")
		got <- err
	}()
	<-started

	shutdownWithin(t, m, 10*time.Second)
	if err := <-got; !errors.Is(err, context.Canceled) {
		t.Fatalf("Get during shutdown = %v, want context.Canceled", err)
	}
	meta, err := st.Thread(ctx, "stuck")
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("phase after shutdown = %q, want turn", meta.Phase)
	}
	state, _, err := loadState(ctx, st, "stuck")
	if err != nil {
		t.Fatal(err)
	}
	if !state.RestartPending {
		t.Fatal("the cancelled start ended the restart that was waiting for it")
	}
	expectRecovered(t, st, "stuck")
}

func TestShutdownGivesUpOnAHarnessStartPastItsDeadline(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "deaf-start.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	interruptedThread(t, st, "deaf")

	da := &deafAdapter{started: make(chan struct{}, 1), release: make(chan struct{})}
	logs := &logRecorder{}
	m := newManager(st, logs.logf, da)
	m.shutdownWait = 200 * time.Millisecond
	stuck, err := m.View(ctx, "deaf")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = m.Get(ctx, "deaf") }()
	<-da.started
	defer func() {
		// Let the abandoned start finish before the store closes under it.
		close(da.release)
		<-stuck.quit
	}()

	shutdownWithin(t, m, 5*time.Second)
	if !logs.has("gave up", "still starting", "deaf") {
		t.Fatalf("shutdown did not name the thread it gave up on; logged %q", logs.lines)
	}
	meta, err := st.Thread(ctx, "deaf")
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("phase after shutdown = %q, want turn", meta.Phase)
	}
	expectRecovered(t, st, "deaf")
}
