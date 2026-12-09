package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/project"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/push"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
)

// orchAdapter is a harness whose turns a test scripts by prompt:
//
//	HOLD …  runs until release, or until stopped
//	ASK …   asks a question and replies with the answer
//	PERM …  asks for a permission and replies with the outcome
//	FAIL …  ends in error at once
//	SHELL n starts background shell n and ends its turn; endShell finishes it
//	SUBAGENT n is SHELL for a background subagent
//	else    replies "done: <prompt>" at once
type orchAdapter struct {
	id string

	mu       sync.Mutex
	prompts  map[string][]string // by thread
	held     map[string]func()   // by prompt
	shells   map[string]func()   // running, by name
	sessions map[string]int      // harness starts, by thread
}

func newOrchAdapter(id string) *orchAdapter {
	return &orchAdapter{id: id, prompts: map[string][]string{}, held: map[string]func(){}, shells: map[string]func(){}, sessions: map[string]int{}}
}

func (a *orchAdapter) ID() string { return a.id }
func (a *orchAdapter) Meta() adapter.HarnessMeta {
	return adapter.HarnessMeta{ID: a.id, Name: "Harness " + a.id}
}
func (*orchAdapter) Models() []adapter.ModelMeta {
	return []adapter.ModelMeta{{ID: "test-model", Label: "Test", Default: true, Efforts: []string{"low", "high"}}}
}
func (a *orchAdapter) ListModels(context.Context, map[string]string) ([]adapter.ModelMeta, error) {
	return a.Models(), nil
}
func (*orchAdapter) PermissionModes() []adapter.PermissionModeMeta {
	return []adapter.PermissionModeMeta{
		{ID: "ask", Label: "Ask", Level: adapter.LevelAsk, Default: true},
		{ID: "edits", Label: "Edits", Level: adapter.LevelEdits},
		{ID: "all", Label: "All", Level: adapter.LevelAll},
	}
}
func (*orchAdapter) Probe(context.Context, map[string]string) adapter.Availability {
	return adapter.Ready(nil)
}
func (a *orchAdapter) CreateSession(_ context.Context, hs adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	a.mu.Lock()
	a.sessions[o.ThreadID]++
	a.mu.Unlock()
	return &orchSession{owner: a, hs: hs, thread: o.ThreadID, events: make(chan proto.Emission, 64)}, nil
}

func (a *orchAdapter) promptsOf(threadID string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.prompts[threadID]...)
}

// release ends a HOLD turn with a reply.
func (a *orchAdapter) release(t *testing.T, prompt string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		a.mu.Lock()
		f := a.held[prompt]
		delete(a.held, prompt)
		a.mu.Unlock()
		if f != nil {
			f()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("no turn holds %q", prompt)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// endShell finishes a SHELL turn's background shell, and the harness opens a
// turn of its own on it, as Claude does on a background task's notification.
func (a *orchAdapter) endShell(t *testing.T, name string) {
	t.Helper()
	a.mu.Lock()
	f := a.shells[name]
	delete(a.shells, name)
	a.mu.Unlock()
	if f == nil {
		t.Fatalf("no shell %q running", name)
	}
	f()
}

type orchSession struct {
	owner  *orchAdapter
	hs     adapter.HostServices
	thread string
	events chan proto.Emission

	mu     sync.Mutex
	closed bool
	turn   string // running
}

func (s *orchSession) emit(e proto.Emission) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		s.events <- e
	}
}

// finish ends turn with reply, once: a stop may have ended it already.
func (s *orchSession) finish(turn, reply string, stop string) {
	s.mu.Lock()
	if s.turn != turn || s.closed {
		s.mu.Unlock()
		return
	}
	s.turn = ""
	s.mu.Unlock()
	if reply != "" {
		s.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{TurnID: turn, Role: "agent", Kind: "text", BlockID: turn, Delta: reply}))
	}
	s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turn, StopReason: stop}))
}

func (s *orchSession) Prompt(_ context.Context, p adapter.PromptInput) error {
	s.owner.mu.Lock()
	s.owner.prompts[s.thread] = append(s.owner.prompts[s.thread], p.Text)
	s.owner.mu.Unlock()
	s.mu.Lock()
	s.turn = p.TurnID
	s.mu.Unlock()
	turn := p.TurnID
	switch {
	case strings.HasPrefix(p.Text, "HOLD"):
		s.owner.mu.Lock()
		s.owner.held[p.Text] = func() { s.finish(turn, "finished "+p.Text, proto.StopEndTurn) }
		s.owner.mu.Unlock()
	case strings.HasPrefix(p.Text, "ASK"):
		go func() {
			res, err := s.hs.Elicit(context.Background(), adapter.ElicitationRequest{TurnID: turn, Prompt: "Which colour?",
				Schema: json.RawMessage(`{"type":"object","properties":{"q0":{"type":"string","title":"Colour","enum":["red","blue"]}},"required":["q0"]}`)})
			if err != nil {
				return
			}
			s.finish(turn, "answered "+string(res.Value), proto.StopEndTurn)
		}()
	case strings.HasPrefix(p.Text, "PERM"):
		go func() {
			out, err := s.hs.RequestPermission(context.Background(), adapter.PermissionRequest{TurnID: turn, ToolCallID: "c-" + turn, ToolName: "Bash", Title: "rm -rf build"})
			if err != nil {
				return
			}
			s.finish(turn, "permission "+out.Outcome, proto.StopEndTurn)
		}()
	case strings.HasPrefix(p.Text, "SHELL "), strings.HasPrefix(p.Text, "SUBAGENT "):
		word, name, _ := strings.Cut(p.Text, " ")
		kind := proto.JobShell
		if word == "SUBAGENT" {
			kind = proto.JobAgent
		}
		job := "job-" + turn
		s.owner.mu.Lock()
		s.owner.shells[name] = func() {
			s.emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: job, Status: proto.JobCompleted}))
			woke := "wake-" + job
			s.mu.Lock()
			s.turn = woke
			s.mu.Unlock()
			s.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: woke, Origin: proto.OriginWakeup}))
			s.finish(woke, name+" finished", proto.StopEndTurn)
		}
		s.owner.mu.Unlock()
		bg := true
		go func() {
			s.emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: job, Kind: kind, Name: name, Status: proto.JobRunning, Backgrounded: &bg}))
			s.finish(turn, "started "+name+" in the background", proto.StopEndTurn)
		}()
	case strings.HasPrefix(p.Text, "FAIL"):
		go func() {
			s.mu.Lock()
			if s.turn != turn || s.closed {
				s.mu.Unlock()
				return
			}
			s.turn = ""
			s.mu.Unlock()
			s.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turn, StopReason: proto.StopError, Error: "boom: " + p.Text}))
		}()
	default:
		go s.finish(turn, "done: "+p.Text, proto.StopEndTurn)
	}
	return nil
}

func (s *orchSession) Cancel(context.Context) error {
	s.mu.Lock()
	turn := s.turn
	s.mu.Unlock()
	if turn != "" {
		go s.finish(turn, "", proto.StopCancelled)
	}
	return nil
}
func (s *orchSession) Events() <-chan proto.Emission { return s.events }
func (s *orchSession) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		s.closed = true
		close(s.events)
	}
	return nil
}

type orchRig struct {
	*toolRig
	h *orchAdapter

	pushMu sync.Mutex
	pushes []push.Message
}

func newOrchRig(t *testing.T) *orchRig {
	t.Helper()
	return newOrchRigOn(t, func(h *orchAdapter) adapter.Adapter { return h })
}

// newOrchRigOn is newOrchRig with its threads on wrap(orchAdapter), a
// harness built around the rig's fake one.
func newOrchRigOn(t *testing.T, wrap func(*orchAdapter) adapter.Adapter) *orchRig {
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
	mgr := newManager(st, t.Logf, wrap(h))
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

// parent starts a thread in a new project, in mode edits.
func (r *orchRig) parent() (string, project.Project) {
	r.t.Helper()
	ctx := context.Background()
	id := fmt.Sprintf("p%d", time.Now().UnixNano())
	now := proto.NowMillis()
	p := project.Project{ID: id, Name: "Kiosk", Home: r.t.TempDir(), Folders: []project.Folder{project.NewFolder(id+"a", r.t.TempDir()), project.NewFolder(id+"b", r.t.TempDir())}, CreatedAt: now, UpdatedAt: now}
	if err := r.st.CreateProject(ctx, p); err != nil {
		r.t.Fatal(err)
	}
	return r.threadIn(p), p
}

// threadIn starts a thread across the whole project, in mode edits.
func (r *orchRig) threadIn(p project.Project) string {
	r.t.Helper()
	a, err := r.mgr.CreateProject(context.Background(), thread.CreateProjectOptions{ProjectID: p.ID, Harness: "orch", Instance: "orch", Model: "test-model", Mode: "edits", AgentSettingsExplicit: true, Workspace: "local"})
	if err != nil {
		r.t.Fatal(err)
	}
	return a.ID
}

func (r *orchRig) ok(threadID, tool string, args any) string {
	r.t.Helper()
	got := r.call(threadID, tool, args)
	if got.code != http.StatusOK {
		r.t.Fatalf("%s: %d %s", tool, got.code, got.err)
	}
	return got.text
}

// delegate starts a child that does not wait, and returns its id.
func (r *orchRig) delegate(parent, prompt string) string {
	r.t.Helper()
	text := r.ok(parent, "delegate_task", map[string]any{"prompt": prompt})
	id, _, _ := strings.Cut(strings.TrimPrefix(text, "Started delegated thread "), " ")
	if _, err := r.st.Thread(context.Background(), id); err != nil {
		r.t.Fatalf("delegate_task said %q: no thread %q", text, id)
	}
	return id
}

// running waits for a HOLD turn to be under way: a stop before it starts
// drops the prompt instead of stopping a turn.
func (r *orchRig) running(prompt string) {
	r.t.Helper()
	eventually(r.t, prompt+" runs", func() bool {
		r.h.mu.Lock()
		defer r.h.mu.Unlock()
		return r.h.held[prompt] != nil
	})
}

func (r *orchRig) digest(id string) thread.Digest {
	r.t.Helper()
	a, err := r.mgr.View(context.Background(), id)
	if err != nil {
		r.t.Fatal(err)
	}
	d, err := a.Digest(context.Background())
	if err != nil {
		r.t.Fatal(err)
	}
	return d
}

// wakes are the prompts Omniplex sent the thread to wake it.
func (r *orchRig) wakes(id string) []string {
	var out []string
	for _, p := range r.h.promptsOf(id) {
		if strings.HasPrefix(p, "[Omniplex]") {
			out = append(out, p)
		}
	}
	return out
}

func TestDelegatingWithWaitReturnsTheChildsResult(t *testing.T) {
	r := newOrchRig(t)
	parent, p := r.parent()

	text := r.ok(parent, "delegate_task", map[string]any{"prompt": "build it", "title": "Builder", "wait": true, "effort": "high"})
	if !strings.Contains(text, "done: build it") || !strings.Contains(text, "completed") {
		t.Fatalf("delegate_task = %q, want the child's reply", text)
	}
	id, _, _ := strings.Cut(strings.TrimPrefix(text, "Started delegated thread "), " ")
	child, err := r.st.Thread(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if child.ParentID != parent || child.ProjectID != p.ID || child.Mode != "edits" || child.Effort != "high" || child.Model != "test-model" {
		t.Fatalf("child = %+v, want parent %s's project and inherited settings", child, parent)
	}
	// The wait delivered it: nothing wakes the parent with it again.
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q after its wait had the result", w)
	}
}

func TestChildrenFinishingTogetherWakeTheParentOnce(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	a := r.delegate(parent, "HOLD a")
	b := r.delegate(parent, "HOLD b")

	r.h.release(t, "HOLD a")
	r.h.release(t, "HOLD b")
	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	time.Sleep(3 * wakeWindow)
	w := r.wakes(parent)
	if len(w) != 1 {
		t.Fatalf("parent woken %d times: %q", len(w), w)
	}
	for _, want := range []string{a, b, "finished HOLD a", "finished HOLD b"} {
		if !strings.Contains(w[0], want) {
			t.Fatalf("wake %q lacks %q", w[0], want)
		}
	}
}

// delegateTitled is delegate with a title, so a wake has one to name.
func (r *orchRig) delegateTitled(parent, prompt, title string) string {
	r.t.Helper()
	text := r.ok(parent, "delegate_task", map[string]any{"prompt": prompt, "title": title})
	id, _, _ := strings.Cut(strings.TrimPrefix(text, "Started delegated thread "), " ")
	return id
}

// state is a thread's projection as the actor holds it.
func (r *orchRig) state(id string) *projection.State {
	r.t.Helper()
	a, err := r.mgr.View(context.Background(), id)
	if err != nil {
		r.t.Fatal(err)
	}
	s, err := a.State(context.Background())
	if err != nil {
		r.t.Fatal(err)
	}
	return s
}

// wakeItems are the prompt items Omniplex woke the thread with.
func (r *orchRig) wakeItems(id string) []projection.Item {
	var out []projection.Item
	for _, it := range r.state(id).Items {
		if it.Role == "user" && it.Origin == proto.OriginChildResult {
			out = append(out, it)
		}
	}
	return out
}

// wantThreads checks a wake's threads against the order its text names them.
func wantThreads(t *testing.T, got []proto.PromptThread, text string, want ...proto.PromptThread) {
	t.Helper()
	slices.SortFunc(want, func(a, b proto.PromptThread) int {
		return strings.Index(text, a.ID) - strings.Index(text, b.ID)
	})
	if !slices.Equal(got, want) {
		t.Fatalf("wake threads = %+v, want %+v in the order its text gives", got, want)
	}
}

// A wake names each thread it reports on, so the transcript can list them
// without reading its text.
func TestAWakeNamesEachThreadItReportsOn(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	a := r.delegateTitled(parent, "HOLD a", "Alpha")
	b := r.delegateTitled(parent, "HOLD b", "Beta")

	r.h.release(t, "HOLD a")
	r.h.release(t, "HOLD b")
	eventually(t, "the parent is woken", func() bool { return len(r.wakeItems(parent)) > 0 })
	w := r.wakeItems(parent)
	if len(w) != 1 {
		t.Fatalf("parent woken %d times: %+v", len(w), w)
	}
	wantThreads(t, w[0].Threads, w[0].Text,
		proto.PromptThread{ID: a, Title: "Alpha", Status: "completed"},
		proto.PromptThread{ID: b, Title: "Beta", Status: "completed"})
}

// A wake that waits in a busy parent's queue and takes in later news names
// the threads that news came from too, in its queue entry and in the turn it
// starts.
func TestAWakeThatGrowsWhileQueuedNamesEveryThread(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	ctx := context.Background()
	p, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Prompt(ctx, "HOLD parent", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	r.running("HOLD parent")
	a := r.delegateTitled(parent, "HOLD a", "Alpha")
	b := r.delegateTitled(parent, "HOLD b", "Beta")

	r.h.release(t, "HOLD a")
	eventually(t, "the wake waits in the parent's queue", func() bool {
		q := r.state(parent).Queued
		return len(q) == 1 && len(q[0].Threads) == 1
	})
	r.h.release(t, "HOLD b")
	eventually(t, "the queued wake takes in the second thread", func() bool {
		q := r.state(parent).Queued
		return len(q) == 1 && len(q[0].Threads) == 2
	})
	alpha := proto.PromptThread{ID: a, Title: "Alpha", Status: "completed"}
	beta := proto.PromptThread{ID: b, Title: "Beta", Status: "completed"}
	q := r.state(parent).Queued[0]
	if q.Origin != proto.OriginChildResult {
		t.Fatalf("queued wake origin = %q", q.Origin)
	}
	wantThreads(t, q.Threads, q.Prompt, alpha, beta)

	r.h.release(t, "HOLD parent")
	eventually(t, "the wake starts", func() bool { return len(r.wakeItems(parent)) == 1 })
	w := r.wakeItems(parent)[0]
	wantThreads(t, w.Threads, w.Text, alpha, beta)
}

func TestASendIsOwedBackAsAWake(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.ok(parent, "delegate_task", map[string]any{"prompt": "first", "wait": true})
	id, _, _ := strings.Cut(strings.TrimPrefix(child, "Started delegated thread "), " ")

	r.ok(parent, "thread_send", map[string]any{"id": id, "prompt": "HOLD second"})
	r.h.release(t, "HOLD second")
	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) == 1 })
	if w := r.wakes(parent)[0]; !strings.Contains(w, "finished HOLD second") || strings.Contains(w, "done: first") {
		t.Fatalf("wake = %q, want the second turn's result only", w)
	}
}

func TestToolsReachOnlyTheCallersThreads(t *testing.T) {
	r := newOrchRig(t)
	parent, p := r.parent()
	mine := r.delegate(parent, "mine")
	sibling := r.threadIn(p)
	_, other := r.parent()
	stranger := r.threadIn(other)

	list := r.ok(parent, "thread_list", nil)
	if !strings.Contains(list, mine) || strings.Contains(list, sibling) {
		t.Fatalf("thread_list = %q, want only %s", list, mine)
	}
	for _, tool := range []string{"thread_send", "thread_interrupt", "task_status", "thread_pending"} {
		args := map[string]any{"id": sibling, "prompt": "x", "action": "list"}
		if got := r.call(parent, tool, args); got.code != http.StatusForbidden {
			t.Fatalf("%s on a thread it did not delegate = %d %q, want 403", tool, got.code, got.text)
		}
	}
	if got := r.call(parent, "thread_wait", map[string]any{"ids": []string{mine, sibling}}); got.code != http.StatusForbidden {
		t.Fatalf("thread_wait on a sibling = %d, want 403", got.code)
	}
	// Reading reaches the project, as a link in a prompt does, and no further.
	if got := r.call(parent, "thread_read", map[string]any{"id": sibling}); got.code != http.StatusOK {
		t.Fatalf("thread_read in the project = %d %s", got.code, got.err)
	}
	if got := r.call(parent, "thread_read", map[string]any{"id": stranger}); got.code != http.StatusForbidden {
		t.Fatalf("thread_read in another project = %d, want 403", got.code)
	}
	// A child cannot steer the thread that delegated it.
	if got := r.call(mine, "thread_send", map[string]any{"id": parent, "prompt": "x"}); got.code != http.StatusForbidden {
		t.Fatalf("child steering its parent = %d, want 403", got.code)
	}
}

func TestInterruptingStopsEveryDescendant(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD child")
	grandchild := r.delegate(child, "HOLD grandchild")
	r.running("HOLD child")
	r.running("HOLD grandchild")

	text := r.ok(parent, "thread_interrupt", map[string]any{"id": child})
	if !strings.Contains(text, "1 thread") {
		t.Fatalf("thread_interrupt = %q, want it to count the grandchild", text)
	}
	for _, id := range []string{child, grandchild} {
		eventually(t, id+" stops", func() bool {
			d := r.digest(id)
			return d.Last != nil && d.Last.Done && d.Last.StopReason == proto.StopCancelled
		})
	}
	// An interrupted thread's stop is not news.
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q by a stop it made", w)
	}
}

func TestStoppingAThreadStopsWhatItDelegated(t *testing.T) {
	r := newOrchRig(t)
	r.ws = dialWS(t, r.srv.Handler())
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD child")
	r.running("HOLD child")
	r.ws.ok("cancel", map[string]any{"threadId": parent}, nil)
	eventually(t, "the child stops", func() bool {
		d := r.digest(child)
		return d.Last != nil && d.Last.Done && d.Last.StopReason == proto.StopCancelled
	})
}

func TestAThreadThatDelegatedFinishesOnceItHasAnswered(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD child")
	r.delegate(child, "HOLD grandchild")

	// The child's turn ends with its own delegate still out: not its result.
	r.h.release(t, "HOLD child")
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q before the child had its delegate's result", w)
	}
	r.h.release(t, "HOLD grandchild")
	eventually(t, "the child is woken", func() bool { return len(r.wakes(child)) == 1 })
	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) == 1 })
	if w := r.wakes(parent)[0]; !strings.Contains(w, "done: [Omniplex]") {
		t.Fatalf("wake = %q, want the child's answer to its own wake", w)
	}
}

func TestStoppingAWaitingThreadDoesNotWakeItAgain(t *testing.T) {
	r := newOrchRig(t)
	r.ws = dialWS(t, r.srv.Handler())
	parent, _ := r.parent()
	ctx, leave := context.WithCancel(context.Background())
	defer leave()
	res := r.start(ctx, parent, "delegate_task", map[string]any{"prompt": "HOLD child", "wait": true})
	r.running("HOLD child")

	// Stop, then the harness drops the call it was in, as a stopped turn does.
	r.ws.ok("cancel", map[string]any{"threadId": parent}, nil)
	leave()
	<-res
	time.Sleep(3 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("stopped parent woken with %q", w)
	}
}

func TestAModeWithNoLevelIsJudgedAgainstItself(t *testing.T) {
	// narrow and loose have no level: narrow sits between ask and edits,
	// loose between edits and all.
	modes := []adapter.PermissionModeMeta{
		{ID: "ask", Level: adapter.LevelAsk, Default: true},
		{ID: "narrow"},
		{ID: "edits", Level: adapter.LevelEdits},
		{ID: "loose"},
		{ID: "all", Level: adapter.LevelAll},
	}
	same := harnessCatalog{ID: "a", Modes: modes}
	other := harnessCatalog{ID: "b", Modes: []adapter.PermissionModeMeta{{ID: "ask", Level: adapter.LevelAsk}, {ID: "edits", Level: adapter.LevelEdits}}}
	for _, c := range []struct {
		parent, ask string
		to          harnessCatalog
		want        string // "" is refused
	}{
		{"narrow", "edits", same, ""},
		{"narrow", "loose", same, ""},
		{"narrow", "narrow", same, "narrow"},
		{"narrow", "ask", same, "ask"},
		{"narrow", "", other, "ask"},
		{"ask", "narrow", same, ""},
		{"edits", "narrow", same, "narrow"},
		{"edits", "loose", same, ""},
		{"loose", "edits", same, "edits"},
		{"loose", "all", same, ""},
		{"loose", "", other, "edits"},
	} {
		parent := agentSettings{Harness: "a", Model: "x", Mode: c.parent}
		got, err := resolveChildSettings(parent, modes, c.to, settingsAsk{Mode: c.ask})
		switch {
		case c.want == "" && err == nil:
			t.Errorf("a %s parent delegated %s to %s", c.parent, c.ask, c.to.ID)
		case c.want != "" && (err != nil || got.Mode != c.want):
			t.Errorf("a %s parent asking %q of %s = %q, %v; want %s", c.parent, c.ask, c.to.ID, got.Mode, err, c.want)
		}
	}
}

func TestThreadLinkEscapesItsTitle(t *testing.T) {
	if got, want := threadLink("t1", `Plan [v2] \ x`), `[@Plan \[v2\] \\ x](omniplex-thread://t1)`; got != want {
		t.Fatalf("threadLink = %s, want %s", got, want)
	}
}

func TestAWaitEndsWhenAChildNeedsTheUser(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()

	text := r.ok(parent, "delegate_task", map[string]any{"prompt": "PERM deploy", "wait": true})
	if !strings.Contains(text, "needs approval") || !strings.Contains(text, "rm -rf build") {
		t.Fatalf("delegate_task = %q, want it to stop at the approval", text)
	}
	id, _, _ := strings.Cut(strings.TrimPrefix(text, "Started delegated thread "), " ")
	d := r.digest(id)
	if len(d.Approvals) != 1 {
		t.Fatalf("approvals = %+v", d.Approvals)
	}
	got := r.call(parent, "thread_pending", map[string]any{"id": id, "action": "respond", "request_id": d.Approvals[0].RequestID, "answers": map[string]any{"q0": "allow"}})
	if got.code != http.StatusForbidden {
		t.Fatalf("answering a permission = %d %q, want 403", got.code, got.text)
	}
	if len(r.digest(id).Approvals) != 1 {
		t.Fatal("the permission was resolved by the parent")
	}
	eventually(t, "the user is pushed, to the child", func() bool {
		r.pushMu.Lock()
		defer r.pushMu.Unlock()
		return len(r.pushes) == 1 && r.pushes[0].ThreadID == id && strings.Contains(r.pushes[0].Title, "needs approval")
	})
}

func TestAWaitEndsWhenAThreadFurtherDownNeedsApproval(t *testing.T) {
	r := newOrchRig(t)
	top, _ := r.parent()
	mid := r.delegate(top, "HOLD mid")
	r.running("HOLD mid")

	ctx, leave := context.WithCancel(context.Background())
	defer leave()
	res := r.start(ctx, top, "thread_wait", map[string]any{"ids": []string{mid}, "timeout_seconds": 600})
	// The wait is under way before the approval exists, so it is the
	// approval that ends it.
	select {
	case got := <-res:
		t.Fatalf("thread_wait returned before anything needed the user: %q", got.text)
	case <-time.After(3 * wakeWindow):
	}
	bottom := r.delegate(mid, "PERM deploy")

	select {
	case got := <-res:
		if got.code != http.StatusOK {
			t.Fatalf("thread_wait = %d %s", got.code, got.err)
		}
		for _, want := range []string{mid, "needs approval", bottom, "rm -rf build"} {
			if !strings.Contains(got.text, want) {
				t.Fatalf("thread_wait = %q, want %q in it", got.text, want)
			}
		}
	case <-time.After(10 * time.Second):
		t.Fatal("thread_wait ran on while a thread two levels down waited on the user")
	}
	if d := r.digest(bottom); len(d.Approvals) != 1 {
		t.Fatalf("approvals = %+v, want the request still the user's", d.Approvals)
	}
}

func TestAParentAnswersAChildsQuestion(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()

	text := r.ok(parent, "delegate_task", map[string]any{"prompt": "ASK colour", "wait": true})
	if !strings.Contains(text, "needs answer") {
		t.Fatalf("delegate_task = %q, want it to stop at the question", text)
	}
	id, _, _ := strings.Cut(strings.TrimPrefix(text, "Started delegated thread "), " ")
	qs := r.digest(id).Questions
	if len(qs) != 1 {
		t.Fatalf("questions = %+v", qs)
	}
	reqID := qs[0].RequestID
	if list := r.ok(parent, "thread_pending", map[string]any{"id": id, "action": "list"}); !strings.Contains(list, reqID) {
		t.Fatalf("list = %q, want %s", list, reqID)
	}
	read := r.ok(parent, "thread_pending", map[string]any{"id": id, "action": "read", "request_id": reqID})
	if !strings.Contains(read, "red") || !strings.Contains(read, "blue") {
		t.Fatalf("read = %q, want its options", read)
	}
	if got := r.call(parent, "thread_pending", map[string]any{"id": id, "action": "respond", "request_id": reqID, "answers": map[string]any{"q0": "green"}}); got.code != http.StatusBadRequest {
		t.Fatalf("an answer not among the options = %d, want 400", got.code)
	}
	r.ok(parent, "thread_pending", map[string]any{"id": id, "action": "respond", "request_id": reqID, "answers": map[string]any{"colour": "Blue"}})

	done := r.ok(parent, "thread_wait", map[string]any{"ids": []string{id}, "timeout_seconds": 10})
	if !strings.Contains(done, `answered {"q0":"blue"}`) {
		t.Fatalf("thread_wait = %q, want the child's reply to the answer", done)
	}
}

func TestAQuestionFromAChildNobodyWaitsOnWakesTheParent(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	id := r.delegate(parent, "ASK colour")
	eventually(t, "the parent hears the question", func() bool { return len(r.wakes(parent)) == 1 })
	if w := r.wakes(parent)[0]; !strings.Contains(w, "Which colour?") || !strings.Contains(w, id) {
		t.Fatalf("wake = %q, want the question", w)
	}
}

func TestChildSettings(t *testing.T) {
	modes := []adapter.PermissionModeMeta{
		{ID: "ask", Level: adapter.LevelAsk, Default: true},
		{ID: "edits", Level: adapter.LevelEdits},
		{ID: "all", Level: adapter.LevelAll},
	}
	other := harnessCatalog{ID: "b",
		Models: []adapter.ModelMeta{{ID: "m1", Default: true}, {ID: "m2", Efforts: []string{"low", "high"}}},
		Modes:  []adapter.PermissionModeMeta{{ID: "plan", Level: adapter.LevelAsk}, {ID: "auto", Level: adapter.LevelEdits}, {ID: "yolo", Level: adapter.LevelAll}},
	}
	same := harnessCatalog{ID: "a", Models: []adapter.ModelMeta{{ID: "x", Efforts: []string{"high"}}}, Modes: modes}
	parent := agentSettings{Harness: "a", Instance: "acct", Model: "x", Effort: "high", Mode: "edits"}

	for _, c := range []struct {
		name    string
		parent  agentSettings
		child   harnessCatalog
		ask     settingsAsk
		want    agentSettings
		wantErr string
	}{
		{name: "same harness inherits all", parent: parent, child: same, want: agentSettings{Harness: "a", Instance: "acct", Model: "x", Effort: "high", Mode: "edits"}},
		{name: "another harness gets its default model and the closest mode", parent: parent, child: other, want: agentSettings{Harness: "b", Model: "m1", Mode: "auto"}},
		{name: "the project's model wins over the harness default", parent: parent, child: func() harnessCatalog { c := other; c.ProjectModel = "m2"; return c }(), want: agentSettings{Harness: "b", Model: "m2", Effort: "high", Mode: "auto"}},
		{name: "an asked narrower mode", parent: parent, child: other, ask: settingsAsk{Mode: "plan"}, want: agentSettings{Harness: "b", Model: "m1", Mode: "plan"}},
		{name: "an asked broader mode is refused", parent: parent, child: other, ask: settingsAsk{Mode: "yolo"}, wantErr: "do more than this thread"},
		{name: "an unknown model is refused", parent: parent, child: other, ask: settingsAsk{Model: "nope"}, wantErr: "no model"},
		{name: "an effort the model does not take is refused", parent: parent, child: other, ask: settingsAsk{Model: "m2", Effort: "max"}, wantErr: "takes effort"},
		{name: "a parent on its harness default steps down from it", parent: agentSettings{Harness: "a", Model: "x"}, child: other, want: agentSettings{Harness: "b", Model: "m1", Mode: "plan"}},
		{name: "no mode narrow enough", parent: agentSettings{Harness: "a", Model: "x", Mode: "ask"}, child: harnessCatalog{ID: "b", Modes: []adapter.PermissionModeMeta{{ID: "yolo", Level: adapter.LevelAll}}}, wantErr: "offers no mode"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := resolveChildSettings(c.parent, modes, c.child, c.ask)
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("err = %v, want %q", err, c.wantErr)
				}
				return
			}
			if err != nil || got != c.want {
				t.Fatalf("got %+v, %v; want %+v", got, err, c.want)
			}
		})
	}
}

func TestMapAnswers(t *testing.T) {
	fields := questionFields(json.RawMessage(`{"properties":{
		"q0":{"type":"string","title":"Colour","enum":["red","blue"]},
		"q1":{"type":"array","title":"Toppings","items":{"enum":["ham","egg"]}},
		"q2":{"type":"boolean","title":"Hot"},
		"q3":{"type":"integer","title":"Count"}},
		"required":["q0"]}`))
	raw := func(s string) map[string]json.RawMessage {
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(s), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	got, err := mapAnswers(fields, raw(`{"colour":"RED","q1":"egg","hot":"true","q3":"2"}`))
	if err != nil || string(got) != `{"q0":"red","q1":["egg"],"q2":true,"q3":2}` {
		t.Fatalf("got %s, %v", got, err)
	}
	for in, want := range map[string]string{
		`{"q1":["ham"]}`:        "q0 is required",
		`{"q0":"green"}`:        "one of red, blue",
		`{"q0":"red","q3":1.5}`: "whole number",
		`{"q0":"red","q9":1}`:   "no field",
	} {
		if _, err := mapAnswers(fields, raw(in)); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: err = %v, want %q", in, err, want)
		}
	}
}

// delegateRepo is a project with one git folder whose base branch is main,
// checked out on a branch work that is a commit ahead of it. A parent in that
// folder therefore sits on a different commit from the folder's base, and an
// existing branch issue/8-old sits on a third.
type delegateRepo struct {
	*orchRig
	parent          string
	root            string
	main, work, old string // commits
}

func newDelegateRepo(t *testing.T) delegateRepo {
	t.Helper()
	return newDelegateRepoOn(t, newOrchRig(t))
}

// newDelegateRepoOn is a delegateRepo on the server r runs, which a
// restartRig's restarts carry on to the next.
func newDelegateRepoOn(t *testing.T, r *orchRig) delegateRepo {
	t.Helper()
	root := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		return gitIn(t, root, args...)
	}
	git("init", "-b", "main")
	git("commit", "--allow-empty", "-m", "main")
	d := delegateRepo{orchRig: r, root: root, main: git("rev-parse", "HEAD")}
	git("checkout", "-b", "issue/8-old")
	git("commit", "--allow-empty", "-m", "old")
	d.old = git("rev-parse", "HEAD")
	git("checkout", "-b", "work", "main")
	git("commit", "--allow-empty", "-m", "work")
	d.work = git("rev-parse", "HEAD")

	ctx := context.Background()
	id := fmt.Sprintf("p%d", time.Now().UnixNano())
	now := proto.NowMillis()
	f := project.NewFolder(id+"a", root)
	f.BaseBranch = "main"
	p := project.Project{ID: id, Name: "Kiosk", Home: t.TempDir(), Folders: []project.Folder{f}, CreatedAt: now, UpdatedAt: now}
	if err := r.st.CreateProject(ctx, p); err != nil {
		t.Fatal(err)
	}
	a, err := r.mgr.CreateProject(ctx, thread.CreateProjectOptions{ProjectID: p.ID, FolderID: f.ID, Harness: "orch", Instance: "orch", Model: "test-model", Mode: "edits", AgentSettingsExplicit: true, Workspace: "local"})
	if err != nil {
		t.Fatal(err)
	}
	d.parent = a.ID
	return d
}

// worktree delegates with args and waits for the child's worktree, returning
// the child's meta and the commit its worktree checked out.
func (d delegateRepo) worktree(args map[string]any) (store.ThreadMeta, string) {
	d.t.Helper()
	args["prompt"], args["workspace"] = "go", "worktree"
	meta := d.provisioned(d.started(d.ok(d.parent, "delegate_task", args)))
	head, err := thread.HeadCommit(context.Background(), meta.Cwd)
	if err != nil {
		d.t.Fatal(err)
	}
	return meta, head
}

// started is the thread id a delegate_task reply names.
func (d delegateRepo) started(reply string) string {
	id, _, _ := strings.Cut(strings.TrimPrefix(reply, "Started delegated thread "), " ")
	return id
}

// provisioned waits for a delegated thread's worktree to be made.
func (d delegateRepo) provisioned(id string) store.ThreadMeta {
	d.t.Helper()
	var meta store.ThreadMeta
	eventually(d.t, "the worktree of "+id, func() bool {
		var err error
		if meta, err = d.st.Thread(context.Background(), id); err != nil {
			d.t.Fatal(err)
		}
		if meta.Phase == "provision_failed" {
			d.t.Fatalf("provisioning %s failed", id)
		}
		return meta.Phase != "creating" && meta.Phase != "provisioning" && meta.Cwd != d.root
	})
	return meta
}

// hook writes a script into the repository and makes it the folder's
// provision or deprovision hook.
func (d delegateRepo) hook(kind, name, script string) {
	d.t.Helper()
	if err := os.WriteFile(filepath.Join(d.root, name), []byte(script), 0o755); err != nil {
		d.t.Fatal(err)
	}
	ctx := context.Background()
	pm, err := d.st.Thread(ctx, d.parent)
	if err != nil {
		d.t.Fatal(err)
	}
	p, err := d.st.Project(ctx, pm.ProjectID)
	if err != nil {
		d.t.Fatal(err)
	}
	if kind == "provision" {
		p.Folders[0].Provision = name
	} else {
		p.Folders[0].Deprovision = name
	}
	if err := d.st.UpdateFolder(ctx, p.ID, p.Folders[0]); err != nil {
		d.t.Fatal(err)
	}
}

func TestDelegateOnANamedBranchFromABase(t *testing.T) {
	d := newDelegateRepo(t)
	meta, head := d.worktree(map[string]any{"branch": " issue/7-x ", "base": "main"})
	if meta.WorkspaceMode != "managed" || meta.Branch != "issue/7-x" || meta.BaseRef != "main" {
		t.Fatalf("child is %s on %q from %q, want managed on issue/7-x from main", meta.WorkspaceMode, meta.Branch, meta.BaseRef)
	}
	if head != d.main {
		t.Fatalf("worktree is at %s, want main %s", head, d.main)
	}
}

func TestDelegateOnANamedBranchStartsFromTheFoldersBaseNotTheParent(t *testing.T) {
	d := newDelegateRepo(t)
	meta, head := d.worktree(map[string]any{"branch": "issue/7-x"})
	if meta.Branch != "issue/7-x" || meta.BaseRef != "" {
		t.Fatalf("child is on %q from %q, want issue/7-x from the folder default", meta.Branch, meta.BaseRef)
	}
	if head != d.main {
		t.Fatalf("worktree is at %s, want the folder's base main %s, not the parent's %s", head, d.main, d.work)
	}
}

func TestDelegateOnAnExistingBranchChecksItOut(t *testing.T) {
	d := newDelegateRepo(t)
	meta, head := d.worktree(map[string]any{"branch": "issue/8-old", "base": "main"})
	if meta.Branch != "issue/8-old" || head != d.old {
		t.Fatalf("child is on %q at %s, want issue/8-old at %s", meta.Branch, head, d.old)
	}
}

func TestDelegateFromABaseAlone(t *testing.T) {
	d := newDelegateRepo(t)
	meta, head := d.worktree(map[string]any{"base": "main"})
	if meta.BaseRef != "main" || meta.Branch == "main" || meta.Branch == "work" {
		t.Fatalf("child is on %q from %q, want a new branch from main", meta.Branch, meta.BaseRef)
	}
	if head != d.main {
		t.Fatalf("worktree is at %s, want main %s", head, d.main)
	}
}

func TestDelegateWithNoBranchOrBaseStartsFromTheParent(t *testing.T) {
	d := newDelegateRepo(t)
	_, head := d.worktree(map[string]any{})
	if head != d.work {
		t.Fatalf("worktree is at %s, want the parent's %s", head, d.work)
	}
}

func TestDelegateRefusesBadBranchArgs(t *testing.T) {
	d := newDelegateRepo(t)
	for name, args := range map[string]map[string]any{
		"branch when shared":  {"branch": "issue/7-x"},
		"base when shared":    {"base": "main", "workspace": "shared"},
		"invalid branch":      {"branch": "has space", "workspace": "worktree"},
		"branch like a flag":  {"branch": "-D", "workspace": "worktree"},
		"previous-branch ref": {"branch": "@{-1}", "workspace": "worktree"},
		"base like a flag":    {"base": "--orphan", "workspace": "worktree"},
	} {
		args["prompt"] = "go"
		if got := d.call(d.parent, "delegate_task", args); got.code != http.StatusBadRequest {
			t.Errorf("%s: %d %q, want 400", name, got.code, got.text)
		}
	}
	all, err := d.st.ListThreads(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range all {
		if m.ParentID == d.parent {
			t.Fatalf("a refused delegation still made thread %s", m.ID)
		}
	}
}

// gitIn runs git in dir and returns its trimmed output.
func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func (d delegateRepo) phase(id string) string {
	d.t.Helper()
	m, err := d.st.Thread(context.Background(), id)
	if err != nil {
		d.t.Fatal(err)
	}
	return m.Phase
}

// listsWorktree reports whether git still lists a worktree at path.
func (d delegateRepo) listsWorktree(path string) bool {
	d.t.Helper()
	want, err := filepath.EvalSymlinks(path)
	if err != nil {
		want = path
	}
	for _, line := range strings.Split(gitIn(d.t, d.root, "worktree", "list", "--porcelain"), "\n") {
		if p, ok := strings.CutPrefix(line, "worktree "); ok {
			if got, err := filepath.EvalSymlinks(p); err == nil && got == want || p == path {
				return true
			}
		}
	}
	return false
}

func (d delegateRepo) gone(meta store.ThreadMeta) {
	d.t.Helper()
	if _, err := os.Stat(meta.Cwd); !os.IsNotExist(err) {
		d.t.Fatalf("worktree %s is still there: %v", meta.Cwd, err)
	}
	if d.listsWorktree(meta.Cwd) {
		d.t.Fatalf("git still lists the worktree %s", meta.Cwd)
	}
	if p := d.phase(meta.ID); p != "closed" {
		d.t.Fatalf("%s is %s, want closed", meta.ID, p)
	}
}

func TestThreadCloseRemovesAWorktreeAndKeepsItsBranch(t *testing.T) {
	d := newDelegateRepo(t)
	first, _ := d.worktree(map[string]any{"branch": "issue/9-x", "base": "main"})
	gitIn(t, first.Cwd, "commit", "--allow-empty", "-m", "child's work")
	work := gitIn(t, first.Cwd, "rev-parse", "HEAD")

	d.ok(d.parent, "thread_close", map[string]any{"id": first.ID})
	d.gone(first)
	if got := gitIn(t, d.root, "rev-parse", "refs/heads/issue/9-x"); got != work {
		t.Fatalf("issue/9-x is at %s, want the child's commit %s", got, work)
	}
	if text := d.ok(d.parent, "thread_close", map[string]any{"id": first.ID}); !strings.Contains(text, "already closed") {
		t.Fatalf("closing it again = %q, want it reported as already closed", text)
	}

	// The branch is picked up again, and the first child, closed and
	// released, does not keep the second's worktree from going.
	second, head := d.worktree(map[string]any{"branch": "issue/9-x", "base": "main"})
	if second.Cwd != first.Cwd {
		t.Fatalf("second worktree is at %s, want the first's path %s", second.Cwd, first.Cwd)
	}
	if head != work {
		t.Fatalf("second worktree is at %s, want the existing branch's %s", head, work)
	}
	d.ok(d.parent, "thread_close", map[string]any{"id": second.ID})
	d.gone(second)
	if got := gitIn(t, d.root, "rev-parse", "refs/heads/issue/9-x"); got != work {
		t.Fatalf("issue/9-x is at %s after the second close, want %s", got, work)
	}
}

func TestThreadCloseLeavesASharedFolderAlone(t *testing.T) {
	d := newDelegateRepo(t)
	if err := os.WriteFile(filepath.Join(d.root, "notes.txt"), []byte("mine"), 0o644); err != nil {
		t.Fatal(err)
	}
	child := d.delegate(d.parent, "HOLD shared")
	d.running("HOLD shared")

	d.ok(d.parent, "thread_close", map[string]any{"id": child})
	if att := d.digest(child).Attention; att != projection.AttentionClosed {
		t.Fatalf("child's attention is %s, want closed", att)
	}
	if p := d.phase(child); p != "closed" {
		t.Fatalf("child is %s, want closed", p)
	}
	if b, err := os.ReadFile(filepath.Join(d.root, "notes.txt")); err != nil || string(b) != "mine" {
		t.Fatalf("the shared folder was touched: %q %v", b, err)
	}
	if got := gitIn(t, d.root, "rev-parse", "HEAD"); got != d.work {
		t.Fatalf("the shared checkout moved to %s", got)
	}
	time.Sleep(3 * wakeWindow)
	if w := d.wakes(d.parent); len(w) != 0 {
		t.Fatalf("parent woken with %q by a close it made", w)
	}
}

func TestThreadCloseIsForAncestorsOnly(t *testing.T) {
	d := newDelegateRepo(t)
	child, _ := d.worktree(map[string]any{"branch": "issue/9-x"})
	sibling := d.delegate(d.parent, "sibling")

	for _, caller := range []string{sibling, child.ID} {
		target := child.ID
		if caller == child.ID {
			target = d.parent
		}
		if got := d.call(caller, "thread_close", map[string]any{"id": target}); got.code != http.StatusForbidden {
			t.Fatalf("thread_close from %s on %s = %d %q, want 403", caller, target, got.code, got.err)
		}
	}
	if _, err := os.Stat(child.Cwd); err != nil {
		t.Fatalf("the worktree went: %v", err)
	}
	for _, id := range []string{child.ID, d.parent} {
		if p := d.phase(id); p == "closed" || p == "cleaning" {
			t.Fatalf("%s is %s after a refused close", id, p)
		}
	}
}

func TestThreadCloseReportsAFailedDeprovision(t *testing.T) {
	d := newDelegateRepo(t)
	d.hook("deprovision", "deprovision.sh", "#!/bin/sh\necho no >&2\nexit 1\n")
	child, _ := d.worktree(map[string]any{"branch": "issue/9-x"})

	got := d.call(d.parent, "thread_close", map[string]any{"id": child.ID})
	if got.code == http.StatusOK || !strings.HasPrefix(got.err, "cleanup_failed: ") || !strings.Contains(got.err, child.ID) {
		t.Fatalf("thread_close = %d %q, want a cleanup_failed error naming %s", got.code, got.err, child.ID)
	}
	if _, err := os.Stat(child.Cwd); err != nil {
		t.Fatalf("the worktree went: %v", err)
	}
	if !d.listsWorktree(child.Cwd) {
		t.Fatal("git no longer lists the worktree")
	}
	if p := d.phase(child.ID); p != "cleanup_failed" {
		t.Fatalf("child is %s, want cleanup_failed", p)
	}
}

// A grandchild sharing the child's worktree borrows it: it is closed first,
// and then does not keep the worktree from going.
func TestThreadCloseClosesAGrandchildInTheWorktreeFirst(t *testing.T) {
	d := newDelegateRepo(t)
	child, _ := d.worktree(map[string]any{"branch": "issue/9-x"})
	grandchild := d.delegate(child.ID, "HOLD grandchild")
	d.running("HOLD grandchild")
	gm, err := d.st.Thread(context.Background(), grandchild)
	if err != nil {
		t.Fatal(err)
	}
	if gm.WorkspaceMode != "borrowed" || gm.Cwd != child.Cwd {
		t.Fatalf("grandchild is %s in %s, want borrowed in %s", gm.WorkspaceMode, gm.Cwd, child.Cwd)
	}

	text := d.ok(d.parent, "thread_close", map[string]any{"id": child.ID})
	if !strings.Contains(text, "1 thread") {
		t.Fatalf("thread_close = %q, want it to count the grandchild", text)
	}
	d.gone(child)
	if p := d.phase(grandchild); p != "closed" {
		t.Fatalf("grandchild is %s, want closed", p)
	}
}

// A descendant whose teardown fails stops the close there: the child's
// worktree is not removed from under what is still in it.
func TestThreadCloseStopsAtAFailedDescendant(t *testing.T) {
	d := newDelegateRepo(t)
	d.hook("deprovision", "deprovision.sh", "#!/bin/sh\nexit 1\n")
	child, _ := d.worktree(map[string]any{"branch": "issue/9-x"})
	grandchild := d.started(d.ok(child.ID, "delegate_task", map[string]any{"prompt": "go", "workspace": "worktree", "branch": "issue/10-y"}))
	gm := d.provisioned(grandchild)

	got := d.call(d.parent, "thread_close", map[string]any{"id": child.ID})
	if !strings.HasPrefix(got.err, "cleanup_failed: ") || !strings.Contains(got.err, grandchild) {
		t.Fatalf("thread_close = %d %q, want cleanup_failed naming %s", got.code, got.err, grandchild)
	}
	if p := d.phase(child.ID); p == "closed" || p == "cleaning" || p == "cleanup_failed" {
		t.Fatalf("child is %s: its cleanup ran after a descendant's failed", p)
	}
	for _, cwd := range []string{child.Cwd, gm.Cwd} {
		if _, err := os.Stat(cwd); err != nil {
			t.Fatalf("worktree %s went: %v", cwd, err)
		}
	}
}

// A close that arrives while the worktree is still being made waits for it,
// and then removes it, rather than finding nothing and leaving the provision
// to make a worktree nobody owns.
func TestThreadCloseWaitsForAWorktreeStillBeingMade(t *testing.T) {
	d := newDelegateRepo(t)
	flag := filepath.Join(t.TempDir(), "go")
	d.hook("provision", "worktree-setup", fmt.Sprintf("#!/bin/sh\nwhile [ ! -e %q ]; do sleep 0.05; done\n", flag))
	id := d.started(d.ok(d.parent, "delegate_task", map[string]any{"prompt": "go", "workspace": "worktree", "branch": "issue/9-x"}))
	eventually(t, "the provision hook to start", func() bool { return d.phase(id) == "provisioning" })

	closed := make(chan toolReply, 1)
	go func() { closed <- d.call(d.parent, "thread_close", map[string]any{"id": id}) }()
	select {
	case got := <-closed:
		t.Fatalf("thread_close returned while the worktree was being made: %d %q %q", got.code, got.text, got.err)
	case <-time.After(400 * time.Millisecond):
	}
	if err := os.WriteFile(flag, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	got := <-closed
	if got.code != http.StatusOK || !strings.Contains(got.text, "removed its worktree") {
		t.Fatalf("thread_close = %d %q %q, want the worktree removed", got.code, got.text, got.err)
	}
	meta, err := d.st.Thread(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	d.gone(meta)
}

// A teardown that failed is cleanup_failed; a wait the caller gave up on, or
// a cleanup already under way, is not, because that teardown is still going.
func TestCloseErrorIsCleanupFailedOnlyForATeardownThatFailed(t *testing.T) {
	meta := store.ThreadMeta{ID: "t1", Title: "child", Cwd: "/w"}
	var te *toolError
	for _, cause := range []error{fmt.Errorf("%w: deprovision: exit status 1", thread.ErrCleanupFailed), errors.New("restore: disk full")} {
		if err := closeError(meta, cause, ""); !errors.As(err, &te) || !strings.HasPrefix(te.msg, "cleanup_failed: t1") {
			t.Fatalf("closeError(%v) = %v, want cleanup_failed", cause, err)
		}
	}
	for _, cause := range []error{context.DeadlineExceeded, context.Canceled, thread.ErrCleanupRunning} {
		err := closeError(meta, cause, "")
		if errors.As(err, &te) || !errors.Is(err, cause) {
			t.Fatalf("closeError(%v) = %v, want the cause and not cleanup_failed", cause, err)
		}
	}
}

// Closing the orchestrator waits for a flush already under way: none of its
// work outlives the server it belongs to.
func TestOrchestratorCloseWaitsForAFlushUnderWay(t *testing.T) {
	o := newOrchestrator(&Server{logf: t.Logf})
	o.sendMu.Lock() // the flush stalls as one mid-delivery would
	started := make(chan struct{})
	o.spawn(func() {
		close(started)
		o.flush("parent")
	})
	<-started

	closed := make(chan struct{})
	go func() {
		o.close()
		close(closed)
	}()
	select {
	case <-closed:
		t.Fatal("close returned while a flush was still running")
	case <-time.After(50 * time.Millisecond):
	}
	o.sendMu.Unlock()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("close did not return once the flush ended")
	}
}

// Closing the orchestrator ends a wake still inside its window rather than
// waiting it out, and turns away work that arrives after.
func TestOrchestratorCloseEndsAWindowAndTakesNoMoreWork(t *testing.T) {
	o := newOrchestrator(&Server{logf: t.Logf})
	o.window = time.Hour
	o.later("parent")

	closed := make(chan struct{})
	go func() {
		o.close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("close waited out the wake's window")
	}

	ran := false
	o.spawn(func() { ran = true })
	o.bg.Wait()
	if ran {
		t.Fatal("work started after close")
	}
}

func TestAWakeListsEachThreadOnceAsItStandsNow(t *testing.T) {
	got := wakeThreads([]wakeEntry{
		{id: "a", title: "A", status: "needs answer"},
		{id: "b", title: "B", status: "completed"},
		{id: "c", title: "C", status: "failed", gone: true},
		{id: "a", title: "A", status: "completed"},
	})
	want := []proto.PromptThread{
		{ID: "a", Title: "A", Status: "completed"},
		{ID: "b", Title: "B", Status: "completed"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("wakeThreads = %+v, want %+v", got, want)
	}
}

// holdFor sets projection.ShellHold for the test. Call it before the rig, so
// nothing on the server reads it while it changes.
func holdFor(t *testing.T, d time.Duration) {
	t.Helper()
	prev := projection.ShellHold
	projection.ShellHold = d
	t.Cleanup(func() { projection.ShellHold = prev })
}

// turnEnded waits for a thread's latest turn to end.
func (r *orchRig) turnEnded(id string) {
	r.t.Helper()
	eventually(r.t, id+"'s turn ends", func() bool {
		d := r.digest(id)
		return d.Last != nil && d.Last.Done
	})
}

// A child whose turn ends with a background shell still running is not done:
// the parent hears nothing and sees it working until the harness comes back
// to it, then hears both turns in one wake.
func TestABackgroundShellHoldsAChildsResult(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegateTitled(parent, "SHELL build", "Builder")
	r.turnEnded(child)

	time.Sleep(5 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q while the child's shell ran", w)
	}
	status := r.ok(parent, "task_status", map[string]any{"id": child})
	list := r.ok(parent, "thread_list", nil)
	for _, got := range []string{status, list} {
		if !strings.Contains(got, child) || !strings.Contains(got, ": working,") {
			t.Fatalf("%q, want %s working", got, child)
		}
	}

	r.h.endShell(t, "build")
	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	time.Sleep(3 * wakeWindow)
	w := r.wakes(parent)
	if len(w) != 1 {
		t.Fatalf("parent woken %d times: %q", len(w), w)
	}
	for _, want := range []string{"started build in the background", "build finished"} {
		if !strings.Contains(w[0], want) {
			t.Fatalf("wake %q lacks %q", w[0], want)
		}
	}
}

// A shell that never finishes holds the result only for ShellHold after the
// turn ended; the wake then names the shell still running.
func TestAShellOutlastingTheBoundNoLongerHoldsTheResult(t *testing.T) {
	holdFor(t, 300*time.Millisecond)
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegateTitled(parent, "SHELL dev server", "Server")
	r.turnEnded(child)

	time.Sleep(2 * wakeWindow)
	if w := r.wakes(parent); len(w) != 0 {
		t.Fatalf("parent woken with %q before the bound passed", w)
	}
	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	w := r.wakes(parent)
	for _, want := range []string{"started dev server in the background", `"dev server"`} {
		if !strings.Contains(w[0], want) {
			t.Fatalf("wake %q lacks %q", w[0], want)
		}
	}
	r.h.mu.Lock()
	running := r.h.shells["dev server"] != nil
	r.h.mu.Unlock()
	if !running {
		t.Fatal("the shell finished before the wake")
	}
}

// A subagent left running is bounded like a shell: past ShellHold the
// parent hears the result, with the subagent named as still running.
func TestASubagentOutlastingTheBoundNoLongerHoldsTheResult(t *testing.T) {
	holdFor(t, 300*time.Millisecond)
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegateTitled(parent, "SUBAGENT reviewer", "Review")
	r.turnEnded(child)

	eventually(t, "the parent is woken", func() bool { return len(r.wakes(parent)) > 0 })
	if w := r.wakes(parent)[0]; !strings.Contains(w, `"reviewer"`) {
		t.Fatalf("wake %q does not name the subagent", w)
	}
}

// A delegation that waits gets the turn that left a shell running along
// with the one after it, not the last turn alone.
func TestAWaitedDelegationCarriesTheTurnThatStartedAShell(t *testing.T) {
	r := newOrchRig(t)
	parent, _ := r.parent()
	res := r.start(context.Background(), parent, "delegate_task", map[string]any{"prompt": "SHELL build", "wait": true})
	eventually(t, "the shell starts", func() bool {
		r.h.mu.Lock()
		defer r.h.mu.Unlock()
		return r.h.shells["build"] != nil
	})
	time.Sleep(5 * wakeWindow)
	select {
	case got := <-res:
		t.Fatalf("wait returned %q while the shell ran", got.text)
	default:
	}

	r.h.endShell(t, "build")
	got := <-res
	for _, want := range []string{"started build in the background", "build finished"} {
		if !strings.Contains(got.text, want) {
			t.Fatalf("wait returned %q, lacking %q", got.text, want)
		}
	}
}

// A wait that takes a result once the bound runs out says what was left
// running, as the wake would have.
func TestAWaitPastTheBoundNamesWhatIsStillRunning(t *testing.T) {
	holdFor(t, 300*time.Millisecond)
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegateTitled(parent, "SHELL dev server", "Server")
	got := r.ok(parent, "thread_wait", map[string]any{"ids": []string{child}})
	for _, want := range []string{"completed", "started dev server in the background", `"dev server"`} {
		if !strings.Contains(got, want) {
			t.Fatalf("wait returned %q, lacking %q", got, want)
		}
	}
}

// A shell left running by an earlier request holds only that request's
// result: a later request to the same thread is reported when its turn ends.
func TestAShellFromAnEarlierRequestDoesNotHoldALaterOne(t *testing.T) {
	// The bound stays long enough to tell a held result from a prompt one.
	// It is not lengthened mid-test: server goroutines read it unlocked.
	hold := 2 * time.Second
	holdFor(t, hold)
	r := newOrchRig(t)
	parent, _ := r.parent()
	child := r.delegateTitled(parent, "SHELL watcher", "Watch")
	eventually(t, "the first result reaches the parent", func() bool { return len(r.wakes(parent)) == 1 })

	sent := time.Now()
	r.ok(parent, "thread_send", map[string]any{"id": child, "prompt": "follow up"})
	eventually(t, "the follow-up reaches the parent", func() bool { return len(r.wakes(parent)) == 2 })
	if took := time.Since(sent); took >= hold {
		t.Fatalf("follow-up reported after %s: the earlier request's shell held it", took)
	}
	if w := r.wakes(parent)[1]; !strings.Contains(w, "done: follow up") || strings.Contains(w, `"watcher"`) {
		t.Fatalf("wake = %q, want the follow-up's reply with no shell in it", w)
	}
	// Delivered, it owes nothing: the status tools judge it by its latest
	// request too, and the earlier shell does not make it look busy.
	if got := r.ok(parent, "task_status", map[string]any{"id": child}); !strings.Contains(got, ": done,") {
		t.Fatalf("task_status = %q, want it done", got)
	}
}
