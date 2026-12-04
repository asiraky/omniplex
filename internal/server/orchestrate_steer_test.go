package server

import (
	"context"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/push"
	"github.com/asiraky/omniplex/internal/store"
)

// How a steering harness takes a prompt sent mid-turn.
const (
	// steerFolds reads it into the running turn (Codex; Claude when its
	// next model call comes first): prompt.injected, and no turn of its own.
	steerFolds = iota
	// steerTurnEndsFirst holds it unread until the running turn ends, then
	// starts a turn with it, named by its queue id (Claude).
	steerTurnEndsFirst
)

// steerAdapter is orchAdapter whose sessions are Steerers. It keeps the id
// "orch", so the rig's parent and its children run on it.
type steerAdapter struct {
	*orchAdapter
	how int
}

func (a *steerAdapter) Meta() adapter.HarnessMeta {
	m := a.orchAdapter.Meta()
	m.Steers = true
	return m
}

func (a *steerAdapter) CreateSession(ctx context.Context, hs adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	s, err := a.orchAdapter.CreateSession(ctx, hs, o)
	if err != nil {
		return nil, err
	}
	return &steerSession{orchSession: s.(*orchSession), how: a.how}, nil
}

type steerSession struct {
	*orchSession
	how int

	smu    sync.Mutex
	steers []adapter.PromptInput // taken, not yet read
	turns  int
}

// Prompt runs the turn as orchSession does, but a HOLD released reads the
// steers it was handed on the way out.
func (s *steerSession) Prompt(ctx context.Context, p adapter.PromptInput) error {
	if err := s.orchSession.Prompt(ctx, p); err != nil {
		return err
	}
	if !strings.HasPrefix(p.Text, "HOLD") {
		return nil
	}
	o := s.owner
	o.mu.Lock()
	finish := o.held[p.Text]
	o.held[p.Text] = func() { s.release(p.TurnID, finish) }
	o.mu.Unlock()
	return nil
}

func (s *steerSession) Steer(_ context.Context, in adapter.PromptInput) error {
	if in.QueueID == "" {
		return fmt.Errorf("a steer needs a queue id")
	}
	s.smu.Lock()
	s.steers = append(s.steers, in)
	s.smu.Unlock()
	return nil
}

// Cancel discards the steers not yet read, as the contract says.
func (s *steerSession) Cancel(ctx context.Context) error {
	s.smu.Lock()
	s.steers = nil
	s.smu.Unlock()
	return s.orchSession.Cancel(ctx)
}

// release ends the held turn. Steers are read only now, once thread_send
// has had its answer, so prompt.sent is always in the log before the
// harness says what it did with the prompt.
func (s *steerSession) release(turn string, finish func()) {
	s.smu.Lock()
	steers := s.steers
	s.steers = nil
	s.smu.Unlock()
	if s.how == steerFolds {
		for _, in := range steers {
			s.emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: in.QueueID, TurnID: turn}))
		}
		finish()
		return
	}
	finish()
	for _, in := range steers {
		s.smu.Lock()
		s.turns++
		id := fmt.Sprintf("%s-steer%d", turn, s.turns)
		s.smu.Unlock()
		s.mu.Lock()
		s.turn = id
		s.mu.Unlock()
		s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: id, Prompt: in.Text, QueueID: in.QueueID}))
		s.finish(id, "done: "+in.Text, proto.StopEndTurn)
	}
}

// newSteerRig is newOrchRig on a harness that steers as how says.
func newSteerRig(t *testing.T, how int) *orchRig {
	t.Helper()
	prev := wakeWindow
	wakeWindow = 100 * time.Millisecond
	t.Cleanup(func() { wakeWindow = prev })
	t.Setenv("HOME", t.TempDir())
	t.Setenv("OMNIPLEX_CONFIG", filepath.Join(t.TempDir(), "config.json"))

	st, err := store.Open(filepath.Join(t.TempDir(), "orch.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := newOrchAdapter("orch")
	mgr := newManager(st, t.Logf, &steerAdapter{orchAdapter: h, how: how})
	t.Cleanup(mgr.Shutdown)
	signer := artefact.NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	srv := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort), ArtefactSigner: signer})
	t.Cleanup(srv.Close)
	r := &orchRig{h: h}
	srv.orch.send = func(_ context.Context, m push.Message) {
		r.pushMu.Lock()
		r.pushes = append(r.pushes, m)
		r.pushMu.Unlock()
	}
	remote := httptest.NewServer(asRemote(srv.Handler()))
	t.Cleanup(remote.Close)
	r.toolRig = &toolRig{t: t, st: st, mgr: mgr, srv: srv, signer: signer, remote: remote}
	return r
}

// onlyWake waits for the parent's first wake, and fails if a second follows.
func (r *orchRig) onlyWake(parent string) string {
	r.t.Helper()
	eventually(r.t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	time.Sleep(3 * wakeWindow)
	w := r.wakes(parent)
	if len(w) != 1 {
		r.t.Fatalf("parent woken %d times: %q", len(w), w)
	}
	return w[0]
}

// A send the harness folds into the running turn gets no turn of its own:
// the parent is owed that turn, not the next one that never comes (#491).
func TestASendSteeredIntoTheRunningTurnWakesTheParent(t *testing.T) {
	r := newSteerRig(t, steerFolds)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD a")
	r.running("HOLD a")

	sent := r.ok(parent, "thread_send", map[string]any{"id": child, "prompt": "use blue"})
	if !strings.Contains(sent, "steered") || strings.Contains(sent, "queued") {
		t.Fatalf("thread_send = %q, want it steered into the running turn", sent)
	}
	r.h.release(t, "HOLD a")
	w := r.onlyWake(parent)
	if !strings.Contains(w, child) || !strings.Contains(w, "finished HOLD a") {
		t.Fatalf("wake = %q, want %s's turn reply", w, child)
	}
	if d := r.digest(child); d.Turns != 1 {
		t.Fatalf("child has %d turns, want the steer folded into the one", d.Turns)
	}
}

// A steer still unread when the running turn ends starts a turn of its
// own: the first turn ending is not the result, and the wake carries both.
func TestASteerTheHarnessRunsAfterTheTurnWakesTheParentOnceWithBothTurns(t *testing.T) {
	r := newSteerRig(t, steerTurnEndsFirst)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD a")
	r.running("HOLD a")

	sent := r.ok(parent, "thread_send", map[string]any{"id": child, "prompt": "use blue"})
	if !strings.Contains(sent, "steered") {
		t.Fatalf("thread_send = %q, want it steered", sent)
	}
	r.h.release(t, "HOLD a")
	w := r.onlyWake(parent)
	if d := r.digest(child); d.Turns != 2 {
		t.Fatalf("child has %d turns, want the steer run as a second", d.Turns)
	}
	for _, want := range []string{"Turn 1:\nfinished HOLD a", "Turn 2:\ndone: use blue"} {
		if !strings.Contains(w, want) {
			t.Fatalf("wake %q lacks %q", w, want)
		}
	}
}

// On a harness that cannot steer, a send mid-turn queues as a turn of its
// own; the parent was already owed the running one, so it is woken once,
// after both, with both.
func TestASendQueuedBehindTheRunningTurnWakesTheParentOnceWithBothTurns(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD a")
	r.running("HOLD a")

	sent := r.ok(parent, "thread_send", map[string]any{"id": child, "prompt": "HOLD second"})
	if !strings.Contains(sent, "queued") {
		t.Fatalf("thread_send = %q, want it queued", sent)
	}
	r.h.release(t, "HOLD a")
	r.running("HOLD second")
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q while the queued turn runs", w)
	}
	r.h.release(t, "HOLD second")
	w := r.onlyWake(parent)
	for _, want := range []string{"Turn 1:\nfinished HOLD a", "Turn 2:\nfinished HOLD second"} {
		if !strings.Contains(w, want) {
			t.Fatalf("wake %q lacks %q", w, want)
		}
	}
}
