package server

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"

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

// killableAdapter is a busyAdapter whose newest process can be killed.
type killableAdapter struct {
	busyAdapter
	mu   sync.Mutex
	last *busySession
}

func (a *killableAdapter) CreateSession(context.Context, adapter.HostServices, adapter.CreateOptions) (adapter.Session, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.last = &busySession{events: make(chan proto.Emission)}
	return a.last, nil
}

func (a *killableAdapter) kill() {
	a.mu.Lock()
	defer a.mu.Unlock()
	_ = a.last.Close()
}
