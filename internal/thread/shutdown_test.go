package thread

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// interruptedTurn is the log of a thread the last server left mid-turn.
func interruptedTurn(extra ...proto.Emission) []proto.Emission {
	return append([]proto.Emission{proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "work"})}, extra...)
}

// shutdownWithin runs the shutdown, failing the test if it has not returned
// by limit, and says what it gave up on.
func shutdownWithin(t *testing.T, m *Manager, limit time.Duration) (starting []string, gaveUp bool) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		starting, gaveUp = m.shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatalf("shutdown still running after %s", limit)
	}
	return starting, gaveUp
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
	ctx := context.Background()
	// A restart was waiting when the last server went down; this start is
	// the one that would carry it out.
	_, st, _, id := seedThread(t, "turn", interruptedTurn(proto.Emit(proto.ThreadRestartRequested, proto.ThreadRestartRequestedPayload{}))...)

	started := make(chan struct{}, 1)
	fa := &fakeAdapter{createGate: make(chan struct{}), createStarted: started}
	m := newManager(st, func(string, ...any) {}, fa)
	// Long enough that only the cancelled start can explain a quick return.
	m.shutdownWait = time.Minute
	got := make(chan error, 1)
	go func() {
		_, err := m.Get(ctx, id)
		got <- err
	}()
	<-started

	if _, gaveUp := shutdownWithin(t, m, 10*time.Second); gaveUp {
		t.Fatal("shutdown gave up on a start it had cancelled")
	}
	if err := <-got; !errors.Is(err, errShutdown) {
		t.Fatalf("Get during shutdown = %v, want errShutdown", err)
	}
	meta, err := st.Thread(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("phase after shutdown = %q, want turn", meta.Phase)
	}
	state, _, err := loadState(ctx, st, id)
	if err != nil {
		t.Fatal(err)
	}
	if !state.RestartPending {
		t.Fatal("the cancelled start ended the restart that was waiting for it")
	}
	expectRecovered(t, st, id)
}

func TestShutdownGivesUpOnAHarnessStartPastItsDeadline(t *testing.T) {
	ctx := context.Background()
	_, st, _, id := seedThread(t, "turn", interruptedTurn()...)

	started, release := make(chan struct{}, 1), make(chan struct{})
	fa := &fakeAdapter{createGate: release, createStarted: started, createDeaf: true}
	m := newManager(st, func(string, ...any) {}, fa)
	m.shutdownWait = 200 * time.Millisecond
	stuck, err := m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = m.Get(ctx, id) }()
	<-started
	defer func() {
		// Let the abandoned start finish before the store closes under it.
		close(release)
		<-stuck.quit
	}()

	starting, gaveUp := shutdownWithin(t, m, 5*time.Second)
	if !gaveUp || !slices.Equal(starting, []string{id}) {
		t.Fatalf("shutdown gave up = %v, still starting %q; want true, [%s]", gaveUp, starting, id)
	}
	meta, err := st.Thread(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("phase after shutdown = %q, want turn", meta.Phase)
	}
	expectRecovered(t, st, id)
}

func TestShutdownLeavesADueScheduleItsStartWasCutShortFor(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "schedule-start.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	p := scheduleInput("cut-short")
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	id := a.ID
	m.Shutdown()

	// The schedule falls due on a dormant thread, and the start it needs
	// does not answer before the server goes down.
	started := make(chan struct{}, 1)
	m = newManager(st, t.Logf, &fakeAdapter{createGate: make(chan struct{}), createStarted: started})
	m.shutdownWait = time.Minute
	a, err = m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	ticked := make(chan error, 1)
	go func() { ticked <- a.scheduleTick(ctx, p.DueAt) }()
	<-started
	if _, gaveUp := shutdownWithin(t, m, 10*time.Second); gaveUp {
		t.Fatal("shutdown gave up on a start it had cancelled")
	}
	if err := <-ticked; !errors.Is(err, errShutdown) {
		t.Fatalf("tick during shutdown = %v, want errShutdown", err)
	}

	// The next server finds it still ready, and sends it.
	fa := &fakeAdapter{}
	m = newManager(st, t.Logf, fa)
	defer m.Shutdown()
	a, err = m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if got := scheduled(t, a, p.ID); got.Status != "ready" {
		t.Fatalf("schedule after the cut-short start = %s (%s), want ready", got.Status, got.Error)
	}
	if err := a.scheduleTick(ctx, p.DueAt+1); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-fa.thread().prompts:
		if got.Text != p.Prompt {
			t.Fatalf("prompt = %q, want the schedule's", got.Text)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the next server did not send the schedule")
	}
}

// A first start the shutdown cut short is not a failed provision: the row is
// left as a kill would leave it, for the next server to mark retryable.
func TestAProvisionCutShortByShutdownIsNotRecordedAsFailed(t *testing.T) {
	ctx := context.Background()
	m, st, _, id := seedThread(t, "provisioning")
	a, err := m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	// View recovers a row the last server left provisioning; put this one
	// back mid-provision.
	if err := st.SetPhase(ctx, id, "provisioning"); err != nil {
		t.Fatal(err)
	}
	m.provisionFailed(id, a, fmt.Errorf("start harness: %w", errShutdown))
	if meta, err := st.Thread(ctx, id); err != nil || meta.Phase != "provisioning" {
		t.Fatalf("phase after a cut-short start = %q (%v), want provisioning", meta.Phase, err)
	}
	m.provisionFailed(id, a, errors.New("start harness: no such binary"))
	if meta, err := st.Thread(ctx, id); err != nil || meta.Phase != "provision_failed" {
		t.Fatalf("phase after a failed start = %q (%v), want provision_failed", meta.Phase, err)
	}
}
