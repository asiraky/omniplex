package server

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
)

// listRig is a server over a store of idle threads, with no harness.
type listRig struct {
	t   *testing.T
	st  *store.Store
	mgr *thread.Manager
	srv *Server
}

func newListRig(t *testing.T, ids ...string) *listRig {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "list.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	for i, id := range ids {
		if err := st.CreateThread(context.Background(), store.ThreadMeta{ID: id, Cwd: t.TempDir(), Harness: "fake", Title: id, Phase: "idle", CreatedAt: int64(i + 1), UpdatedAt: int64(i + 1)}); err != nil {
			t.Fatal(err)
		}
	}
	mgr := newManager(st, func(string, ...any) {})
	t.Cleanup(mgr.Shutdown)
	srv := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort)})
	return &listRig{t: t, st: st, mgr: mgr, srv: srv}
}

// dialQuiet opens a socket without saying hello.
func dialQuiet(t *testing.T, r *listRig) *wsClient {
	t.Helper()
	ts := httptest.NewServer(r.srv.Handler())
	t.Cleanup(ts.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	conn.SetReadLimit(8 << 20)
	t.Cleanup(func() { conn.CloseNow() })
	return &wsClient{t: t, conn: conn, ctx: ctx}
}

// listFrame is the next thread-list frame, taking stashed frames first.
func (c *wsClient) listFrame() serverFrame {
	c.t.Helper()
	for {
		var f serverFrame
		if len(c.other) > 0 {
			f, c.other = c.other[0], c.other[1:]
		} else {
			f = c.read()
		}
		switch f.Type {
		case "welcome", "threads", "threads_delta":
			return f
		}
	}
}

// noListFrame fails if a thread-list frame arrives within d.
func (c *wsClient) noListFrame(d time.Duration) {
	c.t.Helper()
	for _, f := range c.other {
		if f.Type == "threads" || f.Type == "threads_delta" {
			c.t.Fatalf("unexpected %s frame %+v", f.Type, f)
		}
	}
	c.other = nil
	deadline := time.Now().Add(d)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return
		}
		b := c.next(left)
		if b == nil {
			return
		}
		if s := string(b); strings.Contains(s, `"type":"threads`) {
			c.t.Fatalf("unexpected list frame %s", s)
		}
	}
}

func welcomeOf(t *testing.T, c *wsClient) serverFrame {
	t.Helper()
	f := c.listFrame()
	if f.Type != "welcome" {
		t.Fatalf("first list frame is %q, want welcome", f.Type)
	}
	return f
}

func TestAChangeSendsOnlyThatRow(t *testing.T) {
	r := newListRig(t, "a", "b", "c")
	c := dialWS(t, r.srv.Handler())
	if w := welcomeOf(t, c); len(w.Threads) != 3 {
		t.Fatalf("welcome carries %d threads, want 3", len(w.Threads))
	}

	c.ok("set_thread_pinned", map[string]any{"threadId": "b", "pinned": true}, nil)
	f := c.listFrame()
	if f.Type != "threads_delta" {
		t.Fatalf("got a %q frame, want threads_delta", f.Type)
	}
	if len(f.Ops) != 1 || f.Ops[0].Op != "upsert" || f.Ops[0].Thread == nil || f.Ops[0].Thread.ID != "b" || !f.Ops[0].Thread.Pinned {
		t.Fatalf("ops %+v, want one upsert of b, pinned", f.Ops)
	}
	// The row is decorated as the list's is.
	if f.Ops[0].Thread.Attention == "" {
		t.Fatalf("upserted row has no attention: %+v", f.Ops[0].Thread)
	}
}

func TestADeletedThreadIsRemoved(t *testing.T) {
	r := newListRig(t, "a", "b")
	// Force delete is for a thread whose teardown failed, and needs no
	// harness to run.
	if err := r.st.SetPhase(context.Background(), "a", "cleanup_failed"); err != nil {
		t.Fatal(err)
	}
	c := dialWS(t, r.srv.Handler())
	welcomeOf(t, c)

	c.ok("force_delete_thread", map[string]any{"threadId": "a"}, nil)
	f := c.listFrame()
	if f.Type != "threads_delta" || len(f.Ops) != 1 || f.Ops[0].Op != "remove" || f.Ops[0].ID != "a" || f.Ops[0].Thread != nil {
		t.Fatalf("got %s %+v, want one remove of a", f.Type, f.Ops)
	}
}

func TestChangesInOneWakeShareAFrame(t *testing.T) {
	r := newListRig(t, "a", "b", "c")
	c := dialWS(t, r.srv.Handler())
	welcomeOf(t, c)

	// Hold the connection's list goroutine on its lock, so both changes are
	// waiting when it wakes.
	r.srv.liveMu.Lock()
	var held *conn
	for cn := range r.srv.live {
		held = cn
	}
	r.srv.liveMu.Unlock()
	held.listMu.Lock()
	r.mgr.NotifyThread("a")
	r.mgr.NotifyThread("c")
	held.listMu.Unlock()

	f := c.listFrame()
	if f.Type != "threads_delta" || len(f.Ops) != 2 || f.Ops[0].Thread.ID != "a" || f.Ops[1].Thread.ID != "c" {
		t.Fatalf("got %s %+v, want upserts of a and c in one frame", f.Type, f.Ops)
	}
}

// A change made before the hello is in the welcome, and nothing about the
// list goes out ahead of it: a delta before the welcome would land on the
// list of the client's previous connection.
func TestNothingAboutTheListPrecedesTheWelcome(t *testing.T) {
	r := newListRig(t, "a", "b")
	c := dialQuiet(t, r)
	// The socket's subscription is live once the server has registered it.
	eventually(t, "connection registered", func() bool {
		r.srv.liveMu.Lock()
		defer r.srv.liveMu.Unlock()
		return len(r.srv.live) == 1
	})
	if err := r.mgr.SetThreadPinned(context.Background(), "a", true); err != nil {
		t.Fatal(err)
	}
	c.noListFrame(150 * time.Millisecond)

	c.write(clientFrame{Type: "hello", ProtocolVersion: 1})
	w := welcomeOf(t, c)
	var pinned bool
	for _, m := range w.Threads {
		if m.ID == "a" {
			pinned = m.Pinned
		}
	}
	if !pinned {
		t.Fatal("the welcome does not carry the change made before it")
	}
	// It was in the welcome, so it is not sent again.
	c.noListFrame(150 * time.Millisecond)

	if err := r.mgr.SetThreadPinned(context.Background(), "b", true); err != nil {
		t.Fatal(err)
	}
	if f := c.listFrame(); f.Type != "threads_delta" || f.Ops[0].Thread.ID != "b" {
		t.Fatalf("got %s %+v after the welcome, want a delta for b", f.Type, f.Ops)
	}
}

// A change to the whole list (one no id names) resyncs it in full.
func TestAWholeListChangeResyncs(t *testing.T) {
	r := newListRig(t, "a", "b")
	c := dialWS(t, r.srv.Handler())
	welcomeOf(t, c)
	r.mgr.NotifyList()
	if f := c.listFrame(); f.Type != "threads" || len(f.Threads) != 2 {
		t.Fatalf("got %s with %d threads, want the whole list", f.Type, len(f.Threads))
	}
}
