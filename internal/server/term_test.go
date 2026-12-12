package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/store"
)

// termRig is a real server with a thread to root shells in, a paired client,
// and the *Server itself so a test can shorten the TTL and see the registry.
type termRig struct {
	srv    *Server
	ts     *httptest.Server
	guard  *auth.Guard
	client *http.Client

	logMu sync.Mutex
	logs  []string
}

// logged is what the server has logged so far, for a failure message: a
// shell that failed to start says why only there.
func (rig *termRig) logged() string {
	rig.logMu.Lock()
	defer rig.logMu.Unlock()
	return strings.Join(rig.logs, "; ")
}

func newTermRig(t *testing.T, ttl time.Duration) *termRig {
	t.Helper()
	// Plain sh: the user's own shell and its rc files are not under test.
	t.Setenv("SHELL", "/bin/sh")

	st, err := store.Open(filepath.Join(t.TempDir(), "term.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	guard := auth.New(st, true, auth.DefaultPort)
	mgr := newManager(st, func(string, ...any) {})
	t.Cleanup(mgr.Shutdown)

	now := time.Now().UnixMilli()
	if err := st.CreateThread(context.Background(), store.ThreadMeta{
		ID: "term-thread", Cwd: t.TempDir(), Harness: "claudecode",
		Title: "terminal", CreatedAt: now, UpdatedAt: now, Phase: "idle",
	}); err != nil {
		t.Fatal(err)
	}

	rig := &termRig{guard: guard}
	srv := New(Options{Manager: mgr, Store: st, Guard: guard, Logf: func(format string, args ...any) {
		rig.logMu.Lock()
		defer rig.logMu.Unlock()
		rig.logs = append(rig.logs, fmt.Sprintf(format, args...))
	}})
	srv.termTTL = ttl
	ts := httptest.NewServer(asRemote(srv.Handler()))
	t.Cleanup(func() {
		ts.Close()
		srv.termMu.Lock()
		var all []*termSession
		for _, sess := range srv.terms {
			all = append(all, sess)
		}
		srv.termMu.Unlock()
		for _, sess := range all {
			srv.termRemove(sess)
		}
	})
	rig.srv, rig.ts, rig.client = srv, ts, pairedClient(t, ts, guard)
	return rig
}

// dial opens a socket to the rig's thread.
func (rig *termRig) dial(t *testing.T, ctx context.Context, client *http.Client, query string) *websocket.Conn {
	t.Helper()
	return rig.dialQuery(t, ctx, client, "thread=term-thread&"+query)
}

func (rig *termRig) dialQuery(t *testing.T, ctx context.Context, client *http.Client, query string) *websocket.Conn {
	t.Helper()
	conn, err := rig.tryDial(ctx, client, query)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

// tryDial is dial without the *testing.T, for use off the test goroutine.
func (rig *termRig) tryDial(ctx context.Context, client *http.Client, query string) (*websocket.Conn, error) {
	url := "ws" + strings.TrimPrefix(rig.ts.URL, "http") + "/api/term?" + query
	conn, res, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		code := 0
		if res != nil {
			code = res.StatusCode
		}
		return nil, fmt.Errorf("dial %s: status %d: %w", query, code, err)
	}
	return conn, nil
}

func (rig *termRig) count() int {
	rig.srv.termMu.Lock()
	defer rig.srv.termMu.Unlock()
	return len(rig.srv.terms)
}

func (rig *termRig) session(id string) *termSession {
	rig.srv.termMu.Lock()
	defer rig.srv.termMu.Unlock()
	for _, sess := range rig.srv.terms {
		if strings.HasSuffix(sess.key, "\x00"+id) {
			return sess
		}
	}
	return nil
}

// termReader follows one socket's stream the way a client would: sync frames
// set the offset, binary frames advance it.
type termReader struct {
	conn   *websocket.Conn
	offset int64
	syncs  []int64
	live   int64
	cwds   []termCwdFrame
	out    strings.Builder
}

// next reads one frame, returning the close error once the socket ends.
func (tr *termReader) next(ctx context.Context) error {
	typ, data, err := tr.conn.Read(ctx)
	if err != nil {
		return err
	}
	if typ == websocket.MessageText {
		var f struct {
			Type   string `json:"type"`
			Offset int64  `json:"offset"`
			Live   int64  `json:"live"`
			Data   string `json:"data"`
			Root   string `json:"root"`
		}
		if json.Unmarshal(data, &f) == nil {
			switch f.Type {
			case "sync":
				tr.offset = f.Offset
				tr.syncs = append(tr.syncs, f.Offset)
				tr.live = f.Live
			case "cwd":
				tr.cwds = append(tr.cwds, termCwdFrame{Type: f.Type, Data: f.Data, Root: f.Root})
			}
		}
		return nil
	}
	tr.offset += int64(len(data))
	tr.out.Write(data)
	return nil
}

func (tr *termReader) until(t *testing.T, ctx context.Context, want string) {
	t.Helper()
	for !strings.Contains(tr.out.String(), want) {
		if err := tr.next(ctx); err != nil {
			t.Fatalf("waiting for %q, got %q then: %v", want, tr.out.String(), err)
		}
	}
}

// closed reads until the server closes the socket and returns its status.
func (tr *termReader) closed(t *testing.T, ctx context.Context) websocket.StatusCode {
	t.Helper()
	for {
		if err := tr.next(ctx); err != nil {
			if ctx.Err() != nil {
				t.Fatalf("socket was never closed: %v", err)
			}
			return websocket.CloseStatus(err)
		}
	}
}

func (tr *termReader) input(t *testing.T, ctx context.Context, s string) {
	t.Helper()
	frame, _ := json.Marshal(termClientFrame{Type: "input", Data: s})
	if err := tr.conn.Write(ctx, websocket.MessageText, frame); err != nil {
		t.Fatal(err)
	}
}

// cwd asks where the shell is and reads until the answer.
func (tr *termReader) cwd(t *testing.T, ctx context.Context) termCwdFrame {
	t.Helper()
	if err := tr.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"cwd"}`)); err != nil {
		t.Fatal(err)
	}
	for n := len(tr.cwds); len(tr.cwds) == n; {
		if err := tr.next(ctx); err != nil {
			t.Fatalf("waiting for a cwd reply: %v", err)
		}
	}
	return tr.cwds[len(tr.cwds)-1]
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func isEnded(sess *termSession) bool {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.ended
}

func attachedCount(sess *termSession) int {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.attached
}

func processGone(pid int) bool {
	return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}

func testCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// The point of the change: a socket drop is not the end of the shell, and
// what it printed meanwhile is waiting on reattach.
func TestTermOutputWhileDetachedIsReplayedOnReattach(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=replay")}
	if err := first.next(ctx); err != nil || len(first.syncs) != 1 || first.syncs[0] != 0 {
		t.Fatalf("a fresh terminal should open with sync 0, got %v (%v)", first.syncs, err)
	}
	// Quoted so the echo of the typed line cannot be what matches. The echo
	// itself is no signal: typed before sh prints its prompt, it can come
	// back with the prompt in the middle of it.
	first.input(t, ctx, "echo st\"\"arted; sleep 1; echo do\"\"ne\n")
	first.until(t, ctx, "started")
	received := first.offset
	first.conn.Close(websocket.StatusNormalClosure, "")

	sess := rig.session("replay")
	eventually(t, "the drop to detach", func() bool { return attachedCount(sess) == 0 })
	eventually(t, "the command to finish while detached", func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		data, _ := sess.ring.Since(received, termRingBytes)
		return strings.Contains(string(data), "done")
	})

	second := &termReader{conn: rig.dial(t, ctx, rig.client, "id=replay&attach=1&since="+strconv.FormatInt(received, 10))}
	if err := second.next(ctx); err != nil || len(second.syncs) != 1 || second.syncs[0] != received {
		t.Fatalf("reattach should resume at %d, got syncs %v (%v)", received, second.syncs, err)
	}
	second.until(t, ctx, "done")
	if strings.Contains(second.out.String(), "started") {
		t.Fatalf("reattach resent output the client already had: %q", second.out.String())
	}
}

func TestTermSyncMarksOutputFromBeforeTheAttachAsHistory(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=history")}
	if err := first.next(ctx); err != nil || first.live != 0 {
		t.Fatalf("a shell this socket started has no history, got live %d (%v)", first.live, err)
	}
	first.input(t, ctx, "echo be\"\"fore\n")
	first.until(t, ctx, "before")
	first.conn.Close(websocket.StatusNormalClosure, "")
	sess := rig.session("history")
	eventually(t, "the drop to detach", func() bool { return attachedCount(sess) == 0 })
	total := func() int64 {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		return sess.ring.Total()
	}
	// The shell is not done writing when "before" arrives: its prompt, the
	// rest of the line, a terminal mode sequence can all follow at any time.
	// So live is pinned between the totals on either side of the attach
	// rather than to one of them.
	earlier := total()
	second := &termReader{conn: rig.dial(t, ctx, rig.client, "id=history&attach=1")}
	if err := second.next(ctx); err != nil {
		t.Fatalf("a reattach should open with a sync frame: %v", err)
	}
	if later := total(); second.live < earlier || second.live > later {
		t.Fatalf("a reattach should mark what was written before it as history: live %d, want %d..%d", second.live, earlier, later)
	}
	second.until(t, ctx, "before")
	second.input(t, ctx, "echo af\"\"ter\n")
	second.until(t, ctx, "after")
	if second.offset <= second.live {
		t.Fatalf("output after the attach should land past live %d, stream at %d", second.live, second.offset)
	}
}

func TestTermAttachToUnknownIDClosesWith4404(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=nobody&attach=1")}
	if code := tr.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("close status %d, want 4404", code)
	}
	if rig.session("nobody") != nil {
		t.Fatal("attach=1 spawned a terminal")
	}
}

func TestTermIdleTTLKillsADetachedTerminal(t *testing.T) {
	rig := newTermRig(t, 50*time.Millisecond)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=idle")}
	_ = tr.next(ctx)
	sess := rig.session("idle")
	pid := sess.cmd.Process.Pid
	tr.conn.Close(websocket.StatusNormalClosure, "")

	eventually(t, "the idle terminal to be reaped", func() bool { return rig.session("idle") == nil })
	eventually(t, "the shell to die", func() bool { return processGone(pid) })

	again := &termReader{conn: rig.dial(t, ctx, rig.client, "id=idle&attach=1")}
	if code := again.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("attach after expiry closed %d, want 4404", code)
	}
}

func TestTermReattachStopsTheIdleTimer(t *testing.T) {
	const ttl = 150 * time.Millisecond
	rig := newTermRig(t, ttl)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=keep")}
	_ = first.next(ctx)
	sess := rig.session("keep")
	first.conn.Close(websocket.StatusNormalClosure, "")
	// Wait for the detach, so the timer really is running when we come back.
	eventually(t, "the drop to detach", func() bool { return attachedCount(sess) == 0 })

	second := &termReader{conn: rig.dial(t, ctx, rig.client, "id=keep&attach=1")}
	if err := second.next(ctx); err != nil || len(second.syncs) != 1 {
		t.Fatalf("reattach within the TTL failed: %v", err)
	}
	time.Sleep(3 * ttl)
	if rig.session("keep") != sess {
		t.Fatal("an attached terminal was reaped by the idle timer")
	}
	second.input(t, ctx, "echo al\"\"ive\n")
	second.until(t, ctx, "alive")
}

// One device, two sockets: the TTL only runs once both are gone.
func TestTermSurvivesWhileAnyAttachmentRemains(t *testing.T) {
	const ttl = 100 * time.Millisecond
	rig := newTermRig(t, ttl)
	ctx := testCtx(t)

	a := &termReader{conn: rig.dial(t, ctx, rig.client, "id=shared")}
	_ = a.next(ctx)
	b := &termReader{conn: rig.dial(t, ctx, rig.client, "id=shared&attach=1")}
	_ = b.next(ctx)
	sess := rig.session("shared")
	eventually(t, "both attached", func() bool { return attachedCount(sess) == 2 })

	// Input from either reaches the one shell; output reaches both.
	b.input(t, ctx, "echo fr\"\"om-b\n")
	a.until(t, ctx, "from-b")
	b.until(t, ctx, "from-b")

	a.conn.Close(websocket.StatusNormalClosure, "")
	eventually(t, "a to detach", func() bool { return attachedCount(sess) == 1 })
	time.Sleep(3 * ttl)
	if rig.session("shared") != sess {
		t.Fatal("the terminal was reaped with a socket still attached")
	}
}

func TestTermDeleteKillsTheTerminal(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=doomed")}
	_ = tr.next(ctx)
	pid := rig.session("doomed").cmd.Process.Pid

	del := func(id string) int {
		req, _ := http.NewRequest(http.MethodDelete, rig.ts.URL+"/api/term?id="+id, nil)
		res, err := rig.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if code := del("doomed"); code != http.StatusNoContent {
		t.Fatalf("DELETE returned %d, want 204", code)
	}
	// Closed, not exited: another tab on the same panel must not report
	// that the shell ended on its own.
	if code := tr.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("attached socket closed %d, want 4404", code)
	}
	eventually(t, "the shell to die", func() bool { return processGone(pid) })

	again := &termReader{conn: rig.dial(t, ctx, rig.client, "id=doomed&attach=1")}
	if code := again.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("attach after DELETE closed %d, want 4404", code)
	}
	// Closing a tab the server already lost is not an error.
	if code := del("doomed"); code != http.StatusNoContent {
		t.Fatalf("DELETE of a gone terminal returned %d, want 204", code)
	}
}

// A tab closed while its first socket was still resolving the command: the
// DELETE lands first, and the spawn behind it must not start a shell that
// nothing will ever reattach to or close.
func TestTermDeleteBeforeTheSpawnPreventsIt(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	req, _ := http.NewRequest(http.MethodDelete, rig.ts.URL+"/api/term?id=early", nil)
	res, err := rig.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=early")}
	if code := tr.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("spawn after DELETE closed %d, want 4404", code)
	}
	if rig.count() != 0 {
		t.Fatal("a shell was started for a closed id")
	}
	// Only that id: a different one still opens.
	other := &termReader{conn: rig.dial(t, ctx, rig.client, "id=later")}
	other.input(t, ctx, "echo o\"\"k\n")
	other.until(t, ctx, "ok")
}

// "Start a new shell" in a tab that was told its shell was closed elsewhere
// is the user asking again, and the closed id must not refuse it.
func TestTermFreshSpawnsUnderAClosedID(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	req, _ := http.NewRequest(http.MethodDelete, rig.ts.URL+"/api/term?id=reopened", nil)
	res, err := rig.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=reopened&fresh=1")}
	tr.input(t, ctx, "echo ba\"\"ck\n")
	tr.until(t, ctx, "back")
}

// An ended shell whose close the client never acknowledged is still held for
// replay; a fresh request replaces it rather than replaying the dead one.
func TestTermFreshReplacesAnEndedTerminal(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=again")}
	first.input(t, ctx, "echo ol\"\"d\n")
	first.until(t, ctx, "old")
	old := rig.session("again")
	first.conn.CloseNow()
	eventually(t, "the drop to detach", func() bool { return attachedCount(old) == 0 })
	old.end()

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=again&fresh=1")}
	tr.input(t, ctx, "echo ne\"\"w\n")
	tr.until(t, ctx, "new")
	if strings.Contains(tr.out.String(), "old") {
		t.Fatalf("the ended shell was replayed: %q", tr.out.String())
	}
	if rig.session("again") == old {
		t.Fatal("the ended shell is still registered")
	}
}

func TestTermShellExitClosesWith4000AndForgetsIt(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=quitter")}
	_ = tr.next(ctx)
	tr.input(t, ctx, "echo by\"\"e; exit\n")
	if code := tr.closed(t, ctx); code != termStatusExited {
		t.Fatalf("close status %d, want 4000", code)
	}
	// Output written just before the exit is drained, not dropped.
	if !strings.Contains(tr.out.String(), "bye") {
		t.Fatalf("the last output was lost: %q", tr.out.String())
	}
	eventually(t, "the session to be forgotten", func() bool { return rig.session("quitter") == nil })
}

func TestTermIsPrivateToTheDeviceThatOpenedIt(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	mine := &termReader{conn: rig.dial(t, ctx, rig.client, "id=private")}
	_ = mine.next(ctx)

	other := pairedClient(t, rig.ts, rig.guard)
	theirs := &termReader{conn: rig.dial(t, ctx, other, "id=private&attach=1")}
	if code := theirs.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("another device attached to the terminal: close %d, want 4404", code)
	}
	// Nor can it close it.
	req, _ := http.NewRequest(http.MethodDelete, rig.ts.URL+"/api/term?id=private", nil)
	res, err := other.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	mine.input(t, ctx, "echo st\"\"ill-here\n")
	mine.until(t, ctx, "still-here")
}

// A revoked phone loses its shells, including ones it is not attached to.
func TestTermRevokingTheDeviceKillsItsTerminals(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=revoked")}
	_ = tr.next(ctx)
	sess := rig.session("revoked")
	tr.conn.Close(websocket.StatusNormalClosure, "")
	eventually(t, "the drop to detach", func() bool { return attachedCount(sess) == 0 })

	rig.srv.closeDevice(sess.device)
	if rig.session("revoked") != nil {
		t.Fatal("a revoked device's terminal is still registered")
	}
	eventually(t, "the shell to die", func() bool { return processGone(sess.cmd.Process.Pid) })
}

func TestTermRejectsAMissingOrInvalidID(t *testing.T) {
	rig := newTermRig(t, time.Minute)

	for _, q := range []string{"", "id=", "id=has%20space", "id=" + strings.Repeat("x", 65)} {
		res, err := rig.client.Get(rig.ts.URL + "/api/term?thread=term-thread&" + q)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("%q returned %d, want 400", q, res.StatusCode)
		}
	}
}

// More output than the ring holds while detached: the client cannot get it
// all back, and the sync frame is how it learns where its copy resumes.
func TestTermReattachBehindTheRingResumesFromItsStart(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=flood")}
	_ = first.next(ctx)
	first.input(t, ctx, "echo st\"\"arted; sleep 1; head -c 400000 /dev/zero | tr '\\0' x; echo; echo fl\"\"ooded\n")
	first.until(t, ctx, "started")
	first.conn.Close(websocket.StatusNormalClosure, "")

	sess := rig.session("flood")
	eventually(t, "the flood to land while detached", func() bool {
		sess.mu.Lock()
		defer sess.mu.Unlock()
		data, _ := sess.ring.Since(sess.ring.Total()-64, 64)
		return strings.Contains(string(data), "flooded")
	})

	second := &termReader{conn: rig.dial(t, ctx, rig.client, "id=flood&attach=1&since=0")}
	second.conn.SetReadLimit(termFrameBytes * 2)
	_ = second.next(ctx)
	if len(second.syncs) != 1 || second.syncs[0] <= 0 {
		t.Fatalf("since=0 behind the ring should resync past 0, got %v", second.syncs)
	}
	second.until(t, ctx, "flooded")
	if got := len(second.out.String()); got > termRingBytes {
		t.Fatalf("replayed %d bytes, more than the ring holds", got)
	}
}

// A phone that reconnects twice at once sends two sockets for an id the server
// has not seen yet. They must share one shell, not have the second replace the
// first.
func TestTermConcurrentOpensOfOneIDShareAShell(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	// A few rounds, since the two only race if both miss the registry.
	for round := range 5 {
		id := "twin" + strconv.Itoa(round)
		var (
			wg    sync.WaitGroup
			conns [2]*websocket.Conn
			errs  [2]error
		)
		for i := range conns {
			wg.Add(1)
			go func() {
				defer wg.Done()
				conns[i], errs[i] = rig.tryDial(ctx, rig.client, "thread=term-thread&id="+id)
			}()
		}
		wg.Wait()
		for i, err := range errs {
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { conns[i].CloseNow() })
		}
		a, b := &termReader{conn: conns[0]}, &termReader{conn: conns[1]}
		// Each socket's first frame comes after its attachment is counted,
		// or is the close that says why there was none.
		for i, tr := range []*termReader{a, b} {
			if err := tr.next(ctx); err != nil {
				t.Fatalf("round %d: socket %d never attached: %v (server log: %s)", round, i, err, rig.logged())
			}
		}

		sess := rig.session(id)
		if sess == nil {
			t.Fatalf("round %d: no terminal registered (server log: %s)", round, rig.logged())
		}
		if n, ended := attachedCount(sess), isEnded(sess); n != 2 || ended {
			sess.mu.Lock()
			out, _ := sess.ring.Since(0, 4096)
			sess.mu.Unlock()
			t.Fatalf("round %d: %d attached, ended %v, want both on one live shell; it printed %q (server log: %s)",
				round, n, ended, out, rig.logged())
		}
		a.input(t, ctx, "echo sh\"\"ared"+strconv.Itoa(round)+"\n")
		a.until(t, ctx, "shared"+strconv.Itoa(round))
		b.until(t, ctx, "shared"+strconv.Itoa(round))
	}
	if n := rig.count(); n != 5 {
		t.Fatalf("%d terminals registered, want one per id", n)
	}
}

// The process finishing while the phone is away: its last words are waiting
// on reattach, and once they are read the id is gone.
func TestTermExitWhileDetachedIsReplayedThenForgotten(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id=late")}
	_ = first.next(ctx)
	first.input(t, ctx, "echo st\"\"arted; sleep 0.3; echo do\"\"ne; exit\n")
	first.until(t, ctx, "started")
	received := first.offset
	first.conn.Close(websocket.StatusNormalClosure, "")

	sess := rig.session("late")
	eventually(t, "the drop to detach", func() bool { return attachedCount(sess) == 0 })
	eventually(t, "the shell to exit while detached", func() bool { return isEnded(sess) })
	if rig.session("late") != sess {
		t.Fatal("an exited terminal was forgotten before its output was read")
	}

	second := &termReader{conn: rig.dial(t, ctx, rig.client, "id=late&attach=1&since="+strconv.FormatInt(received, 10))}
	second.until(t, ctx, "done")
	if code := second.closed(t, ctx); code != termStatusExited {
		t.Fatalf("replay of an exited terminal closed %d, want 4000", code)
	}
	eventually(t, "the drained terminal to be forgotten", func() bool { return rig.session("late") == nil })

	again := &termReader{conn: rig.dial(t, ctx, rig.client, "id=late&attach=1")}
	if code := again.closed(t, ctx); code != termStatusMissing {
		t.Fatalf("attach after the replay closed %d, want 4404", code)
	}
}

func TestTermExitedTerminalNobodyReadsIsForgottenAfterTheTTL(t *testing.T) {
	const ttl = time.Second
	rig := newTermRig(t, ttl)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=orphan")}
	_ = tr.next(ctx)
	tr.input(t, ctx, "echo st\"\"arted; sleep 0.2; exit\n")
	tr.until(t, ctx, "started")
	tr.conn.Close(websocket.StatusNormalClosure, "")

	sess := rig.session("orphan")
	eventually(t, "the shell to exit while detached", func() bool { return isEnded(sess) })
	if rig.session("orphan") != sess {
		t.Fatal("an exited terminal was forgotten before the TTL")
	}
	eventually(t, "the TTL to forget it", func() bool { return rig.session("orphan") == nil })
}

// A thread the server cannot root a shell in is a failure the client should
// stop retrying, which an HTTP error before the upgrade cannot tell it.
func TestTermUnknownThreadClosesWith4400(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dialQuery(t, ctx, rig.client, "thread=no-such-thread&id=stray")}
	if code := tr.closed(t, ctx); code != termStatusFailed {
		t.Fatalf("close status %d, want 4400", code)
	}
	if n := rig.count(); n != 0 {
		t.Fatalf("%d terminals registered after a failed start", n)
	}
}

// A sign-in that cannot start says why, since the reason is something the user
// can act on and the terminal has nothing else to show.
func TestTermSignInThatCannotStartSaysWhy(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	conn := rig.dialQuery(t, ctx, rig.client, "login=no-such-account&id=signin")
	_, _, err := conn.Read(ctx)
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != termStatusFailed || !strings.Contains(ce.Reason, "no-such-account") {
		t.Fatalf("closed with %v, want 4400 naming the account", err)
	}
}

func TestCloseReasonFitsACloseFrame(t *testing.T) {
	if got := closeReason("claude is not installed"); got != "claude is not installed" {
		t.Fatalf("a short reason became %q", got)
	}
	for pad := range 4 {
		got := closeReason(strings.Repeat("x", pad) + strings.Repeat("é—", 60))
		if len(got) > 123 || !utf8.ValidString(got) || !strings.HasSuffix(got, "…") {
			t.Fatalf("cut to %d bytes, valid=%v: %q", len(got), utf8.ValidString(got), got)
		}
	}
}

// A path the shell prints after a cd is relative to where the shell went, so
// the answer follows the cd rather than staying at the checkout root.
func TestTermCwdFollowsTheShell(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("no cwd lookup on " + runtime.GOOS)
	}
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)

	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=cwd")}
	if err := tr.next(ctx); err != nil {
		t.Fatal(err)
	}
	start := rig.session("cwd").cmd.Dir
	// The kernel reports where the shell is with symlinks resolved, and
	// macOS's temp dir sits behind one.
	real, err := filepath.EvalSymlinks(start)
	if err != nil {
		t.Fatal(err)
	}
	if got := tr.cwd(t, ctx); got.Data != real || got.Root != start {
		t.Fatalf("at start got %+v, want cwd %q and root %q", got, real, start)
	}

	tr.input(t, ctx, "mkdir sub && cd sub && echo in\"\"side\n")
	tr.until(t, ctx, "inside")
	// The root stays where the shell started.
	if got, want := tr.cwd(t, ctx), filepath.Join(real, "sub"); got.Data != want || got.Root != start {
		t.Fatalf("after cd got %+v, want cwd %q and root %q", got, want, start)
	}
}

// seqLines is what `seq from to` prints through a pty, which turns each \n
// into \r\n.
func seqLines(from, to int) string {
	var b strings.Builder
	for i := from; i <= to; i++ {
		b.WriteString(strconv.Itoa(i) + "\r\n")
	}
	return b.String()
}

// hundredLines fills a terminal's ring with exactly 1-100 as its last output:
// the shell is replaced by a sleep, so no prompt follows them.
func hundredLines(t *testing.T, ctx context.Context, rig *termRig, id string) *termSession {
	t.Helper()
	first := &termReader{conn: rig.dial(t, ctx, rig.client, "id="+id)}
	first.input(t, ctx, "seq 1 100; exec sleep 600\n")
	first.until(t, ctx, "\r\n99\r\n100\r\n")
	sess := rig.session(id)
	sess.mu.Lock()
	defer sess.mu.Unlock()
	data, _ := sess.ring.Since(sess.ring.Start(), termRingBytes)
	if !strings.HasSuffix(string(data), seqLines(1, 100)) {
		t.Fatalf("the ring does not end with 1-100: %q", data)
	}
	return sess
}

// A fresh mount keeps only so much scrollback, so it is sent only that much.
func TestTermAttachWithTailSendsOnlyTheLastLines(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)
	sess := hundredLines(t, ctx, rig, "tail")
	sess.mu.Lock()
	total := sess.ring.Total()
	sess.mu.Unlock()

	want := seqLines(91, 100)
	tr := &termReader{conn: rig.dial(t, ctx, rig.client, "id=tail&attach=1&tail=10")}
	tr.until(t, ctx, "100\r\n")
	if got := tr.out.String(); got != want {
		t.Fatalf("tail=10 streamed %q, want %q", got, want)
	}
	if at := total - int64(len(want)); len(tr.syncs) != 1 || tr.syncs[0] != at {
		t.Fatalf("syncs %v, want one at line 91's offset %d", tr.syncs, at)
	}
}

// A reconnect needs exactly the gap, so a since wins over a tail.
func TestTermAttachWithSinceIgnoresTail(t *testing.T) {
	rig := newTermRig(t, time.Minute)
	ctx := testCtx(t)
	sess := hundredLines(t, ctx, rig, "since")
	sess.mu.Lock()
	since := sess.ring.Total() - int64(len(seqLines(51, 100)))
	sess.mu.Unlock()

	tr := &termReader{conn: rig.dial(t, ctx, rig.client,
		"id=since&attach=1&tail=10&since="+strconv.FormatInt(since, 10))}
	tr.until(t, ctx, "\r\n100\r\n")
	if got, want := tr.out.String(), seqLines(51, 100); got != want {
		t.Fatalf("since=%d streamed %q, want %q", since, got, want)
	}
	if len(tr.syncs) != 1 || tr.syncs[0] != since {
		t.Fatalf("syncs %v, want one at %d", tr.syncs, since)
	}
}
