package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// restartRig is an orchRig whose server can be restarted: the same database,
// opened again by a fresh store, manager, harness and server, the way
// cmd/omniplex boots.
type restartRig struct {
	*orchRig
	path string
	// holdContinuations makes the continuation of a cut turn a HOLD turn on
	// the next boot's harness, so a test can look at a thread before it ends.
	holdContinuations bool
	// stalled, when set, makes the next boot's harness starts hang until the
	// test is over, and is signalled as one begins.
	stalled chan struct{}
	logf    func(string, ...any)
}

func newRestartRig(t *testing.T) *restartRig {
	t.Helper()
	return newRestartRigWindow(t, 100*time.Millisecond)
}

// newRestartRigWindow is a restartRig whose first boot batches wakes for
// window: a server reads wakeWindow as it boots, so it is set before then.
func newRestartRigWindow(t *testing.T, window time.Duration) *restartRig {
	t.Helper()
	// Goroutines of a server that was restarted can outlive the test; they
	// log nowhere once it is over.
	var (
		logMu sync.Mutex
		over  bool
	)
	t.Cleanup(func() { logMu.Lock(); over = true; logMu.Unlock() })
	prev := wakeWindow
	wakeWindow = window
	t.Cleanup(func() { wakeWindow = prev })
	t.Setenv("HOME", t.TempDir())
	t.Setenv("OMNIPLEX_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	r := &restartRig{orchRig: &orchRig{}, path: filepath.Join(t.TempDir(), "orch.db")}
	r.logf = func(format string, a ...any) {
		logMu.Lock()
		defer logMu.Unlock()
		if !over {
			t.Logf(format, a...)
		}
	}
	r.up(t)
	return r
}

// up boots a server over the rig's database.
func (r *restartRig) up(t *testing.T) {
	t.Helper()
	st, err := store.Open(r.path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := newOrchAdapter("orch")
	var ad adapter.Adapter = h
	if r.holdContinuations {
		ad = holdingAdapter{h}
	}
	var release chan struct{}
	if r.stalled != nil {
		release = make(chan struct{})
		ad = stallingAdapter{h, r.stalled, release}
	}
	mgr := newManager(st, r.logf, ad)
	t.Cleanup(mgr.Shutdown)
	if release != nil {
		// Before the shutdown, which waits for the start to end.
		t.Cleanup(func() { close(release) })
	}
	mgr.ResumeInterrupted()
	signer := artefact.NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	srv := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort), ArtefactSigner: signer, Logf: r.logf})
	t.Cleanup(srv.Close)
	remote := httptest.NewServer(asRemote(srv.Handler()))
	t.Cleanup(remote.Close)
	r.h = h
	r.toolRig = &toolRig{t: t, st: st, mgr: mgr, srv: srv, signer: signer, remote: remote}
}

// down stops the server as a restart does: the harnesses and the database
// go first, so a wait still in flight never gets to settle what it owes. Its
// caller's connection drops last.
func (r *restartRig) down() {
	old := r.toolRig
	old.srv.Close()
	old.mgr.Shutdown()
	old.st.Close()
	old.remote.CloseClientConnections()
	old.remote.Close()
}

func (r *restartRig) restart() {
	r.t.Helper()
	r.down()
	r.up(r.t)
}

// heldStarting waits for a HOLD turn whose prompt starts with prefix, and
// returns that prompt.
func (r *restartRig) heldStarting(prefix string) string {
	r.t.Helper()
	var got string
	eventually(r.t, prefix+" runs", func() bool {
		r.h.mu.Lock()
		defer r.h.mu.Unlock()
		for p := range r.h.held {
			if strings.HasPrefix(p, prefix) {
				got = p
				return true
			}
		}
		return false
	})
	return got
}

// wokenOnce waits for parent's first wake on this boot's harness, gives a
// second one time to come, and returns the one.
func (r *restartRig) wokenOnce(parent string) string {
	r.t.Helper()
	eventually(r.t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	time.Sleep(3 * wakeWindow)
	w := r.wakes(parent)
	if len(w) != 1 {
		r.t.Fatalf("parent woken %d times: %q", len(w), w)
	}
	return w[0]
}

// holdingAdapter turns the continuation of a cut turn into a HOLD turn.
type holdingAdapter struct{ *orchAdapter }

func (a holdingAdapter) CreateSession(ctx context.Context, hs adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	s, err := a.orchAdapter.CreateSession(ctx, hs, o)
	if err != nil {
		return nil, err
	}
	return holdingSession{s.(*orchSession)}, nil
}

type holdingSession struct{ *orchSession }

func (s holdingSession) Prompt(ctx context.Context, p adapter.PromptInput) error {
	if strings.HasPrefix(p.Text, "[omniplex]") {
		p.Text = "HOLD " + p.Text
	}
	return s.orchSession.Prompt(ctx, p)
}

// stallingAdapter is a harness whose starts hang until released: one that
// will not answer.
type stallingAdapter struct {
	*orchAdapter
	started chan<- struct{}
	release <-chan struct{}
}

func (a stallingAdapter) CreateSession(context.Context, adapter.HostServices, adapter.CreateOptions) (adapter.Session, error) {
	select {
	case a.started <- struct{}{}:
	default:
	}
	<-a.release
	return nil, errors.New("released")
}

// A parent owed a child that a restart caught mid-turn is still owed it:
// not finished while the child's continuation runs, and woken once with
// what that continuation said.
func TestARestartKeepsAChildsResultOwed(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD child")
	r.running("HOLD child")

	r.holdContinuations = true
	r.restart()
	cont := r.heldStarting("HOLD [omniplex]")
	if got := r.h.promptsOf(child); len(got) != 1 || got[0] != cont {
		t.Fatalf("child prompted %q after the restart, want only its continuation", got)
	}
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q before the child's continuation finished", w)
	}
	if !r.srv.orch.busy(parent) {
		t.Fatal("parent reads as finished while its child's result is still owed")
	}

	r.h.release(t, cont)
	w := r.wokenOnce(parent)
	if !strings.Contains(w, child) || !strings.Contains(w, "finished "+cont) {
		t.Fatalf("wake = %q, want child %s's continuation", w, child)
	}
	eventually(t, "the parent is no longer owed anything", func() bool { return !r.srv.orch.busy(parent) })
}

// A child's result still inside its wake's window when the server went down
// wakes the parent once after it comes back.
func TestARestartKeepsAWakeNotYetSent(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	parent, _ := r.parent()
	r.delegate(parent, "quick")
	eventually(t, "the wake is recorded", func() bool {
		ws, err := r.st.PendingWakes(context.Background())
		return err == nil && len(ws) == 1
	})

	r.down()
	wakeWindow = 100 * time.Millisecond
	r.up(t)
	if w := r.wokenOnce(parent); !strings.Contains(w, "done: quick") {
		t.Fatalf("wake = %q, want the child's result", w)
	}
}

// A server stopping while a wake waits on a harness start that will not
// finish stops anyway, and keeps the wake for the next start.
func TestAStopDuringAStalledWakeKeepsIt(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	parent, _ := r.parent()
	r.delegate(parent, "quick")
	eventually(t, "the wake is recorded", func() bool {
		ws, err := r.st.PendingWakes(context.Background())
		return err == nil && len(ws) == 1
	})

	r.down()
	r.stalled = make(chan struct{}, 1)
	r.up(t)
	select {
	case <-r.stalled:
	case <-time.After(10 * time.Second):
		t.Fatal("the restored wake never started its parent's harness")
	}
	closed := make(chan struct{})
	go func() {
		r.srv.Close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(10 * time.Second):
		t.Fatal("close waited on the stalled harness start")
	}
	ws, err := r.st.PendingWakes(context.Background())
	if err != nil || len(ws) != 1 || ws[0].Parent != parent {
		t.Fatalf("wakes after the stop = %+v, %v; want the parent's wake kept", ws, err)
	}
}

// A child deleted after its result went into a wake, before the wake was
// sent, is news of nothing: the parent is not woken for it, even when the
// wake is read back after a restart.
func TestAWakeForADeletedChildIsNotSent(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	parent, _ := r.parent()
	ctx := context.Background()
	child := r.delegate(parent, "quick")
	eventually(t, "the wake is recorded", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && len(ws) == 1
	})
	if err := r.mgr.Delete(ctx, child, false); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the child is deleted", func() bool {
		_, err := r.st.Thread(ctx, child)
		return errors.Is(err, store.ErrNotFound)
	})

	r.down()
	wakeWindow = 100 * time.Millisecond
	r.up(t)
	// The row goes whether the wake is dropped or sent; a sent one reaches
	// the harness well within the sleep after.
	eventually(t, "the wake is settled", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && len(ws) == 0
	})
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q for a deleted child, want nothing", w)
	}
	if r.srv.orch.busy(parent) {
		t.Fatal("parent still collecting news of a deleted child")
	}
}

// A wake left with nothing to say once a deleted child's news is dropped
// was all that kept its parent busy: the parent's own result then goes to
// the thread that delegated it.
func TestAWakeDroppedForADeletedChildLetsItsParentsResultThrough(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	top, _ := r.parent()
	ctx := context.Background()
	mid := r.delegate(top, "HOLD mid")
	r.running("HOLD mid")
	child := r.delegate(mid, "HOLD child")
	r.running("HOLD child")
	r.h.release(t, "HOLD mid")
	r.h.release(t, "HOLD child")
	eventually(t, "the child's news waits for mid's wake", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && slices.ContainsFunc(ws, func(w store.PendingWake) bool { return w.Parent == mid })
	})
	if err := r.mgr.Delete(ctx, child, false); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the child is deleted", func() bool {
		_, err := r.st.Thread(ctx, child)
		return errors.Is(err, store.ErrNotFound)
	})

	// The delete's own list changes rescan as they land; one after the
	// flush would hide a flush that leaves mid's result unseen.
	time.Sleep(300 * time.Millisecond)
	r.srv.orch.flush(mid) // its window, cut short
	eventually(t, "mid's result goes into top's wake", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && slices.ContainsFunc(ws, func(w store.PendingWake) bool {
			return w.Parent == top && slices.ContainsFunc(w.Entries, func(e store.WakeEntry) bool {
				return e.ID == mid && strings.Contains(e.Text, "finished HOLD mid")
			})
		})
	})
	if got := r.wakes(mid); len(got) != 0 {
		t.Fatalf("mid woken with %q for a deleted child, want nothing", got)
	}
}

// A wake forgotten because its parent was closed inside the window was all
// that kept that parent busy: the parent's own result then goes to the
// thread that delegated it.
func TestAWakeForgottenForAClosedParentLetsItsResultThrough(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	top, _ := r.parent()
	ctx := context.Background()
	mid := r.delegate(top, "HOLD mid")
	r.running("HOLD mid")
	r.delegate(mid, "HOLD child")
	r.running("HOLD child")
	r.h.release(t, "HOLD mid")
	r.h.release(t, "HOLD child")
	eventually(t, "the child's news waits for mid's wake", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && slices.ContainsFunc(ws, func(w store.PendingWake) bool { return w.Parent == mid })
	})
	if err := r.mgr.Close(ctx, mid, "closed"); err != nil {
		t.Fatal(err)
	}

	// The close's own list change rescans as it lands; one after the flush
	// would hide a flush that leaves mid's result unseen.
	time.Sleep(300 * time.Millisecond)
	r.srv.orch.flush(mid) // its window, cut short
	eventually(t, "mid's result goes into top's wake", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && slices.ContainsFunc(ws, func(w store.PendingWake) bool {
			return w.Parent == top && slices.ContainsFunc(w.Entries, func(e store.WakeEntry) bool { return e.ID == mid })
		})
	})
}

// A wake queued on a parent mid-turn when the server went down is held with
// the rest of its queue after the restart. It is taken back and sent again:
// once, after the parent's own continuation, with nothing left held.
func TestARestartRedeliversAQueuedWakeOnce(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "HOLD parent", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD parent")
	child := r.delegate(parent, "quick")
	eventually(t, "the wake waits in the parent's queue", func() bool {
		s, err := a.State(ctx)
		return err == nil && len(s.Queued) == 1 && strings.HasPrefix(s.Queued[0].Prompt, "[Omniplex]")
	})

	r.restart()
	w := r.wokenOnce(parent)
	if !strings.Contains(w, "done: quick") {
		t.Fatalf("wake = %q, want the child's result", w)
	}
	// Sent again from what the last process kept, it still names the thread.
	eventually(t, "the wake's prompt is in the transcript", func() bool { return len(r.wakeItems(parent)) == 1 })
	if th := r.wakeItems(parent)[0].Threads; len(th) != 1 || th[0].ID != child || th[0].Status != "completed" {
		t.Fatalf("restored wake threads = %+v, want %s", th, child)
	}
	prompts := r.h.promptsOf(parent)
	cont := slices.IndexFunc(prompts, func(p string) bool { return strings.HasPrefix(p, "[omniplex]") })
	wake := slices.Index(prompts, w)
	if cont < 0 || cont > wake {
		t.Fatalf("parent prompted %q, want its continuation before the wake", prompts)
	}
	eventually(t, "the parent's queue is empty", func() bool {
		a, err := r.mgr.View(ctx, parent)
		if err != nil {
			return false
		}
		s, err := a.State(ctx)
		return err == nil && len(s.Queued) == 0
	})
}

// A delegate_task that waits, in flight when the server went down, owes its
// result to the caller: the restart cut the wait short, so a wake brings it.
func TestARestartDuringAWaitStillDeliversTheResult(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	res := r.start(ctx, parent, "delegate_task", map[string]any{"prompt": "HOLD child", "wait": true})
	r.running("HOLD child")
	var child string
	eventually(t, "the child is recorded", func() bool {
		list, err := r.st.ListThreads(ctx)
		if err != nil {
			return false
		}
		for _, m := range list {
			if m.ParentID == parent {
				child = m.ID
				return true
			}
		}
		return false
	})

	r.restart()
	<-res
	w := r.wokenOnce(parent)
	if !strings.Contains(w, child) || !strings.Contains(w, "done: [omniplex]") {
		t.Fatalf("wake = %q, want child %s's continuation", w, child)
	}
}

// A child that finished as the server went down, before its parent was
// told, wakes the parent once on the next start.
func TestARestartWakesForAResultThatLandedAsItWentDown(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	parent, _ := r.parent()
	child := r.delegate(parent, "quick")
	eventually(t, "the wake is recorded", func() bool {
		ws, err := r.st.PendingWakes(context.Background())
		return err == nil && len(ws) == 1
	})
	r.down()

	// What the store holds when the server stops between the child
	// finishing and the scan that would have told its parent.
	ctx := context.Background()
	st, err := store.Open(r.path)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteWake(ctx, parent); err != nil {
		t.Fatal(err)
	}
	if err := st.SaveOwed(ctx, store.OwedResult{Child: child, Parent: parent}); err != nil {
		t.Fatal(err)
	}
	st.Close()

	wakeWindow = 100 * time.Millisecond
	r.up(t)
	if w := r.wokenOnce(parent); !strings.Contains(w, child) || !strings.Contains(w, "done: quick") {
		t.Fatalf("wake = %q, want child %s's result", w, child)
	}
	eventually(t, "nothing is left owed", func() bool {
		owed, err := r.st.OwedResults(ctx)
		return err == nil && len(owed) == 0 && !r.srv.orch.busy(parent)
	})
}

// A wake that ran before the server went down is settled on the next start
// from the parent's record: its harness is not started to look, and it is
// not woken again.
func TestARestartLeavesAWakeThatRanAlone(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "HOLD parent", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD parent")
	r.delegate(parent, "quick")
	eventually(t, "the wake waits in the parent's queue", func() bool {
		s, err := a.State(ctx)
		return err == nil && len(s.Queued) == 1
	})
	r.h.release(t, "HOLD parent")
	eventually(t, "the wake runs", func() bool { return len(r.wakes(parent)) == 1 })
	eventually(t, "the parent is idle", func() bool {
		s, err := a.State(ctx)
		return err == nil && len(s.Queued) == 0 && s.Phase == "idle"
	})

	r.restart()
	eventually(t, "the wake is settled", func() bool {
		ws, err := r.st.PendingWakes(ctx)
		return err == nil && len(ws) == 0
	})
	time.Sleep(3 * wakeWindow)
	r.h.mu.Lock()
	started := r.h.sessions[parent]
	r.h.mu.Unlock()
	if started != 0 || len(r.wakes(parent)) != 0 {
		t.Fatalf("parent's harness started %d times and woken %q after the restart, want neither", started, r.wakes(parent))
	}
}

// A wait that fails leaves nothing owed for its threads that were not owed
// before it: after a restart, one of them finishing wakes nobody.
func TestAFailedWaitOwesNothingAfterARestart(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	done := r.delegate(parent, "quick")
	eventually(t, "the parent is woken with its result", func() bool { return len(r.wakes(parent)) == 1 })
	a, err := r.mgr.Get(ctx, done)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "HOLD again", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD again")
	gone := r.delegate(parent, "HOLD gone")
	r.running("HOLD gone")

	res := r.start(ctx, parent, "thread_wait", map[string]any{"ids": []string{done, gone}, "timeout_seconds": 600})
	eventually(t, "the wait holds the thread it does not owe", func() bool {
		owed, err := r.st.OwedResults(ctx)
		return err == nil && slices.ContainsFunc(owed, func(o store.OwedResult) bool { return o.Child == done })
	})
	if err := r.mgr.Delete(ctx, gone, false); err != nil {
		t.Fatal(err)
	}
	if got := <-res; got.code == http.StatusOK {
		t.Fatalf("thread_wait on a deleted thread = %q, want an error", got.text)
	}

	r.restart()
	eventually(t, "the thread's cut turn is continued", func() bool {
		return slices.ContainsFunc(r.h.promptsOf(done), func(p string) bool { return strings.HasPrefix(p, "[omniplex]") })
	})
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 || r.srv.orch.busy(parent) {
		t.Fatalf("parent woken with %q after a failed wait and a restart, want nothing owed", w)
	}
}

// teardownHook is a deprovision hook for a delegateRepo's folder that a test
// holds: each run is counted, then fails while failing, or else waits for
// release.
type teardownHook struct {
	t                *testing.T
	log, gate, fails string
}

func newTeardownHook(d delegateRepo) teardownHook {
	d.t.Helper()
	dir := d.t.TempDir()
	h := teardownHook{t: d.t, log: filepath.Join(dir, "starts"), gate: filepath.Join(dir, "release"), fails: filepath.Join(dir, "fail")}
	d.hook("deprovision", "deprovision.sh", "#!/bin/sh\necho x >> '"+h.log+"'\n[ -f '"+h.fails+"' ] && exit 1\nwhile [ ! -f '"+h.gate+"' ]; do sleep 0.05; done\n")
	// A run a test never let go of ends with it.
	d.t.Cleanup(func() { _ = os.WriteFile(h.gate, nil, 0o600) })
	return h
}

func (h teardownHook) starts() int {
	b, _ := os.ReadFile(h.log)
	return strings.Count(string(b), "x")
}

func (h teardownHook) release() {
	h.t.Helper()
	if err := os.WriteFile(h.gate, nil, 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func (h teardownHook) failing(on bool) {
	h.t.Helper()
	var err error
	if on {
		err = os.WriteFile(h.fails, nil, 0o600)
	} else {
		err = os.Remove(h.fails)
	}
	if err != nil {
		h.t.Fatal(err)
	}
}

// finishedChild delegates a worktree child to d's parent that finishes at
// once, and waits for its news to wait in the parent's wake.
func finishedChild(t *testing.T, d delegateRepo) store.ThreadMeta {
	t.Helper()
	child, _ := d.worktree(map[string]any{"branch": "issue/9-x"})
	eventually(t, "the child's news waits for the parent's wake", func() bool {
		ws, err := d.st.PendingWakes(context.Background())
		return err == nil && slices.ContainsFunc(ws, func(w store.PendingWake) bool {
			return w.Parent == d.parent && slices.ContainsFunc(w.Entries, func(e store.WakeEntry) bool { return e.ID == child.ID })
		})
	})
	return child
}

// deletingChild is a finishedChild being deleted, worktree and all, its
// teardown held by h.
func deletingChild(t *testing.T, d delegateRepo, h teardownHook) store.ThreadMeta {
	t.Helper()
	child := finishedChild(t, d)
	if err := d.mgr.Delete(context.Background(), child.ID, true); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the child's teardown runs", func() bool { return h.starts() == 1 })
	return child
}

func (r *restartRig) wakesSettled() {
	r.t.Helper()
	eventually(r.t, "the wakes are settled", func() bool {
		ws, err := r.st.PendingWakes(context.Background())
		return err == nil && len(ws) == 0
	})
}

func (r *restartRig) deleted(id string) {
	r.t.Helper()
	eventually(r.t, "the thread is deleted", func() bool {
		_, err := r.st.Thread(context.Background(), id)
		return errors.Is(err, store.ErrNotFound)
	})
}

// A child deleted inside its parent's wake window, whose teardown outlasts
// the window, does not wake the parent: the row is still there, but on its
// way out.
func TestAWakeForAChildStillBeingDeletedIsNotSent(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	d := newDelegateRepoOn(t, r.orchRig)
	h := newTeardownHook(d)
	child := deletingChild(t, d, h)

	r.srv.orch.flush(d.parent) // the window ends mid-teardown
	if _, err := r.st.Thread(context.Background(), child.ID); err != nil {
		t.Fatalf("the child's row went before its teardown ended: %v", err)
	}
	r.wakesSettled()
	h.release()
	r.deleted(child.ID)
	time.Sleep(300 * time.Millisecond)
	if w := r.wakes(d.parent); len(w) != 0 {
		t.Fatalf("parent woken with %q for a child being deleted, want nothing", w)
	}
	if r.srv.orch.busy(d.parent) {
		t.Fatal("parent still collecting news of a deleted child")
	}
}

// A server killed in the middle of a child's delete leaves the row cleaning.
// The next start does not wake the parent for it, and finishes the delete
// rather than leaving it in cleanup_failed.
func TestARestartMidDeleteFinishesItAndWakesNobody(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	d := newDelegateRepoOn(t, r.orchRig)
	h := newTeardownHook(d)
	child := deletingChild(t, d, h)

	r.down()
	// A stop kills the hook, and the delete fails; a kill leaves it as it
	// was, which a stop that lost the race to write its failure does too.
	st, err := store.Open(r.path)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetCleaning(context.Background(), child.ID, true, true); err != nil {
		t.Fatal(err)
	}
	st.Close()
	wakeWindow = 100 * time.Millisecond
	r.up(t)
	eventually(t, "the delete is taken up again", func() bool { return h.starts() == 2 })
	if p := d.phase(child.ID); p != "cleaning" {
		t.Fatalf("child is %s mid-teardown after the restart, want cleaning", p)
	}
	r.wakesSettled()
	h.release()
	r.deleted(child.ID)
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(d.parent); len(w) != 0 {
		t.Fatalf("parent woken with %q for a deleted child, want nothing", w)
	}
}

// A child whose delete failed, as one a stopping server cut short does, is
// not news for its parent; the next start tries the delete again.
func TestARestartRetriesAFailedDelete(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	d := newDelegateRepoOn(t, r.orchRig)
	h := newTeardownHook(d)
	h.failing(true)
	child := deletingChild(t, d, h)
	eventually(t, "the delete fails", func() bool { return d.phase(child.ID) == "cleanup_failed" })

	r.srv.orch.flush(d.parent)
	r.wakesSettled()
	h.failing(false)
	h.release()
	wakeWindow = 100 * time.Millisecond
	r.restart()
	r.deleted(child.ID)
	if h.starts() != 2 {
		t.Fatalf("hook ran %d times, want once more after the restart", h.starts())
	}
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(d.parent); len(w) != 0 {
		t.Fatalf("parent woken with %q for a deleted child, want nothing", w)
	}
}

// Closing a child inside its parent's wake window is not deleting it: the
// parent is still woken with what it did, however long the teardown takes.
func TestAWakeForAChildBeingClosedIsSent(t *testing.T) {
	r := newRestartRigWindow(t, time.Hour)
	d := newDelegateRepoOn(t, r.orchRig)
	h := newTeardownHook(d)
	child := finishedChild(t, d)
	if err := r.mgr.Cleanup(context.Background(), child.ID); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the child's teardown runs", func() bool { return h.starts() == 1 })

	r.srv.orch.flush(d.parent)
	wakeWindow = 100 * time.Millisecond // how long wokenOnce waits for a second
	w := r.wokenOnce(d.parent)
	if !strings.Contains(w, "done: go") {
		t.Fatalf("wake = %q, want the closed child's result", w)
	}
	h.release()
	eventually(t, "the child is closed", func() bool { return d.phase(child.ID) == "closed" })
}
