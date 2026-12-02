package server

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// A harness killed mid-turn takes the thread's actor with it, and every
// attachment to that actor. A page still attached must be told, or the turn
// that Continue starts on the next actor never reaches it.
func TestContinueAfterAKilledHarnessReachesTheAttachedPage(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ad := &killableAdapter{}
	mgr := newManager(st, t.Logf, ad)
	t.Cleanup(mgr.Shutdown)
	h := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort)}).Handler()
	a, err := mgr.Create(context.Background(), ad.ID(), "", dir, "test-model", "default")
	if err != nil {
		t.Fatal(err)
	}
	c := dialWS(t, h)
	until := func(want string) serverFrame {
		t.Helper()
		for {
			if f := c.read(); f.ThreadID == a.ID && f.Type == want {
				return f
			}
		}
	}

	c.write(clientFrame{Type: "attach", ThreadID: a.ID})
	until("synchronized")
	c.ok("prompt", map[string]any{"threadId": a.ID, "text": "work"}, nil)
	c.other = nil
	ad.kill()

	// The events of the death come first, then the word that the feed ended.
	var seq int64
	failed := false
	for done := false; !done; {
		f := c.read()
		if f.ThreadID != a.ID {
			continue
		}
		switch f.Type {
		case "event":
			seq = f.Seq
			failed = failed || f.Event.Type == proto.TurnFinished
		case "resync":
			done = true
		}
	}
	if !failed {
		t.Fatal("the feed ended before the failed turn was delivered")
	}

	// Answered as the client answers it, the page is on the next actor, and
	// the continuation arrives live.
	c.write(clientFrame{Type: "attach", ThreadID: a.ID, AfterSeq: &seq})
	until("synchronized")
	var out struct {
		TurnID string `json:"turnId"`
	}
	c.ok("continue_thread", map[string]any{"threadId": a.ID}, &out)
	started := func(f serverFrame) bool {
		if f.Type != "event" || f.ThreadID != a.ID || f.Event.Type != proto.TurnStarted {
			return false
		}
		var p proto.TurnStartedPayload
		if err := json.Unmarshal(f.Event.Payload, &p); err != nil {
			t.Fatal(err)
		}
		return p.TurnID == out.TurnID
	}
	for _, f := range c.other {
		if started(f) {
			return
		}
	}
	for !started(c.read()) {
	}
}

// An attach that finds the actor as its harness's death is stopping it is
// answered by the next one: the client does not retry an attach that failed.
func TestAttachDuringAHarnessExitIsAnswered(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	closing, release := make(chan struct{}), make(chan struct{})
	ad := &killableAdapter{onClose: func() { close(closing); <-release }}
	mgr := newManager(st, t.Logf, ad)
	t.Cleanup(mgr.Shutdown)
	h := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort)}).Handler()
	a, err := mgr.Create(context.Background(), ad.ID(), "", dir, "test-model", "default")
	if err != nil {
		t.Fatal(err)
	}
	c := dialWS(t, h)
	ad.kill()
	<-closing
	c.write(clientFrame{Type: "attach", ThreadID: a.ID})
	// Long enough for the attach to be waiting on the stopping actor.
	time.Sleep(200 * time.Millisecond)
	close(release)
	for {
		f := c.read()
		if f.ThreadID != a.ID {
			continue
		}
		if f.Type == "error" {
			t.Fatalf("attach failed: %s", f.Error)
		}
		if f.Type == "synchronized" {
			return
		}
	}
}

// Stopping the server stops every actor. A page told to reattach then would
// have it start the thread again on the way out.
func TestShutdownDoesNotAskAPageToReattach(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ad := &killableAdapter{}
	mgr := newManager(st, t.Logf, ad)
	t.Cleanup(mgr.Shutdown)
	h := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort)}).Handler()
	a, err := mgr.Create(context.Background(), ad.ID(), "", dir, "test-model", "default")
	if err != nil {
		t.Fatal(err)
	}
	c := dialWS(t, h)
	c.write(clientFrame{Type: "attach", ThreadID: a.ID})
	for c.read().Type != "synchronized" {
	}
	mgr.Shutdown()
	time.Sleep(100 * time.Millisecond)
	c.write(clientFrame{Type: "ping"})
	for {
		switch f := c.read(); f.Type {
		case "resync":
			t.Fatal("a page was told to reattach to a stopping server")
		case "pong":
			return
		}
	}
}

// killableAdapter is a busyAdapter whose newest process can be killed.
type killableAdapter struct {
	busyAdapter
	mu   sync.Mutex
	last *busySession
	// onClose, when set, runs once as the actor closes its session.
	onClose func()
}

// closeHookSession runs its adapter's onClose before it closes.
type closeHookSession struct {
	*busySession
	onClose func()
}

func (s *closeHookSession) Close() error {
	s.onClose()
	return s.busySession.Close()
}

func (a *killableAdapter) CreateSession(context.Context, adapter.HostServices, adapter.CreateOptions) (adapter.Session, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.last = &busySession{events: make(chan proto.Emission)}
	if a.onClose != nil {
		return &closeHookSession{a.last, sync.OnceFunc(a.onClose)}, nil
	}
	return a.last, nil
}

func (a *killableAdapter) kill() {
	a.mu.Lock()
	defer a.mu.Unlock()
	_ = a.last.Close()
}
