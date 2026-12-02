package thread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/project"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// fakeAdapter emits scripted events, so the seam can be tested without a real
// harness process.
type fakeAdapter struct {
	// steer makes every thread a Steerer; steerRefuse is what Steer returns.
	steer       bool
	steerRefuse error
	// tier makes every thread a ServiceTierSwitcher.
	tier bool
	// rewind makes every thread a Rewinder. rewindErr is what Rewind
	// returns, rewindGate holds it until closed, and onRewind runs inside
	// it once the gate opens, for a harness doing something as it rewinds.
	rewind     bool
	rewindErr  error
	rewindGate <-chan struct{}
	onRewind   func()
	mu         sync.Mutex
	last       *fakeThread
	live       []adapter.ModelMeta
	liveErr    error
	listCalls  int
	// listGate, when set, holds the listing open so a test can prove the
	// caller did not wait for it.
	listGate      chan struct{}
	createGate    <-chan struct{}
	createStarted chan<- struct{}
	// createDeaf makes createGate ignore the start's context too, as a CLI
	// stuck on an auth prompt does.
	createDeaf bool
	// cancelGate, modeGate and steerGate hold every thread's Cancel, SetMode
	// and Steer until closed (or the call's deadline), for a harness that is
	// slow to answer or never does.
	cancelGate <-chan struct{}
	modeGate   <-chan struct{}
	steerGate  <-chan struct{}
	// modeAsked hears each mode a thread is asked for, before modeGate.
	modeAsked chan<- string
	// modeHeld holds the answer to SetMode for a mode, once the thread has
	// taken it: a harness that applied the change and is slow to say so.
	modeHeld map[string]<-chan struct{}
	// opts is what each CreateSession was asked for, oldest first.
	opts []adapter.CreateOptions
	// startup is what each new session emits as it starts, before anyone
	// reads it — as pi's extensions do on session_start.
	startup []proto.Emission
	// compact is how the fake uses an agent's compaction instructions.
	compact adapter.CompactInstructionsUse
}

func TestViewRestoresProjectionWithoutStartingHarness(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "view.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	meta := store.ThreadMeta{ID: "viewed", Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle"}
	if err := st.CreateThread(ctx, meta); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Append(ctx, meta.ID, proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness})); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()

	actor, err := mgr.View(ctx, meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fa.thread() != nil {
		t.Fatal("view started a harness")
	}
	state, err := actor.State(ctx)
	if err != nil || state.ThreadID != meta.ID {
		t.Fatalf("viewed state = %+v, err = %v", state, err)
	}
	if _, err := mgr.Get(ctx, meta.ID); err != nil {
		t.Fatal(err)
	}
	if fa.thread() == nil {
		t.Fatal("command path did not activate the harness")
	}
}

func TestViewedInterruptedTurnRecoversWhenActivated(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "view-turn.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	first := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, first)
	actor, err := mgr.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := actor.Prompt(ctx, "keep going", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-first.thread().prompts
	waitFor(t, func() bool {
		state, _ := actor.State(ctx)
		return state.Phase == "turn"
	})
	id := actor.ID
	mgr.Shutdown()

	resumed := &fakeAdapter{}
	mgr = newManager(st, func(string, ...any) {}, resumed)
	defer mgr.Shutdown()
	if _, err := mgr.View(ctx, id); err != nil {
		t.Fatal(err)
	}
	if resumed.thread() != nil {
		t.Fatal("view of interrupted turn started a harness")
	}
	if _, err := mgr.Get(ctx, id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		thread := resumed.thread()
		if thread == nil {
			return false
		}
		select {
		case prompt := <-thread.prompts:
			return strings.Contains(prompt.Text, "restarted")
		default:
			return false
		}
	})
}

func TestCancelProcesslessInterruptedTurn(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "cancel-passive.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	meta := store.ThreadMeta{ID: "interrupted", Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "turn"}
	if err := st.CreateThread(ctx, meta); err != nil {
		t.Fatal(err)
	}
	for _, emission := range []proto.Emission{
		proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness}),
		proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "work"}),
	} {
		if _, err := st.Append(ctx, meta.ID, emission); err != nil {
			t.Fatal(err)
		}
	}
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	defer mgr.Shutdown()
	actor, err := mgr.View(ctx, meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := actor.Cancel(ctx); err != nil {
		t.Fatal(err)
	}
	state, _ := actor.State(ctx)
	if state.Phase != "idle" || !state.Turns[0].Done || state.Turns[0].StopReason != proto.StopCancelled {
		t.Fatalf("state after passive cancel = %+v", state)
	}
}

func TestHarnessActivationDoesNotBlockUnrelatedView(t *testing.T) {
	failIfHung(t, 30*time.Second)
	st, err := store.Open(filepath.Join(t.TempDir(), "activation-lock.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	for _, id := range []string{"slow", "reader"} {
		meta := store.ThreadMeta{ID: id, Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle"}
		if err := st.CreateThread(ctx, meta); err != nil {
			t.Fatal(err)
		}
		if _, err := st.Append(ctx, id, proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness})); err != nil {
			t.Fatal(err)
		}
	}
	gate := make(chan struct{})
	var gateOnce sync.Once
	release := func() { gateOnce.Do(func() { close(gate) }) }
	started := make(chan struct{}, 1)
	fa := &fakeAdapter{createGate: gate, createStarted: started}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	defer release()
	if _, err := mgr.View(ctx, "slow"); err != nil {
		t.Fatal(err)
	}
	activation := make(chan error, 1)
	go func() {
		_, err := mgr.Get(ctx, "slow")
		activation <- err
	}()
	<-started

	viewed := make(chan error, 1)
	go func() {
		_, err := mgr.View(ctx, "reader")
		viewed <- err
	}()
	select {
	case err := <-viewed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated view blocked behind harness activation")
	}
	release()
	if err := <-activation; err != nil {
		t.Fatal(err)
	}
}

func (f *fakeAdapter) ID() string { return "fake" }

func (f *fakeAdapter) CompactInstructions() adapter.CompactInstructionsUse { return f.compact }

func (f *fakeAdapter) Meta() adapter.HarnessMeta {
	return adapter.HarnessMeta{ID: "fake", Name: "Fake", Accent: "oklch(0.7 0 0)"}
}

func (f *fakeAdapter) Models() []adapter.ModelMeta {
	return []adapter.ModelMeta{{ID: "fallback", Label: "Fallback", Default: true}}
}

// ListModels stands in for a harness that can be asked. By default it refuses,
// so tests that care about nothing else never spawn a background listing;
// live and liveErr let a test drive both outcomes.
func (f *fakeAdapter) ListModels(ctx context.Context, env map[string]string) ([]adapter.ModelMeta, error) {
	f.mu.Lock()
	gate := f.listGate
	f.listCalls++
	f.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.liveErr != nil {
		return nil, f.liveErr
	}
	if f.live == nil {
		return nil, errors.New("this fake cannot list models")
	}
	return f.live, nil
}

func (f *fakeAdapter) PermissionModes() []adapter.PermissionModeMeta {
	return []adapter.PermissionModeMeta{{ID: "manual", Label: "Manual", Default: true}}
}

func (f *fakeAdapter) Probe(ctx context.Context, env map[string]string) adapter.Availability {
	return adapter.Ready(nil)
}

func (f *fakeAdapter) CreateSession(ctx context.Context, host adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	if f.createStarted != nil {
		f.createStarted <- struct{}{}
	}
	if f.createGate != nil && f.createDeaf {
		<-f.createGate
	} else if f.createGate != nil {
		select {
		case <-f.createGate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	s := &fakeThread{
		host: host, events: make(chan proto.Emission, 4096),
		prompts: make(chan adapter.PromptInput, 16), actions: make(chan adapter.ComposerActionInput, 16),
		steerRefuse: f.steerRefuse, cancelGate: f.cancelGate, modeGate: f.modeGate, modeAsked: f.modeAsked, steerGate: f.steerGate,
		modeHeld: f.modeHeld, rewindErr: f.rewindErr, rewindGate: f.rewindGate, onRewind: f.onRewind,
	}
	for _, em := range f.startup {
		s.events <- em
	}
	f.mu.Lock()
	f.last = s
	f.opts = append(f.opts, o)
	f.mu.Unlock()
	if f.steer {
		return steerThread{s}, nil
	}
	if f.tier {
		return tierThread{s}, nil
	}
	if f.rewind {
		return rewindThread{s}, nil
	}
	return s, nil
}

// rewindThread is a fakeThread whose harness can forget the end of its
// conversation. It records every target it is asked for, gate or no gate.
type rewindThread struct{ *fakeThread }

func (s rewindThread) Rewind(ctx context.Context, target adapter.RewindTarget) error {
	s.mu.Lock()
	s.rewinds = append(s.rewinds, target)
	s.mu.Unlock()
	if err := gated(ctx, s.rewindGate); err != nil {
		return err
	}
	if s.onRewind != nil {
		s.onRewind()
	}
	return s.rewindErr
}

func (s *fakeThread) rewindTargets() []adapter.RewindTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]adapter.RewindTarget(nil), s.rewinds...)
}

// tierThread is a fakeThread whose harness can change service tier; "rejected"
// stands for a tier the harness refuses.
type tierThread struct{ *fakeThread }

func (s tierThread) SetServiceTier(ctx context.Context, tier string) error {
	if tier == "rejected" {
		return errors.New("the harness refused this tier")
	}
	s.mu.Lock()
	s.tier = tier
	s.mu.Unlock()
	return nil
}

// steerThread is a fakeThread that can take a prompt mid-turn. Steered
// prompts land on the same channel as prompted ones, distinguished by
// carrying a queue id and no turn id.
type steerThread struct{ *fakeThread }

func (s steerThread) Steer(ctx context.Context, in adapter.PromptInput) error {
	if err := gated(ctx, s.steerGate); err != nil {
		return err
	}
	if s.steerRefuse != nil {
		return s.steerRefuse
	}
	s.record("steer")
	s.prompts <- in
	return nil
}

func (f *fakeAdapter) thread() *fakeThread {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.last
}

type fakeThread struct {
	host         adapter.HostServices
	events       chan proto.Emission
	prompts      chan adapter.PromptInput
	actions      chan adapter.ComposerActionInput
	closeOnce    sync.Once
	closeStarted chan struct{}
	closeRelease <-chan struct{}
	cancelGate   <-chan struct{}
	modeGate     <-chan struct{}
	steerGate    <-chan struct{}
	modeAsked    chan<- string
	modeHeld     map[string]<-chan struct{}
	rewindErr    error
	rewindGate   <-chan struct{}
	onRewind     func()

	mu   sync.Mutex
	mode string
	tier string
	// calls is the control calls the thread has taken, in the order it
	// took them: "cancel" when asked, "steer" once it has the prompt.
	calls       []string
	refuse      error
	steerRefuse error
	closed      bool
	rewinds     []adapter.RewindTarget
}

// gated holds a fake's call until gate is closed, or fails it at the call's
// deadline the way a harness that never answers does. A nil gate is open.
func gated(ctx context.Context, gate <-chan struct{}) error {
	if gate == nil {
		return nil
	}
	select {
	case <-gate:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *fakeThread) Prompt(ctx context.Context, in adapter.PromptInput) error {
	s.mu.Lock()
	refuse := s.refuse
	s.mu.Unlock()
	if refuse != nil {
		return refuse
	}
	s.prompts <- in
	return nil
}
func (s *fakeThread) Cancel(ctx context.Context) error {
	s.record("cancel")
	return gated(ctx, s.cancelGate)
}
func (s *fakeThread) record(call string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, call)
}
func (s *fakeThread) taken() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.calls...)
}
func (s *fakeThread) RunComposerAction(ctx context.Context, in adapter.ComposerActionInput) (any, error) {
	s.actions <- in
	return map[string]any{}, nil
}
func (s *fakeThread) SetMode(ctx context.Context, mode string) error {
	if s.modeAsked != nil {
		s.modeAsked <- mode
	}
	if err := gated(ctx, s.modeGate); err != nil {
		return err
	}
	if mode == "rejected" {
		return errors.New("the harness refused this mode")
	}
	s.mu.Lock()
	s.mode = mode
	s.mu.Unlock()
	return gated(ctx, s.modeHeld[mode])
}
func (s *fakeThread) currentMode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mode
}
func (s *fakeThread) Events() <-chan proto.Emission { return s.events }
func (s *fakeThread) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.closeOnce.Do(func() {
		if s.closeStarted != nil {
			close(s.closeStarted)
		}
		if s.closeRelease != nil {
			<-s.closeRelease
		}
		close(s.events)
	})
	return nil
}
func (s *fakeThread) emit(e proto.Emission) { s.events <- e }
func (s *fakeThread) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func newTestActor(t *testing.T) (*Actor, *fakeAdapter, *store.Store) {
	t.Helper()
	return newTestActorWith(t, &fakeAdapter{})
}

// newTestActorWith starts an actor on a fake configured by the caller; the
// thread is created here, so the fake's settings must be in place first.
func newTestActorWith(t *testing.T, fa *fakeAdapter) (*Actor, *fakeAdapter, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { mgr.Shutdown() })

	waitFor(t, func() bool { return actor.Head() >= 1 }) // thread.created landed
	return actor, fa, st
}

func TestComposerActionReservesTheTurnBeforeCallingHarness(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	if _, err := actor.RunComposerAction(ctx, "review", "focus on races", "/review focus on races"); err != nil {
		t.Fatal(err)
	}
	in := <-fa.thread().actions
	if in.Action != "review" || in.Args != "focus on races" || in.TurnID == "" {
		t.Fatalf("action input = %+v", in)
	}
	state, err := actor.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.Phase != "turn" || len(state.Turns) == 0 || state.Turns[len(state.Turns)-1].Prompt != "/review focus on races" {
		t.Fatalf("action did not become a canonical turn: %+v", state)
	}
	res, err := actor.Prompt(ctx, "must wait", nil, proto.OriginHuman)
	if err != nil || !res.Queued() {
		t.Fatalf("concurrent prompt = %+v, %v; want queued", res, err)
	}

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: in.TurnID, StopReason: proto.StopEndTurn}))
	// The action's turn ending releases the queued prompt.
	if next := <-fa.thread().prompts; next.Text != "must wait" {
		t.Fatalf("queued prompt after action = %+v", next)
	}
}

// TestSetModeSwitchesHarnessAndRecordsEvent covers the mid-thread switch: the
// harness is told, and the change lands in the log as thread.config_changed
// so every presenter's projection follows.
func TestSetModeSwitchesHarnessAndRecordsEvent(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	if err := actor.SetMode(ctx, "acceptEdits"); err != nil {
		t.Fatal(err)
	}
	if got := fa.thread().currentMode(); got != "acceptEdits" {
		t.Fatalf("harness mode = %q, want acceptEdits", got)
	}
	state, err := actor.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.Mode != "acceptEdits" {
		t.Fatalf("projection mode = %q, want acceptEdits", state.Mode)
	}

	// A refused mode is a legible error and leaves the recorded mode alone.
	if err := actor.SetMode(ctx, "rejected"); err == nil {
		t.Fatal("expected an error for a mode the harness refuses")
	}
	state, err = actor.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.Mode != "acceptEdits" {
		t.Fatalf("projection mode after refusal = %q, want acceptEdits", state.Mode)
	}
}

// Turning Fast on and off reaches the harness and lands in the log, so every
// presenter's projection follows; a refusal leaves the recorded tier alone.
func TestSetServiceTierSwitchesHarnessAndRecordsEvent(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{tier: true})
	ctx := context.Background()

	for _, tier := range []string{"priority", ""} {
		if err := actor.SetServiceTier(ctx, tier); err != nil {
			t.Fatal(err)
		}
		fa.thread().mu.Lock()
		got := fa.thread().tier
		fa.thread().mu.Unlock()
		if got != tier {
			t.Fatalf("harness tier = %q, want %q", got, tier)
		}
		state, err := actor.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if state.ServiceTier != tier {
			t.Fatalf("projection tier = %q, want %q", state.ServiceTier, tier)
		}
	}

	if err := actor.SetServiceTier(ctx, "priority"); err != nil {
		t.Fatal(err)
	}
	if err := actor.SetServiceTier(ctx, "rejected"); err == nil {
		t.Fatal("expected an error for a tier the harness refuses")
	}
	if state, _ := actor.State(ctx); state.ServiceTier != "priority" {
		t.Fatalf("projection tier after refusal = %q, want priority", state.ServiceTier)
	}
}

// A harness that cannot switch tiers says so rather than recording a change
// that never reached it.
func TestSetServiceTierRefusedWithoutASwitcher(t *testing.T) {
	actor, _, _ := newTestActor(t)
	ctx := context.Background()
	before := actor.Head()

	if err := actor.SetServiceTier(ctx, "priority"); err == nil {
		t.Fatal("expected an error from a harness without a service-tier switcher")
	}
	state, err := actor.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if state.ServiceTier != "" || actor.Head() != before {
		t.Fatalf("refused switch was recorded: tier %q, head %d -> %d", state.ServiceTier, before, actor.Head())
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	waitWithin(t, 5*time.Second, cond)
}

// waitWithin is waitFor with its own deadline, for a wait that stores enough
// events to outrun 5s on a loaded machine under -race.
func waitWithin(t *testing.T, within time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", within)
}

// failIfHung ends the run with every goroutine's stack if t has not finished
// within d, rather than leaving it to the -timeout, which by default waits
// ten minutes. A test that can deadlock blocks on calls with no deadline of
// their own, so only a panic stops it, and the stacks show what it waits on.
func failIfHung(t *testing.T, d time.Duration) {
	t.Helper()
	done := make(chan struct{})
	t.Cleanup(func() { close(done) })
	name := t.Name()
	go func() {
		select {
		case <-done:
		case <-time.After(d):
			buf := make([]byte, 1<<20)
			for {
				n := runtime.Stack(buf, true)
				if n < len(buf) {
					buf = buf[:n]
					break
				}
				buf = make([]byte, 2*len(buf))
			}
			panic(fmt.Sprintf("%s still running after %s; every goroutine:\n\n%s", name, d, buf))
		}
	}()
}

// heldProvision writes a provision hook to root/provision that hands back
// root as the workspace once release is called, and not before: a thread
// stays provisioning for exactly as long as a test needs it to.
func heldProvision(t *testing.T, root string) (release func()) {
	t.Helper()
	releaseFile := filepath.Join(t.TempDir(), "release")
	script := fmt.Sprintf("#!/bin/sh\nwhile [ ! -e '%s' ]; do sleep 0.01; done\nprintf '{\"cwd\":\"%%s\"}' \"$OMNIPLEX_PROJECT_ROOT\" > \"$OMNIPLEX_RESULT_FILE\"\n", releaseFile)
	if err := os.WriteFile(filepath.Join(root, "provision"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			if err := os.WriteFile(releaseFile, nil, 0o644); err != nil {
				t.Error(err)
			}
		})
	}
}

func TestProjectProvisionBlocksHarnessAndStreamsOutput(t *testing.T) {
	// Copies are git's, so only a git folder provisions one.
	root, _, _ := gitRepo(t)
	hook := filepath.Join(root, "provision")
	cleanupHook := filepath.Join(root, "deprovision")
	script := "#!/bin/sh\ntest \"$OMNIPLEX_LIFECYCLE_VERSION\" = 2\necho preparing-test-workspace\nsleep 0.1\nprintf '{\"cwd\":\"%s\"}' \"$OMNIPLEX_PROJECT_ROOT\" > \"$OMNIPLEX_RESULT_FILE\"\n"
	if err := os.WriteFile(hook, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cleanupHook, []byte("#!/bin/sh\ntest \"$OMNIPLEX_LIFECYCLE_VERSION\" = 2\ntest -f \"$OMNIPLEX_CONTEXT_FILE\"\necho cleanup-test-workspace\necho cleanup-test-workspace-stderr >&2\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := proto.NowMillis()
	p := project.Project{ID: "p1", Name: "p1", Defaults: project.NormalizeDefaults(project.Defaults{}), Folders: []project.Folder{project.NewFolder("f-p1", root)}, CreatedAt: now, UpdatedAt: now}
	p.Defaults.Harness = "fake"
	// Hooks belong to provisioning, so the thread has to be one that
	// provisions: a local thread runs in a checkout that already exists and
	// deliberately skips them.
	p.Defaults.Workspace = "managed"
	p.Folders[0].Provision = "provision"
	p.Folders[0].Deprovision = "deprovision"
	if err := putProject(context.Background(), st, p); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	a, err := mgr.CreateProject(context.Background(), CreateProjectOptions{ProjectID: p.ID})
	if err != nil {
		t.Fatal(err)
	}
	if fa.thread() != nil {
		t.Fatal("harness started before provision hook completed")
	}
	waitFor(t, func() bool {
		state, e := a.State(context.Background())
		return e == nil && state.Workspace.Phase == "ready"
	})
	if fa.thread() == nil {
		t.Fatal("harness was not started after provision")
	}
	state, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if state.Workspace.Output != "preparing-test-workspace\n" {
		t.Fatalf("output = %q", state.Workspace.Output)
	}
	if err := mgr.Cleanup(context.Background(), a.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		meta, e := st.Thread(context.Background(), a.ID)
		if e == nil && meta.Phase == "cleanup_failed" {
			t.Fatalf("cleanup failed: %+v", meta)
		}
		return e == nil && meta.Phase == "closed"
	})
	closed, err := mgr.Get(context.Background(), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err = closed.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, output := range []string{"cleanup-test-workspace\n", "cleanup-test-workspace-stderr\n"} {
		if !strings.Contains(state.Workspace.Output, output) {
			t.Fatalf("cleanup output %q was not durable: %q", output, state.Workspace.Output)
		}
	}
}

// TestFirstTurnRunsInAProvisionedWorkspace: the message a new thread is
// created with waits out the provision hook, and its turn then reads as
// running, in the projection and in the stored phase the thread list shows.
// The end of provisioning must not land on top of it.
func TestFirstTurnRunsInAProvisionedWorkspace(t *testing.T) {
	failIfHung(t, 30*time.Second)
	root, _, _ := gitRepo(t)
	release := heldProvision(t, root)
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	now := proto.NowMillis()
	p := project.Project{ID: "p1", Name: "p1", Defaults: project.NormalizeDefaults(project.Defaults{}), Folders: []project.Folder{project.NewFolder("f-p1", root)}, CreatedAt: now, UpdatedAt: now}
	p.Defaults.Harness = "fake"
	p.Defaults.Workspace = "managed"
	p.Folders[0].Provision = "provision"
	if err := putProject(ctx, st, p); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	defer release()
	a, err := mgr.CreateProject(ctx, CreateProjectOptions{ProjectID: p.ID})
	if err != nil {
		t.Fatal(err)
	}
	if res, err := a.Prompt(ctx, "first message", nil, proto.OriginHuman); err != nil || !res.Queued() {
		t.Fatalf("prompt while provisioning = %+v, %v", res, err)
	}
	release()
	waitFor(t, func() bool { return fa.thread() != nil })
	if in := nextInput(t, fa.thread()); in.Text != "first message" {
		t.Fatalf("prompt after provisioning = %q, want the first message", in.Text)
	}
	waitFor(t, func() bool {
		s, _ := a.State(ctx)
		return len(s.Turns) == 1 && s.Workspace.Phase == "ready"
	})
	if s, _ := a.State(ctx); s.Phase != "turn" {
		t.Fatalf("phase = %q, want the first turn running", s.Phase)
	}
	if meta, _ := st.Thread(ctx, a.ID); meta.Phase != "turn" {
		t.Fatalf("stored phase = %q, want turn", meta.Phase)
	}
}

// payloadsOf decodes the payload of every logged event of type typ, in order.
func payloadsOf[T any](t *testing.T, st *store.Store, threadID, typ string) []T {
	t.Helper()
	evs, err := st.ReadEvents(context.Background(), threadID, 0, 10000)
	if err != nil {
		t.Fatal(err)
	}
	var out []T
	for _, ev := range evs {
		if ev.Type != typ {
			continue
		}
		var p T
		if err := json.Unmarshal(ev.Payload, &p); err != nil {
			t.Fatal(err)
		}
		out = append(out, p)
	}
	return out
}

// TestClientPromptCarriesItsCommandID: a prompt a client sent names its
// command frame on whichever event first records it — turn.started on an
// idle thread, prompt.queued mid-turn whether steered or queued — and a
// queued prompt the actor later starts itself names it on its turn.started.
// A prompt no client sent names none.
func TestClientPromptCarriesItsCommandID(t *testing.T) {
	actor, fa, st := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, err := actor.PromptWith(ctx, "first", nil, proto.DeliveryDefault, proto.OriginHuman, "c1")
	if err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	started := payloadsOf[proto.TurnStartedPayload](t, st, actor.ID, proto.TurnStarted)
	if len(started) != 1 || started[0].CommandID != "c1" {
		t.Fatalf("turn.started = %+v, want commandId c1", started)
	}

	queued, _ := actor.PromptWith(ctx, "wait", nil, proto.DeliveryQueue, proto.OriginHuman, "c2")
	steered, _ := actor.PromptWith(ctx, "now", nil, proto.DeliveryDefault, proto.OriginHuman, "c3")
	nextInput(t, fa.thread())
	if _, err := actor.PromptWith(ctx, "nobody's", nil, proto.DeliveryQueue, proto.OriginHuman, ""); err != nil {
		t.Fatal(err)
	}
	byQueue := map[string]string{}
	for _, p := range payloadsOf[proto.PromptQueuedPayload](t, st, actor.ID, proto.PromptQueued) {
		byQueue[p.Prompt] = p.QueueID + "/" + p.CommandID
	}
	want := map[string]string{"wait": queued.QueueID + "/c2", "now": steered.QueueID + "/c3"}
	for prompt, w := range want {
		if byQueue[prompt] != w {
			t.Fatalf("prompt.queued for %q = %q, want %q", prompt, byQueue[prompt], w)
		}
	}
	if got := byQueue["nobody's"]; !strings.HasSuffix(got, "/") {
		t.Fatalf("prompt.queued without a command = %q, want no commandId", got)
	}

	fa.thread().emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: steered.QueueID, TurnID: first.TurnID}))
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	if in := nextInput(t, fa.thread()); in.Text != "wait" {
		t.Fatalf("after the turn = %+v, want the queued prompt", in)
	}
	started = payloadsOf[proto.TurnStartedPayload](t, st, actor.ID, proto.TurnStarted)
	if last := started[len(started)-1]; last.QueueID != queued.QueueID || last.CommandID != "c2" {
		t.Fatalf("queued prompt's turn.started = %+v, want its queue id and commandId c2", last)
	}
}

// TestFirstPromptWhilePreparingCarriesItsCommandID: a new thread's first
// message waits in the queue while the workspace is prepared; its
// prompt.queued names the command that sent it, and so does the turn it
// starts once the harness is up.
func TestFirstPromptWhilePreparingCarriesItsCommandID(t *testing.T) {
	failIfHung(t, 30*time.Second)
	root, _, _ := gitRepo(t)
	release := heldProvision(t, root)
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	now := proto.NowMillis()
	p := project.Project{ID: "p1", Name: "p1", Defaults: project.NormalizeDefaults(project.Defaults{}), Folders: []project.Folder{project.NewFolder("f-p1", root)}, CreatedAt: now, UpdatedAt: now}
	p.Defaults.Harness = "fake"
	p.Defaults.Workspace = "managed"
	p.Folders[0].Provision = "provision"
	if err := putProject(ctx, st, p); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	defer release()
	a, err := mgr.CreateProject(ctx, CreateProjectOptions{ProjectID: p.ID})
	if err != nil {
		t.Fatal(err)
	}
	res, err := a.PromptWith(ctx, "first message", nil, proto.DeliveryDefault, proto.OriginHuman, "c1")
	if err != nil || !res.Queued() {
		t.Fatalf("prompt while preparing = %+v, %v", res, err)
	}
	queued := payloadsOf[proto.PromptQueuedPayload](t, st, a.ID, proto.PromptQueued)
	if len(queued) != 1 || queued[0].QueueID != res.QueueID || queued[0].CommandID != "c1" {
		t.Fatalf("prompt.queued = %+v, want commandId c1", queued)
	}
	release()
	waitFor(t, func() bool { return fa.thread() != nil })
	nextInput(t, fa.thread())
	started := payloadsOf[proto.TurnStartedPayload](t, st, a.ID, proto.TurnStarted)
	if len(started) != 1 || started[0].QueueID != res.QueueID || started[0].CommandID != "c1" {
		t.Fatalf("turn.started = %+v, want the queued prompt's commandId c1", started)
	}
}

func TestClawdCompatibilityHookGetsBranchAndNeedsNoResultFile(t *testing.T) {
	root := t.TempDir()
	for _, args := range [][]string{{"init"}, {"config", "user.email", "omniplex@test.invalid"}, {"config", "user.name", "omniplex test"}, {"commit", "--allow-empty", "-m", "initial"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	hook := filepath.Join(root, "worktree-setup.sh")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\ndir=$(printf '%s' \"$1\" | tr / -)\ntest -d \".worktrees/$dir\"\necho compatibility-branch:$1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	teardown := filepath.Join(root, "worktree-teardown.sh")
	if err := os.WriteFile(teardown, []byte("#!/bin/sh\necho simulated-teardown-failure >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := proto.NowMillis()
	p := project.Project{ID: "compat", Name: "compat", Defaults: project.NormalizeDefaults(project.Defaults{}), Folders: []project.Folder{project.NewFolder("f-compat", root)}, CreatedAt: now, UpdatedAt: now}
	p.Defaults.Harness = "fake"
	p.Defaults.Workspace = "managed"
	p.Folders[0].Provision = "worktree-setup.sh"
	p.Folders[0].Deprovision = "worktree-teardown.sh"
	if err := putProject(context.Background(), st, p); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	a, err := mgr.CreateProject(context.Background(), CreateProjectOptions{ProjectID: p.ID})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s, e := a.State(context.Background())
		if e == nil && s.Workspace.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if s.Cwd == root || !strings.Contains(s.Workspace.Output, "compatibility-branch:feature/omniplex-") {
		t.Fatalf("compatibility result not synthesized: cwd=%q output=%q", s.Cwd, s.Workspace.Output)
	}
	if err := mgr.Delete(context.Background(), a.ID, true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		meta, e := st.Thread(context.Background(), a.ID)
		return e == nil && meta.Phase == "cleanup_failed"
	})
	if _, err := os.Stat(s.Cwd); err != nil {
		t.Fatalf("failed teardown unexpectedly removed workspace: %v", err)
	}
	if err := mgr.ForceDelete(context.Background(), a.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		_, e := st.Thread(context.Background(), a.ID)
		return errors.Is(e, store.ErrNotFound)
	})
	if _, err := os.Stat(s.Cwd); !os.IsNotExist(err) {
		t.Fatalf("force delete left workspace at %s", s.Cwd)
	}
	branchCheck := exec.Command("git", "show-ref", "--verify", "--quiet", "refs/heads/"+s.Workspace.Branch)
	branchCheck.Dir = root
	if err := branchCheck.Run(); err != nil {
		t.Fatalf("force delete removed the branch: %v", err)
	}
}

// Invariant 1: seq is gapless and strictly increasing.
func TestSeqIsGaplessAndMonotonic(t *testing.T) {
	actor, fa, st := newTestActor(t)
	sess := fa.thread()

	// One block each: deltas to the same block would be merged.
	for i := 0; i < 50; i++ {
		sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
			Role: "agent", Kind: "text", BlockID: fmt.Sprintf("b%d", i), Delta: "x",
		}))
	}
	waitFor(t, func() bool { return actor.Head() >= 51 })

	evs, err := st.ReadEvents(context.Background(), actor.ID, 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for i, ev := range evs {
		if ev.Seq != int64(i+1) {
			t.Fatalf("event %d has seq %d; want %d", i, ev.Seq, i+1)
		}
	}
}

// Invariant 2: rebuilding from the log alone yields identical state.
func TestRebuildFromLogMatchesLiveState(t *testing.T) {
	actor, fa, st := newTestActor(t)
	sess := fa.thread()

	for i := 0; i < 20; i++ {
		sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
			Role: "agent", Kind: "text", BlockID: "b1", Delta: "chunk ",
		}))
	}
	sess.emit(proto.Emit(proto.ToolCallStarted, proto.ToolCallStartedPayload{
		ToolCallID: "t1", Kind: proto.KindExecute, Title: "ls", Status: proto.StatusInProgress,
	}))
	var live *projection.State
	waitFor(t, func() bool {
		var err error
		if live, err = actor.State(context.Background()); err != nil {
			return false
		}
		_, ok := live.ItemByID("t1")
		return ok
	})

	rebuilt := projection.New(actor.ID)
	evs, _ := st.ReadEvents(context.Background(), actor.ID, 0, 10000)
	for _, ev := range evs {
		rebuilt.Apply(ev)
	}

	a, _ := json.Marshal(live)
	b, _ := json.Marshal(rebuilt)
	if string(a) != string(b) {
		t.Fatalf("rebuilt state differs from live state:\nlive:    %s\nrebuilt: %s", a, b)
	}
}

// Invariant 4: a client that discards seq <= lastApplied converges even when
// the same event is delivered twice.
func TestDuplicateApplyIsIdempotent(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()

	sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
		Role: "agent", Kind: "text", BlockID: "b1", Delta: "hello",
	}))
	waitFor(t, func() bool { return actor.Head() >= 2 })

	state, _ := actor.State(context.Background())
	before, _ := json.Marshal(state)

	// Replay every event a second time.
	evs, _ := actor.store.ReadEvents(context.Background(), actor.ID, 0, 1000)
	for _, ev := range evs {
		state.Apply(ev)
	}
	after, _ := json.Marshal(state)

	if string(before) != string(after) {
		t.Fatalf("re-applying events changed state:\nbefore: %s\nafter:  %s", before, after)
	}
}

// Invariant 6: no event is skipped or duplicated across the attach seam, even
// when events land while the attach is in flight.
func TestAttachCompletenessUnderConcurrentAppends(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()

	// Background writer, so events land during the attach.
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
					Role: "agent", Kind: "text", BlockID: "b1", Delta: "x",
				}))
				time.Sleep(time.Millisecond)
			}
		}
	}()

	time.Sleep(20 * time.Millisecond)

	// The attach order under test: subscribe, then read history.
	sub := actor.Subscribe()
	defer actor.Unsubscribe(sub)

	res, err := actor.Attach(context.Background(), 0, false, 0)
	if err != nil {
		t.Fatal(err)
	}

	seen := []int64{}
	last := res.Seq
	deadline := time.After(2 * time.Second)
collect:
	for len(seen) < 20 {
		select {
		case ev := <-sub.Ch:
			if ev.Seq <= last {
				continue // catch-up already covered it
			}
			seen = append(seen, ev.Seq)
		case <-deadline:
			break collect
		}
	}
	close(stop)
	<-done

	if len(seen) == 0 {
		t.Fatal("received no live events after attach")
	}
	want := last + 1
	for _, s := range seen {
		if s != want {
			t.Fatalf("gap or duplicate at the attach seam: got seq %d, want %d (snapshot at %d)", s, want, last)
		}
		want++
	}
}

// Invariant 9: any presenter may resolve a pending permission; the first wins
// and the loser gets an ack rather than an error.
func TestPermissionIsFungibleAndFirstResolutionWins(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()

	outcomes := make(chan adapter.PermissionOutcome, 1)
	go func() {
		out, err := sess.host.RequestPermission(context.Background(), adapter.PermissionRequest{
			ToolCallID: "t1", ToolName: "Bash", Title: "rm -rf /",
		})
		if err != nil {
			t.Error(err)
			return
		}
		outcomes <- out
	}()

	// The request is durable state, so it shows up in the projection.
	var requestID string
	waitFor(t, func() bool {
		st, err := actor.State(context.Background())
		if err != nil || len(st.Pending) == 0 {
			return false
		}
		requestID = st.Pending[0].RequestID
		return true
	})

	// Two presenters answer at once; exactly one resolution takes effect.
	results := make(chan string, 2)
	var wg sync.WaitGroup
	for i, o := range []string{proto.OutcomeAllowOnce, proto.OutcomeRejectOnce} {
		wg.Add(1)
		go func(i int, o string) {
			defer wg.Done()
			err := actor.ResolvePermission(context.Background(), requestID, adapter.PermissionOutcome{Outcome: o})
			if err != nil {
				results <- "error:" + err.Error()
				return
			}
			results <- "ok"
		}(i, o)
	}
	wg.Wait()
	close(results)

	for r := range results {
		if r != "ok" {
			t.Fatalf("a presenter got %q; losing a permission race must be an ack, not an error", r)
		}
	}

	select {
	case <-outcomes:
	case <-time.After(2 * time.Second):
		t.Fatal("adapter was never unblocked by the resolution")
	}

	// Exactly one permission.resolved was appended.
	evs, _ := actor.store.ReadEvents(context.Background(), actor.ID, 0, 10000)
	n := 0
	for _, ev := range evs {
		if ev.Type == proto.PermissionResolved {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("appended %d permission.resolved events; want exactly 1", n)
	}

	st, _ := actor.State(context.Background())
	if len(st.Pending) != 0 {
		t.Fatalf("pending permission survived resolution: %+v", st.Pending)
	}
}

func TestElicitationIsDurableAndFungible(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	resultCh := make(chan adapter.ElicitationResult, 1)
	go func() {
		result, err := fa.thread().host.Elicit(context.Background(), adapter.ElicitationRequest{
			Prompt: "Choose", Schema: json.RawMessage(`{"type":"object"}`),
		})
		if err != nil {
			t.Error(err)
			return
		}
		resultCh <- result
	}()

	var requestID string
	waitFor(t, func() bool {
		state, err := actor.State(context.Background())
		if err != nil || len(state.Elicitations) != 1 {
			return false
		}
		requestID = state.Elicitations[0].RequestID
		return true
	})

	want := json.RawMessage(`{"answer":"yes"}`)
	if err := actor.ResolveElicitation(context.Background(), requestID, adapter.ElicitationResult{Action: "accept", Value: want}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-resultCh:
		if got.Action != "accept" || string(got.Value) != string(want) {
			t.Fatalf("elicitation result=%+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("adapter was not unblocked")
	}
	state, _ := actor.State(context.Background())
	if len(state.Elicitations) != 0 {
		t.Fatalf("resolved elicitation remains pending: %+v", state.Elicitations)
	}
}

// Invariant 12: a stalled consumer is dropped and resynced. Its queue never
// grows and the thread actor never blocks on it.
func TestSlowConsumerIsDroppedAndResynced(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()

	slow := actor.Subscribe() // never drained
	fast := actor.Subscribe()
	defer actor.Unsubscribe(fast)

	drained := make(chan struct{})
	go func() {
		defer close(drained)
		for range fast.Ch {
		}
	}()

	// One past the bound overflows the stalled queue. Every event is a SQLite
	// write, which -race slows by an order of magnitude, so send no more.
	// One block each: deltas to the same block would be merged.
	total := SubscriberQueue + 1
	for i := 0; i < total; i++ {
		sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
			Role: "agent", Kind: "text", BlockID: fmt.Sprintf("b%d", i), Delta: "x",
		}))
	}

	// The actor kept making progress despite the stalled subscriber.
	waitWithin(t, 30*time.Second, func() bool { return actor.Head() >= int64(total) })

	select {
	case <-slow.Resync:
	case <-time.After(2 * time.Second):
		t.Fatal("slow consumer was never asked to resync")
	}

	if got := len(slow.Ch); got > SubscriberQueue {
		t.Fatalf("slow consumer queue grew to %d; bound is %d", got, SubscriberQueue)
	}

	actor.Unsubscribe(fast)
}

// Invariant 8: losing every client does not interrupt a turn.
func TestDisconnectIsNotCancel(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()

	res, err := actor.Prompt(context.Background(), "do a thing", nil, proto.OriginHuman)
	turnID := res.TurnID
	if err != nil {
		t.Fatal(err)
	}
	<-sess.prompts

	// A presenter attaches and leaves mid-turn.
	sub := actor.Subscribe()
	actor.Unsubscribe(sub)

	sess.emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
		TurnID: turnID, Role: "agent", Kind: "text", BlockID: "b1", Delta: "still working",
	}))
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: turnID, StopReason: proto.StopEndTurn,
	}))

	waitFor(t, func() bool {
		st, err := actor.State(context.Background())
		return err == nil && len(st.Turns) == 1 && st.Turns[0].Done
	})

	st, _ := actor.State(context.Background())
	if st.Turns[0].StopReason != proto.StopEndTurn {
		t.Fatalf("turn ended with %q; the disconnect must not have cancelled it", st.Turns[0].StopReason)
	}
}

// Invariant 5: the same commandId executes at most once.
func TestCommandIdempotency(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "cmd.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	if _, done, err := st.ClaimCommand(ctx, "cmd-1", "s1"); err != nil || done {
		t.Fatalf("first claim: done=%v err=%v; want a fresh claim", done, err)
	}
	if _, _, err := st.ClaimCommand(ctx, "cmd-1", "s1"); !errors.Is(err, store.ErrCommandInProgress) {
		t.Fatalf("concurrent retry err=%v; want ErrCommandInProgress", err)
	}
	if err := st.CompleteCommand(ctx, "cmd-1", map[string]any{"turnId": "abc"}); err != nil {
		t.Fatal(err)
	}
	stored, done, err := st.ClaimCommand(ctx, "cmd-1", "s1")
	if err != nil || !done {
		t.Fatalf("retry: done=%v err=%v; want the stored result", done, err)
	}
	if string(stored) != `{"turnId":"abc"}` {
		t.Fatalf("retry returned %s; want the stored result", stored)
	}

	if _, done, err := st.ClaimCommand(ctx, "cmd-2", "s1"); err != nil || done {
		t.Fatalf("failed-command claim: done=%v err=%v", done, err)
	}
	if err := st.ReleaseCommand(ctx, "cmd-2"); err != nil {
		t.Fatal(err)
	}
	if _, done, err := st.ClaimCommand(ctx, "cmd-2", "s1"); err != nil || done {
		t.Fatalf("released retry: done=%v err=%v; want a fresh claim", done, err)
	}
}

func TestResumeFinishesInterruptedTurnAndCancelsPendingPermission(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "resume.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	if _, err := actor.Prompt(context.Background(), "keep working", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}

	permissionDone := make(chan adapter.PermissionOutcome, 1)
	go func() {
		out, _ := fa.thread().host.RequestPermission(context.Background(), adapter.PermissionRequest{Title: "approve"})
		permissionDone <- out
	}()
	waitFor(t, func() bool {
		s, _ := actor.State(context.Background())
		return s.Phase == "turn" && len(s.Pending) == 1
	})

	id := actor.ID
	mgr.Shutdown()
	if out := <-permissionDone; out.Outcome != proto.OutcomeCancelled {
		t.Fatalf("shutdown resolved permission as %q; want cancelled", out.Outcome)
	}

	mgr2 := newManager(st, func(string, ...any) {}, fa)
	defer mgr2.Shutdown()
	resumed, err := mgr2.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		s, _ := resumed.State(context.Background())
		return len(s.Pending) == 0 && len(s.Turns) >= 1 && s.Turns[0].Done
	})
	state, _ := resumed.State(context.Background())
	if state.Turns[0].StopReason != proto.StopError {
		t.Fatalf("interrupted turn stop reason=%q; want error", state.Turns[0].StopReason)
	}
}

func TestResumeContinuesTheInterruptedWork(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "recover.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	if _, err := actor.Prompt(context.Background(), "do the long thing", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	waitFor(t, func() bool {
		s, _ := actor.State(context.Background())
		return s.Phase == "turn"
	})

	id := actor.ID
	mgr.Shutdown()

	// A thread killed mid-turn stays marked as such, so the next start can
	// find it without folding every log in the database.
	meta, err := st.Thread(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("phase after mid-turn shutdown = %q; want turn", meta.Phase)
	}

	mgr2 := newManager(st, func(string, ...any) {}, fa)
	defer mgr2.Shutdown()
	resumed, err := mgr2.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}

	in := <-fa.thread().prompts
	if !strings.Contains(in.Text, "restarted") {
		t.Fatalf("recovery prompt = %q; want it to explain the restart", in.Text)
	}
	waitFor(t, func() bool {
		s, _ := resumed.State(context.Background())
		return len(s.Turns) == 2
	})
	state, _ := resumed.State(context.Background())
	if !state.Turns[0].Done || state.Turns[0].StopReason != proto.StopError {
		t.Fatalf("interrupted turn = %+v; want it closed with an error", state.Turns[0])
	}
	if state.Turns[1].Recovery == nil || state.Turns[1].Recovery.Attempt != 1 {
		t.Fatalf("continuation turn = %+v; want recovery attempt 1", state.Turns[1])
	}
	if state.Turns[1].Recovery.ResumeOf != state.Turns[0].ID {
		t.Fatalf("continuation resumes %q; want %q", state.Turns[1].Recovery.ResumeOf, state.Turns[0].ID)
	}
	// The thread is named after what the human asked for, never after the
	// prompt the server wrote to itself.
	if state.Title != "do the long thing" {
		t.Fatalf("title = %q; want the human prompt", state.Title)
	}
}

func TestContinueRestartsWorkAfterTheAutomaticTriesRunOut(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "continue.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	// A thread whose last turn ended cleanly has nothing to continue, so the
	// button cannot start a turn out of nowhere.
	if _, err := actor.Continue(context.Background()); !errors.Is(err, ErrNothingToContinue) {
		t.Fatalf("continue on a fresh thread: %v; want ErrNothingToContinue", err)
	}

	if _, err := actor.Prompt(context.Background(), "start", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	waitFor(t, func() bool {
		s, _ := actor.State(context.Background())
		return s.Phase == "turn"
	})
	id := actor.ID
	mgr.Shutdown()

	// Burn every automatic attempt, so the thread is left for a human.
	for attempt := 1; attempt <= maxRecoveryAttempts; attempt++ {
		m := newManager(st, func(string, ...any) {}, fa)
		a, err := m.Get(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		<-fa.thread().prompts
		waitFor(t, func() bool {
			s, _ := a.State(context.Background())
			return s.Phase == "turn"
		})
		m.Shutdown()
	}

	m := newManager(st, func(string, ...any) {}, fa)
	defer m.Shutdown()
	a, err := m.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		s, _ := a.State(context.Background())
		return s.Phase == "idle"
	})
	stalled, _ := a.State(context.Background())
	last := stalled.Turns[len(stalled.Turns)-1]
	if !last.Done || last.StopReason != proto.StopError {
		t.Fatalf("last turn = %+v; want an errored turn for a human to act on", last)
	}

	// The button the UI shows against that turn.
	turnID, err := a.Continue(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	in := <-fa.thread().prompts
	// A human continuing a failed turn is not a restart, and must not be
	// described as one — to the agent or on the screen.
	if strings.Contains(in.Text, "restarted") {
		t.Fatalf("continue prompt claims a restart: %q", in.Text)
	}
	if !strings.Contains(in.Text, "ended in an error") {
		t.Fatalf("continue prompt = %q; want it to say the turn failed", in.Text)
	}
	waitFor(t, func() bool {
		s, _ := a.State(context.Background())
		return len(s.Turns) == len(stalled.Turns)+1
	})
	state, _ := a.State(context.Background())
	started := state.Turns[len(state.Turns)-1]
	if started.ID != turnID {
		t.Fatalf("continue reported turn %q; log has %q", turnID, started.ID)
	}
	// A human asking again is not bound by the automatic cap, and the turn
	// still records what it is continuing.
	if started.Recovery == nil || started.Recovery.Attempt != maxRecoveryAttempts+1 {
		t.Fatalf("continued turn = %+v; want recovery attempt %d", started, maxRecoveryAttempts+1)
	}
	if started.Recovery.ResumeOf != last.ID {
		t.Fatalf("continued turn resumes %q; want %q", started.Recovery.ResumeOf, last.ID)
	}
	if started.Recovery.Cause != proto.RecoveryContinue {
		t.Fatalf("continued turn cause = %q; want %q", started.Recovery.Cause, proto.RecoveryContinue)
	}
}

func TestStartupResumesInterruptedWorkWithoutAnAttach(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "startup.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	if _, err := actor.Prompt(context.Background(), "long job", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	waitFor(t, func() bool {
		s, _ := actor.State(context.Background())
		return s.Phase == "turn"
	})
	id := actor.ID
	mgr.Shutdown()

	// Nobody attaches. The work should come back anyway.
	mgr2 := newManager(st, func(string, ...any) {}, fa)
	defer mgr2.Shutdown()
	mgr2.recoverAll(context.Background())

	in := <-fa.thread().prompts
	if !strings.Contains(in.Text, "restarted") {
		t.Fatalf("recovery prompt = %q; want it to explain the restart", in.Text)
	}
	resumed, ok := mgr2.Peek(id)
	if !ok {
		t.Fatal("thread was not brought back")
	}
	waitFor(t, func() bool {
		s, _ := resumed.State(context.Background())
		return len(s.Turns) == 2 && s.Turns[1].Recovery != nil
	})
	// The screen distinguishes a restart from every other reason a turn is
	// picked back up, so the log has to.
	final, _ := resumed.State(context.Background())
	if final.Turns[1].Recovery.Cause != proto.RecoveryRestart {
		t.Fatalf("recovery cause = %q; want %q", final.Turns[1].Recovery.Cause, proto.RecoveryRestart)
	}
}

func TestRepeatedlyInterruptedTurnStopsRecoveringItself(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "recover-cap.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	if _, err := actor.Prompt(context.Background(), "start", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	waitFor(t, func() bool {
		s, _ := actor.State(context.Background())
		return s.Phase == "turn"
	})
	id := actor.ID
	mgr.Shutdown()

	// Every restart dies in the middle of the turn the previous one started.
	for attempt := 1; attempt <= maxRecoveryAttempts; attempt++ {
		m := newManager(st, func(string, ...any) {}, fa)
		a, err := m.Get(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		<-fa.thread().prompts
		waitFor(t, func() bool {
			s, _ := a.State(context.Background())
			return s.Phase == "turn"
		})
		state, _ := a.State(context.Background())
		last := state.Turns[len(state.Turns)-1]
		if last.Recovery == nil || last.Recovery.Attempt != attempt {
			t.Fatalf("restart %d started %+v; want recovery attempt %d", attempt, last, attempt)
		}
		m.Shutdown()
	}

	// The cap is reached: this resume closes the turn and leaves the thread
	// alone rather than starting a fourth continuation.
	m := newManager(st, func(string, ...any) {}, fa)
	defer m.Shutdown()
	a, err := m.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		s, _ := a.State(context.Background())
		return s.Phase == "idle"
	})
	before, _ := a.State(context.Background())
	time.Sleep(150 * time.Millisecond)
	after, _ := a.State(context.Background())
	if len(after.Turns) != len(before.Turns) {
		t.Fatalf("turns grew from %d to %d; want the recovery to stop at the cap", len(before.Turns), len(after.Turns))
	}
	if !after.Turns[len(after.Turns)-1].Done {
		t.Fatalf("last turn left open after the cap: %+v", after.Turns[len(after.Turns)-1])
	}
}

func TestClosedThreadRemainsAttachableWithoutHarness(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "closed.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()

	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	id := actor.ID
	if err := mgr.Close(context.Background(), id, "test"); err != nil {
		t.Fatal(err)
	}

	view, err := mgr.Get(context.Background(), id)
	if err != nil {
		t.Fatalf("get closed transcript: %v", err)
	}
	state, err := view.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !state.Closed || state.Phase != "closed" {
		t.Fatalf("closed transcript state: closed=%v phase=%q", state.Closed, state.Phase)
	}
	if _, err := view.Prompt(context.Background(), "must not run", nil, proto.OriginHuman); !errors.Is(err, ErrClosed) {
		t.Fatalf("prompt on closed transcript err=%v; want ErrClosed", err)
	}
}

func TestStoppedActorCallsReturnInsteadOfWaitingOnUnreadInbox(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	started := make(chan struct{})
	release := make(chan struct{})
	fa.thread().closeStarted = started
	fa.thread().closeRelease = release
	closeDone := make(chan struct{})
	go func() {
		actor.Close("test")
		close(closeDone)
	}()
	<-started

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	stateDone := make(chan error, 1)
	go func() {
		_, err := actor.State(ctx)
		stateDone <- err
	}()
	waitFor(t, func() bool { return len(actor.inbox) == 1 })
	close(release)
	<-closeDone
	if err := <-stateDone; !errors.Is(err, ErrClosed) {
		t.Fatalf("state on stopped actor err=%v; want ErrClosed", err)
	}
}

func TestStoppedActorRejectsLateSubscriber(t *testing.T) {
	actor, _, _ := newTestActor(t)
	actor.Close("test")

	sub := actor.Subscribe()
	select {
	case _, ok := <-sub.Ch:
		if ok {
			t.Fatal("stopped actor delivered an event to a late subscriber")
		}
	case <-time.After(time.Second):
		t.Fatal("late subscriber was left open on a stopped actor")
	}
}

func TestGetCannotResumeWhileCloseIsInProgress(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "lifecycle.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	defer mgr.Shutdown()
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	started := make(chan struct{})
	release := make(chan struct{})
	fa.thread().closeStarted = started
	fa.thread().closeRelease = release
	closeDone := make(chan error, 1)
	go func() { closeDone <- mgr.Close(context.Background(), actor.ID, "test") }()
	<-started

	getDone := make(chan error, 1)
	go func() {
		view, err := mgr.Get(context.Background(), actor.ID)
		if err == nil {
			state, stateErr := view.State(context.Background())
			if stateErr != nil {
				err = stateErr
			} else if !state.Closed {
				err = errors.New("Get returned a writable actor during close")
			}
		}
		getDone <- err
	}()
	select {
	case err := <-getDone:
		t.Fatalf("Get completed before close committed: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if err := <-closeDone; err != nil {
		t.Fatal(err)
	}
	if err := <-getDone; err != nil {
		t.Fatal(err)
	}
}

// TestHarnessInitiatedTurnIsTracked covers work the harness starts by itself —
// a background task completing and waking the agent without a prompt. The
// adapter opens a turn for it; the actor must track that turn like any other:
// the phase moves to turn, prompts are refused while it runs, and the phase
// returns to idle when it finishes.
func TestHarnessInitiatedTurnIsTracked(t *testing.T) {
	actor, fa, st := newTestActor(t)
	ctx := context.Background()

	// The harness resumes work on its own: turn.started with no prompt.
	fa.thread().emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "harness-turn"}))
	fa.thread().emit(proto.Emit(proto.MessageChunk, proto.MessageChunkPayload{
		TurnID: "harness-turn", Role: "agent", Kind: "text", BlockID: "b1", Delta: "The web",
	}))

	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && state.Phase == "turn"
	})

	// The turn is real: a prompt while it runs waits behind it rather than
	// starting a second one.
	if res, err := actor.Prompt(ctx, "hello", nil, proto.OriginHuman); err != nil || !res.Queued() {
		t.Fatalf("prompt during harness-initiated turn = %+v, %v; want queued", res, err)
	}

	// The store's phase follows too, so the thread list agrees.
	meta, err := st.Thread(ctx, actor.ID)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Phase != "turn" {
		t.Fatalf("stored phase = %q, want turn", meta.Phase)
	}

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: "harness-turn", StopReason: proto.StopEndTurn,
	}))
	// The harness's turn ending releases the queued prompt as a turn of its own.
	if in := <-fa.thread().prompts; in.Text != "hello" {
		t.Fatalf("queued prompt after harness-initiated turn = %+v", in)
	}
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && state.Phase == "turn" && len(state.Turns) == 2 && state.Turns[0].Done && len(state.Queued) == 0
	})
}

// A harness that dies mid-turn used to leave the turn open in the log. The
// only other thing that leaves a turn open is a server restart, so every
// screen downstream — and the automatic recovery that follows one — described
// the death as a restart and offered to resume work that no restart had
// interrupted. The most common cause by far is an expired login, where the
// harness exits within a second of being asked to work.
func TestHarnessDeathClosesItsTurnRatherThanLookingLikeARestart(t *testing.T) {
	actor, fa, st := newTestActor(t)
	ctx := context.Background()

	res, err := actor.Prompt(ctx, "do the thing", nil, proto.OriginHuman)
	turnID := res.TurnID
	if err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts

	// The harness dies without ever reporting a result: its event stream ends.
	_ = fa.thread().Close()

	waitFor(t, func() bool {
		state, _, err := loadState(ctx, st, actor.ID)
		return err == nil && len(state.Turns) > 0 && state.Turns[len(state.Turns)-1].Done
	})

	state, _, err := loadState(ctx, st, actor.ID)
	if err != nil {
		t.Fatal(err)
	}
	last := state.Turns[len(state.Turns)-1]
	if last.ID != turnID {
		t.Fatalf("closed turn = %s, want %s", last.ID, turnID)
	}
	if last.StopReason != proto.StopError {
		t.Fatalf("stop reason = %q, want error", last.StopReason)
	}
	if strings.Contains(last.Error, "restart") {
		t.Fatalf("a harness death was described as a restart: %q", last.Error)
	}
	if last.Error == "" {
		t.Fatal("the turn was closed without saying why")
	}

	// The thread row must not claim work is still in flight either; that is
	// what makes the next start treat it as an interrupted turn and resume it.
	// The row is written when the actor shuts down, a moment after the closing
	// event reaches the log, so it is waited for rather than read once.
	waitFor(t, func() bool {
		metas, err := st.ListThreads(ctx)
		if err != nil {
			return false
		}
		for _, m := range metas {
			if m.ID == actor.ID {
				return m.Phase != "turn"
			}
		}
		return false
	})
}

// An adapter that refuses a prompt because the harness needs a login has
// already worked out what kind of failure this is. Recording the wording and
// throwing the classification away leaves the turn indistinguishable from a
// crash, which is what gets offered a continue button that cannot help.
func TestARefusedPromptKeepsTheAdapterSClassification(t *testing.T) {
	actor, fa, st := newTestActor(t)
	ctx := context.Background()

	// Make the thread refuse, the way the Claude bridge does once it has
	// died on a login failure.
	sess := fa.thread()
	sess.mu.Lock()
	sess.refuse = &adapter.FailureError{Kind: proto.FailureAuth, Err: errors.New("claude needs you to sign in again")}
	sess.mu.Unlock()

	if _, err := actor.Prompt(ctx, "do the thing", nil, proto.OriginHuman); err == nil {
		t.Fatal("the refused prompt reported success")
	}

	waitFor(t, func() bool {
		state, _, err := loadState(ctx, st, actor.ID)
		return err == nil && len(state.Turns) > 0 && state.Turns[len(state.Turns)-1].Done
	})

	state, _, err := loadState(ctx, st, actor.ID)
	if err != nil {
		t.Fatal(err)
	}
	last := state.Turns[len(state.Turns)-1]
	if last.Failure != proto.FailureAuth {
		t.Fatalf("failure kind = %q, want %q (error %q)", last.Failure, proto.FailureAuth, last.Error)
	}
}

// A job the harness was running dies with the harness. Leaving it live would
// keep the thread in "background" attention forever, with nothing left to
// finish it.
func TestHarnessDeathInterruptsLiveJobs(t *testing.T) {
	actor, fa, st := newTestActor(t)
	ctx := context.Background()

	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{
		JobID: "j1", ToolCallID: "tu1", Kind: proto.JobAgent, Name: "explore", Status: proto.JobRunning,
	}))
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "j0", Status: proto.JobCompleted}))
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && len(state.Jobs) == 2
	})
	if actor.Attention() != projection.AttentionBackground {
		t.Fatalf("attention with a live job = %q, want background", actor.Attention())
	}

	_ = fa.thread().Close()

	waitFor(t, func() bool {
		state, _, err := loadState(ctx, st, actor.ID)
		return err == nil && !state.LiveJobs().Any()
	})
	state, _, err := loadState(ctx, st, actor.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, j := range state.Jobs {
		switch j.ID {
		case "j1":
			if j.Status != proto.JobInterrupted || j.ToolCallID != "tu1" {
				t.Fatalf("live job after harness death = %+v", j)
			}
		case "j0":
			if j.Status != proto.JobCompleted {
				t.Fatalf("finished job was rewritten: %+v", j)
			}
		}
	}
}

// Extension statuses are the live word of the process that set them. When the
// harness dies they go with it, rather than claiming work that stopped.
func TestHarnessDeathClearsExtensionStatuses(t *testing.T) {
	actor, fa, st := newTestActor(t)
	ctx := context.Background()

	fa.thread().emit(proto.Emit(proto.ExtensionStatus, proto.ExtensionStatusPayload{Key: "a", Text: "watching"}))
	fa.thread().emit(proto.Emit(proto.ExtensionStatus, proto.ExtensionStatusPayload{Key: "b", Text: "turn 3"}))
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && len(state.ExtensionStatuses) == 2
	})

	_ = fa.thread().Close()

	waitFor(t, func() bool {
		state, _, err := loadState(ctx, st, actor.ID)
		return err == nil && len(state.ExtensionStatuses) == 0
	})
}

// Resuming a thread clears the statuses the old process left in the log, but
// not the ones the new process sets as it starts — even though those can be
// waiting before the clear is written.
func TestResumeClearsStaleExtensionStatusesOnly(t *testing.T) {
	for _, path := range []string{"activate", "resume"} {
		t.Run(path, func(t *testing.T) {
			st, err := store.Open(filepath.Join(t.TempDir(), "statuses.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			ctx := context.Background()
			meta := store.ThreadMeta{ID: "th", Cwd: t.TempDir(), Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle"}
			if err := st.CreateThread(ctx, meta); err != nil {
				t.Fatal(err)
			}
			for _, em := range []proto.Emission{
				proto.Emit(proto.ThreadCreated, proto.ThreadCreatedPayload{Cwd: meta.Cwd, Harness: meta.Harness}),
				proto.Emit(proto.ExtensionStatus, proto.ExtensionStatusPayload{Key: "gone", Text: "old"}),
				proto.Emit(proto.ExtensionStatus, proto.ExtensionStatusPayload{Key: "kept", Text: "old"}),
			} {
				if _, err := st.Append(ctx, meta.ID, em); err != nil {
					t.Fatal(err)
				}
			}
			fa := &fakeAdapter{startup: []proto.Emission{
				proto.Emit(proto.ExtensionStatus, proto.ExtensionStatusPayload{Key: "kept", Text: "new"}),
			}}

			var actor *Actor
			if path == "activate" {
				mgr := newManager(st, func(string, ...any) {}, fa)
				defer mgr.Shutdown()
				if actor, err = mgr.Get(ctx, meta.ID); err != nil {
					t.Fatal(err)
				}
			} else {
				if actor, err = Resume(ctx, st, fa, meta, nil, func(string, ...any) {}); err != nil {
					t.Fatal(err)
				}
				defer actor.Dispose("test")
			}

			want := []projection.ExtensionStatus{{Key: "kept", Text: "new"}}
			waitFor(t, func() bool {
				state, _, err := loadState(ctx, st, meta.ID)
				return err == nil && len(state.ExtensionStatuses) == 1 && state.ExtensionStatuses[0] == want[0]
			})
		})
	}
}

// JobOutput reads the file the harness named, in bounded chunks, and reports
// done only once the job has finished and the read reached the end.
func TestJobOutputReadsInChunks(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	path := filepath.Join(t.TempDir(), "job.out")
	if err := os.WriteFile(path, []byte("hello world"), 0o644); err != nil {
		t.Fatal(err)
	}
	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "sh", Kind: proto.JobShell, OutputFile: path}))
	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "nofile", Kind: proto.JobShell}))
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && len(state.Jobs) == 2
	})

	out, err := actor.JobOutput(ctx, "sh", 0)
	if err != nil || out.Text != "hello world" || out.Offset != 11 || out.Done || out.Status != proto.JobRunning {
		t.Fatalf("running read = %+v %v", out, err)
	}
	// A shell says nothing in the log while it writes; its file growing is
	// the sign of life.
	wrote := time.Now().Add(time.Hour)
	if err := os.Chtimes(path, wrote, wrote); err != nil {
		t.Fatal(err)
	}
	if out, err := actor.JobOutput(ctx, "sh", 0); err != nil || out.LastActivityAt != wrote.UnixMilli() {
		t.Fatalf("last activity = %d, want the output's last write %d", out.LastActivityAt, wrote.UnixMilli())
	}
	// A negative offset reads the file's tail, and the offset it hands back
	// is the end, to poll on from. A tail longer than the file is the file.
	if out, err := actor.JobOutput(ctx, "sh", -5); err != nil || out.Text != "world" || out.Offset != 11 {
		t.Fatalf("tail read = %+v %v, want world to 11", out, err)
	}
	if out, err := actor.JobOutput(ctx, "sh", -100); err != nil || out.Text != "hello world" || out.Offset != 11 {
		t.Fatalf("long tail read = %+v %v, want the whole file", out, err)
	}
	if _, err := actor.JobOutput(ctx, "nofile", 0); err == nil {
		t.Fatal("a job with no output file was readable")
	}
	if _, err := actor.JobOutput(ctx, "missing", 0); err == nil {
		t.Fatal("an unknown job was readable")
	}

	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "sh", Status: proto.JobFailed}))
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && proto.JobDone(state.Jobs[0].Status)
	})
	out, err = actor.JobOutput(ctx, "sh", out.Offset)
	if err != nil || out.Text != "" || out.Offset != 11 || !out.Done || out.Status != proto.JobFailed || out.FinishedAt == 0 {
		t.Fatalf("finished read = %+v %v", out, err)
	}
}

// A shell that only writes its file is busy, not quiet: the snapshot and
// the work payload both read its activity off the file's last write, while
// it runs. A finished job keeps the time it ended on.
func TestWireStateReadsShellActivityOffItsFile(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	dir := t.TempDir()
	live, done := filepath.Join(dir, "live.out"), filepath.Join(dir, "done.out")
	wrote := time.Now().Add(time.Hour)
	for _, p := range []string{live, done} {
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, wrote, wrote); err != nil {
			t.Fatal(err)
		}
	}
	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "live", Kind: proto.JobShell, OutputFile: live}))
	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "done", Kind: proto.JobShell, OutputFile: done}))
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "done", Status: proto.JobCompleted}))
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		return err == nil && len(state.Jobs) == 2 && proto.JobDone(state.Jobs[1].Status)
	})

	activity := func(jobs []projection.Job) map[string]int64 {
		out := map[string]int64{}
		for _, j := range jobs {
			out[j.ID] = j.LastActivityAt
		}
		return out
	}
	state, err := actor.WireState(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	work, err := actor.WorkNow(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]map[string]int64{"snapshot": activity(state.Jobs), "work": activity(work.Jobs)} {
		if got["live"] != wrote.UnixMilli() {
			t.Fatalf("%s: live activity = %d, want the file's last write %d", name, got["live"], wrote.UnixMilli())
		}
		if got["done"] >= wrote.UnixMilli() {
			t.Fatalf("%s: finished activity = %d, want its own, before the file's write", name, got["done"])
		}
	}
}

// A shell with no output file (a Codex background terminal, a long Pi
// shell) reads as its call's text, whole each time: the live tail while it
// runs, the output once it is done.
func TestJobOutputWithoutAFileIsItsCallsText(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	fa.thread().emit(proto.Emit(proto.ToolCallStarted, proto.ToolCallStartedPayload{ToolCallID: "cmd", Title: "npm run dev", Status: "running"}))
	fa.thread().emit(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "term", ToolCallID: "cmd", Kind: proto.JobShell, Status: proto.JobRunning}))
	fa.thread().emit(proto.Emit(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: "cmd", OutputDelta: "listening on 3000\n"}))
	waitFor(t, func() bool {
		s, err := actor.State(ctx)
		return err == nil && len(s.Jobs) == 1 && len(s.Items) > 0 && s.Items[len(s.Items)-1].Tail != ""
	})
	out, err := actor.JobOutput(ctx, "term", 99)
	if err != nil || !out.Replace || out.Text != "listening on 3000\n" || out.Offset != 0 || out.Done {
		t.Fatalf("running read = %+v %v; want the tail, whole", out, err)
	}

	fa.thread().emit(proto.Emit(proto.ToolCallUpdated, proto.ToolCallUpdatedPayload{ToolCallID: "cmd", Status: "completed",
		Content: []proto.ToolContent{{Type: "text", Text: "listening on 3000\nbye\n"}}}))
	fa.thread().emit(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "term", Status: proto.JobCompleted}))
	waitFor(t, func() bool {
		s, err := actor.State(ctx)
		return err == nil && proto.JobDone(s.Jobs[0].Status)
	})
	out, err = actor.JobOutput(ctx, "term", 0)
	if err != nil || !out.Replace || out.Text != "listening on 3000\nbye\n" || !out.Done || out.Status != proto.JobCompleted {
		t.Fatalf("finished read = %+v %v; want the call's output", out, err)
	}
}

// TestPromptQueuesBehindRunningTurn: a prompt sent mid-turn is not refused. It
// waits in the log, shows in the projection, and starts its own turn — with
// its own prompt item — the moment the running turn ends.
func TestPromptQueuesBehindRunningTurn(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	first, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	if err != nil || first.Queued() {
		t.Fatalf("first prompt = %+v, %v", first, err)
	}
	<-fa.thread().prompts

	second, err := actor.Prompt(ctx, "second", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/tmp/x.png"}}, proto.OriginHuman)
	if err != nil || !second.Queued() {
		t.Fatalf("second prompt = %+v, %v; want queued", second, err)
	}
	state, _ := actor.State(ctx)
	if len(state.Queued) != 1 || state.Queued[0].QueueID != second.QueueID || state.Queued[0].Prompt != "second" || len(state.Turns) != 1 {
		t.Fatalf("queued state = %+v", state.Queued)
	}

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	in := <-fa.thread().prompts
	if in.Text != "second" || len(in.Images) != 1 || in.TurnID == "" || in.TurnID == first.TurnID {
		t.Fatalf("dispatched prompt = %+v", in)
	}
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return len(next.Queued) == 0 && len(next.Turns) == 2 && next.Turns[1].Prompt == "second" && next.Phase == "turn"
	})
}

// TestDequeuePromptTakesItBack: a queued prompt can be removed before it runs,
// and removing it twice is an error rather than a silent no-op.
func TestDequeuePromptTakesItBack(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	queued, _ := actor.Prompt(ctx, "later", nil, proto.OriginHuman)
	if err := actor.DequeuePrompt(ctx, queued.QueueID); err != nil {
		t.Fatal(err)
	}
	if err := actor.DequeuePrompt(ctx, queued.QueueID); !errors.Is(err, ErrNotQueued) {
		t.Fatalf("second dequeue err = %v, want ErrNotQueued", err)
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "idle"
	})
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("removed prompt still ran: %+v", in)
	default:
	}
	state, _ := actor.State(ctx)
	if len(state.Queued) != 0 || len(state.Turns) != 1 {
		t.Fatalf("state after dequeue = %+v", state)
	}
}

// TestCancelDropsQueuedPrompts: interrupting a turn must not let the next
// queued prompt start the instant the interrupt lands.
func TestCancelDropsQueuedPrompts(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	if _, err := actor.Prompt(ctx, "later", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	if err := actor.Cancel(ctx); err != nil {
		t.Fatal(err)
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopCancelled}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "idle"
	})
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("cancelled queue still ran: %+v", in)
	default:
	}
	if state, _ := actor.State(ctx); len(state.Queued) != 0 {
		t.Fatalf("queue survived cancel: %+v", state.Queued)
	}
}

// TestQueuedPromptWaitsForRestartRecovery: a restart mid-turn resumes the
// interrupted work first. A prompt queued behind that work is held: it does
// not run after the continuation until a human resumes the queue, and a
// prompt queued behind it waits with it.
func TestQueuedPromptWaitsForRestartRecovery(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{})
	ctx := context.Background()
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || !s.Queued[0].Held {
		t.Fatalf("queue after restart = %+v, want the queued prompt held", s.Queued)
	}

	behind, err := r.actor.Prompt(ctx, "behind", nil, proto.OriginHuman)
	if err != nil || !behind.Queued() {
		t.Fatalf("prompt during the continuation = %+v, %v", behind, err)
	}
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: r.continuation, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		s, _ := r.actor.State(ctx)
		return s.Phase == "idle"
	})
	noPrompt(t, r.fa.thread().prompts, 50*time.Millisecond)
	s, _ := r.actor.State(ctx)
	if len(s.Queued) != 2 || !s.Queued[0].Held || !s.Queued[1].Held {
		t.Fatalf("queue after the continuation = %+v, want both held", s.Queued)
	}

	if err := r.actor.ResumeQueue(ctx); err != nil {
		t.Fatal(err)
	}
	next := nextInput(t, r.fa.thread())
	if next.Text != "after" {
		t.Fatalf("prompt after resume = %q, want the head of the queue", next.Text)
	}
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: next.TurnID, StopReason: proto.StopEndTurn}))
	if last := nextInput(t, r.fa.thread()); last.Text != "behind" {
		t.Fatalf("prompt after the head = %q, want the one queued behind it", last.Text)
	}
}

// TestNewMessageReleasesHeldQueue: a human sending a message into an idle
// thread is a human paying attention. Their message runs, and the held queue
// runs after it.
func TestNewMessageReleasesHeldQueue(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{})
	ctx := context.Background()
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: r.continuation, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		s, _ := r.actor.State(ctx)
		return s.Phase == "idle"
	})

	fresh, err := r.actor.Prompt(ctx, "fresh", nil, proto.OriginHuman)
	if err != nil || fresh.Queued() {
		t.Fatalf("prompt into an idle thread = %+v, %v", fresh, err)
	}
	if in := nextInput(t, r.fa.thread()); in.Text != "fresh" {
		t.Fatalf("first prompt = %q, want the new message", in.Text)
	}
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || s.Queued[0].Held {
		t.Fatalf("queue after a new message = %+v, want it released", s.Queued)
	}
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: fresh.TurnID, StopReason: proto.StopEndTurn}))
	if in := nextInput(t, r.fa.thread()); in.Text != "after" {
		t.Fatalf("prompt after the new message = %q, want the released queue", in.Text)
	}
}

// TestSendQueuedPromptStartsTurnWhenIdle: sending a held prompt now starts
// its turn, takes it out of the queue, and lets the rest of the queue run
// behind it.
func TestSendQueuedPromptStartsTurnWhenIdle(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{})
	ctx := context.Background()
	behind, _ := r.actor.Prompt(ctx, "behind", nil, proto.OriginHuman)
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: r.continuation, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		s, _ := r.actor.State(ctx)
		return s.Phase == "idle"
	})

	res, err := r.actor.SendQueuedPrompt(ctx, behind.QueueID)
	if err != nil || res.TurnID == "" {
		t.Fatalf("send now = %+v, %v; want a turn", res, err)
	}
	if in := nextInput(t, r.fa.thread()); in.Text != "behind" || in.TurnID != res.TurnID {
		t.Fatalf("sent prompt = %+v", in)
	}
	s, _ := r.actor.State(ctx)
	if len(s.Queued) != 1 || s.Queued[0].Prompt != "after" || s.Queued[0].Held {
		t.Fatalf("queue after send now = %+v, want the other entry, released", s.Queued)
	}
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: res.TurnID, StopReason: proto.StopEndTurn}))
	if in := nextInput(t, r.fa.thread()); in.Text != "after" {
		t.Fatalf("prompt after send now = %q", in.Text)
	}
}

// restarted is a thread brought back by a restart that caught it mid-turn
// with "after" queued: the continuation is running and the queue is held.
type restarted struct {
	actor        *Actor
	fa           *fakeAdapter
	continuation string
}

func restartWithQueue(t *testing.T, fa *fakeAdapter) restarted {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "queued.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(context.Background(), "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	if _, err := actor.Prompt(context.Background(), "start", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	if res, err := actor.PromptWith(context.Background(), "after", nil, proto.DeliveryQueue, proto.OriginHuman, ""); err != nil || !res.Queued() {
		t.Fatalf("queued prompt = %+v, %v", res, err)
	}
	id := actor.ID
	mgr.Shutdown()

	m := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(m.Shutdown)
	a, err := m.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	first := nextInput(t, fa.thread())
	if first.Text != restartPrompt {
		t.Fatalf("first prompt after restart = %q, want the continuation", first.Text)
	}
	return restarted{actor: a, fa: fa, continuation: first.TurnID}
}

func nextInput(t *testing.T, s *fakeThread) adapter.PromptInput {
	t.Helper()
	select {
	case in := <-s.prompts:
		return in
	case <-time.After(5 * time.Second):
		t.Fatal("no prompt reached the harness within 5s")
		return adapter.PromptInput{}
	}
}

// TestQueuedImagesGetTheirPathBack: the log never carries an image's host
// path, so a queued prompt's images come back without one. Dispatch asks the
// attachment store for it again rather than sending the harness a blank.
func TestQueuedImagesGetTheirPathBack(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()
	actor.mu.Lock()
	actor.imagePath = func(threadID, id string) (string, error) {
		if threadID != actor.ID || id != "img" {
			return "", errors.New("unknown image")
		}
		return "/stored/img.png", nil
	}
	actor.mu.Unlock()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	if _, err := actor.Prompt(ctx, "look", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/upload/img.png"}}, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	in := <-fa.thread().prompts
	if len(in.Images) != 1 || in.Images[0].Path != "/stored/img.png" || in.Images[0].ID != "img" {
		t.Fatalf("dispatched images = %+v, want the stored path restored", in.Images)
	}
}

// TestPromptSteersIntoRunningTurn: with a harness that takes messages
// mid-turn, a prompt sent while a turn runs is handed over at once, shown as
// sent, and joins the running turn's transcript once the harness reads it.
// It is never started again by the actor.
func TestPromptSteersIntoRunningTurn(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	if err != nil || first.Queued() {
		t.Fatalf("first prompt = %+v, %v", first, err)
	}
	<-fa.thread().prompts

	second, err := actor.Prompt(ctx, "second", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/tmp/x.png"}}, proto.OriginHuman)
	if err != nil || !second.Queued() {
		t.Fatalf("second prompt = %+v, %v; want queued", second, err)
	}
	in := <-fa.thread().prompts
	if in.QueueID != second.QueueID || in.TurnID != "" || in.Text != "second" || len(in.Images) != 1 {
		t.Fatalf("steered prompt = %+v", in)
	}
	state, _ := actor.State(ctx)
	if len(state.Queued) != 1 || !state.Queued[0].Sent {
		t.Fatalf("queued state = %+v, want one sent entry", state.Queued)
	}
	if err := actor.DequeuePrompt(ctx, second.QueueID); !errors.Is(err, ErrAlreadySent) {
		t.Fatalf("dequeue of a sent prompt err = %v, want ErrAlreadySent", err)
	}

	fa.thread().emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: second.QueueID, TurnID: first.TurnID}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return len(next.Queued) == 0
	})
	state, _ = actor.State(ctx)
	var found bool
	for _, it := range state.Items {
		if it.ID == "prompt:"+second.QueueID {
			found = it.Role == "user" && it.Text == "second" && it.TurnID == first.TurnID && len(it.Images) == 1
		}
	}
	if !found || len(state.Turns) != 1 {
		t.Fatalf("injected prompt not in the turn: items=%+v turns=%d", state.Items, len(state.Turns))
	}

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "idle"
	})
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("a prompt the harness already read was started again: %+v", in)
	default:
	}
}

// TestHarnessStartsTurnFromHeldPrompt: a sent prompt the turn ends before
// reading is the harness's to run. The turn it starts names the queue entry,
// which takes it out of the queue; the actor does not start it a second time.
func TestHarnessStartsTurnFromHeldPrompt(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	second, _ := actor.Prompt(ctx, "second", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/tmp/x.png"}}, proto.OriginHuman)
	<-fa.thread().prompts

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "idle"
	})
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("held prompt was dispatched by the actor: %+v", in)
	default:
	}

	fa.thread().emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "harness-turn", Prompt: "second", QueueID: second.QueueID}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "turn" && len(next.Queued) == 0
	})
	state, _ := actor.State(ctx)
	if len(state.Turns) != 2 || state.Turns[1].Prompt != "second" || len(state.Turns[1].Images) != 1 {
		t.Fatalf("turn from held prompt = %+v", state.Turns)
	}
	if err := actor.Cancel(ctx); err != nil {
		t.Fatal(err)
	}
}

// TestCancelDiscardsSentPrompts: stop means stop, for a prompt the harness
// holds as much as for one waiting on the server.
func TestCancelDiscardsSentPrompts(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	if _, err := actor.Prompt(ctx, "later", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	if err := actor.Cancel(ctx); err != nil {
		t.Fatal(err)
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopCancelled}))
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return next.Phase == "idle"
	})
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("cancelled prompt still ran: %+v", in)
	default:
	}
	if state, _ := actor.State(ctx); len(state.Queued) != 0 {
		t.Fatalf("queue survived cancel: %+v", state.Queued)
	}
}

// TestSteerRefusedFallsBackToQueue: a harness that will not take the prompt
// now still gets it the old way, once idle.
func TestSteerRefusedFallsBackToQueue(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true, steerRefuse: errors.New("pipe closed")})
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	<-fa.thread().prompts
	second, _ := actor.Prompt(ctx, "second", nil, proto.OriginHuman)
	state, _ := actor.State(ctx)
	if len(state.Queued) != 1 || state.Queued[0].Sent {
		t.Fatalf("queued state = %+v, want one unsent entry", state.Queued)
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	in := <-fa.thread().prompts
	if in.Text != "second" || in.TurnID == "" || in.QueueID != "" {
		t.Fatalf("dispatched prompt = %+v", in)
	}
	waitFor(t, func() bool {
		next, _ := actor.State(ctx)
		return len(next.Queued) == 0 && len(next.Turns) == 2 && next.Turns[1].Prompt == "second"
	})
	_ = second
}

// A harness that withdraws a request cancels the adapter's ctx. The request is
// resolved as cancelled in the log, so no presenter is left with a card the
// harness has stopped waiting on.
func TestWithdrawnRequestIsResolvedCancelled(t *testing.T) {
	for _, kind := range []string{"permission", "elicitation"} {
		t.Run(kind, func(t *testing.T) {
			actor, fa, _ := newTestActor(t)
			host := fa.thread().host
			ctx, withdraw := context.WithCancel(context.Background())
			returned := make(chan error, 1)
			go func() {
				var err error
				if kind == "permission" {
					var out adapter.PermissionOutcome
					out, err = host.RequestPermission(ctx, adapter.PermissionRequest{TurnID: "t1", Title: "rm -rf /"})
					if out.Outcome != proto.OutcomeCancelled {
						t.Errorf("outcome = %q, want cancelled", out.Outcome)
					}
				} else {
					var out adapter.ElicitationResult
					out, err = host.Elicit(ctx, adapter.ElicitationRequest{TurnID: "t1", Prompt: "which?"})
					if out.Action != "cancel" {
						t.Errorf("action = %q, want cancel", out.Action)
					}
				}
				returned <- err
			}()
			waitFor(t, func() bool {
				st, err := actor.State(context.Background())
				return err == nil && len(st.Pending)+len(st.Elicitations) == 1
			})

			withdraw()
			select {
			case err := <-returned:
				if err != context.Canceled {
					t.Fatalf("asker returned %v, want context.Canceled", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("asker was not released by its ctx")
			}
			waitFor(t, func() bool {
				st, err := actor.State(context.Background())
				return err == nil && len(st.Pending)+len(st.Elicitations) == 0 && st.Attention() == projection.AttentionNeedsPrompt
			})

			evs, _ := actor.store.ReadEvents(context.Background(), actor.ID, 0, 10000)
			for _, ev := range evs {
				switch ev.Type {
				case proto.PermissionResolved:
					var p proto.PermissionResolvedPayload
					_ = json.Unmarshal(ev.Payload, &p)
					if p.Outcome != proto.OutcomeCancelled {
						t.Fatalf("resolved outcome = %q, want cancelled", p.Outcome)
					}
					return
				case proto.ElicitationResolved:
					var p proto.ElicitationResolvedPayload
					_ = json.Unmarshal(ev.Payload, &p)
					if p.Action != "cancel" {
						t.Fatalf("resolved action = %q, want cancel", p.Action)
					}
					return
				}
			}
			t.Fatal("no resolution was appended for the withdrawn request")
		})
	}
}

// A failed turn goes idle like a finished one, so the thread list says which
// it was: the failure reaches the list with a broadcast, and the next turn
// clears it.
func TestListReportsTheFailedTurn(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(func() { mgr.Shutdown() })
	ctx := context.Background()
	actor, err := mgr.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	listed := func() store.ThreadMeta {
		t.Helper()
		metas, err := mgr.List(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range metas {
			if m.ID == actor.ID {
				return m
			}
		}
		t.Fatalf("thread %s is not in the list", actor.ID)
		return store.ThreadMeta{}
	}
	sub, ch := mgr.SubscribeList()
	defer mgr.UnsubscribeList(sub)
	drain := func() {
		select {
		case <-ch:
		default:
		}
	}

	sess := fa.thread()
	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "go"}))
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { s, _ := actor.State(ctx); return len(s.Turns) == 1 && s.Turns[0].Done })
	if m := listed(); m.TurnFailed || m.Attention != projection.AttentionNeedsPrompt {
		t.Fatalf("after a clean turn: attention %q, turnFailed %v", m.Attention, m.TurnFailed)
	}

	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Prompt: "again"}))
	waitFor(t, func() bool { return listed().Attention == projection.AttentionWorking })
	drain()
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t2", StopReason: proto.StopError, Error: "boom"}))
	waitFor(t, func() bool { return actor.TurnFailed() })
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal("the failed turn never reached the list broadcast")
	}
	if m := listed(); !m.TurnFailed || m.Attention != projection.AttentionNeedsPrompt {
		t.Fatalf("after a failed turn: attention %q, turnFailed %v", m.Attention, m.TurnFailed)
	}

	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t3", Prompt: "retry"}))
	waitFor(t, func() bool { return listed().Attention == projection.AttentionWorking })
	if listed().TurnFailed {
		t.Fatal("a new turn after the failed one still lists it as failed")
	}
}

// A second approval asked, or the first answered with another still queued,
// leaves attention at needs_permission; the list hears of it all the same, so
// a parent showing its child's request reads the child again.
func TestListHearsOfARequestThatLeavesAttentionPut(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(func() { mgr.Shutdown() })
	ctx := context.Background()
	actor, err := mgr.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	sub, ch := mgr.SubscribeList()
	defer mgr.UnsubscribeList(sub)
	pending := func() int { s, _ := actor.State(ctx); return len(s.Pending) }
	drain := func() {
		select {
		case <-ch:
		default:
		}
	}
	heard := func(what string) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(2 * time.Second):
			t.Fatalf("%s never reached the list broadcast", what)
		}
	}
	ask := func(id string) {
		sess := fa.thread()
		sess.emit(proto.Emit(proto.PermissionRequested, proto.PermissionRequestedPayload{RequestID: id, TurnID: "t1", ToolName: "Bash", Title: id}))
	}

	sess := fa.thread()
	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Prompt: "go"}))
	ask("p1")
	waitFor(t, func() bool { return pending() == 1 && actor.Attention() == projection.AttentionNeedsPermission })
	drain()

	ask("p2")
	waitFor(t, func() bool { return pending() == 2 })
	heard("a second approval")

	sess.emit(proto.Emit(proto.PermissionResolved, proto.PermissionResolvedPayload{RequestID: "p1", Outcome: "allow_once"}))
	waitFor(t, func() bool { return pending() == 1 })
	heard("an approval answered with another queued")
	if got := actor.Attention(); got != projection.AttentionNeedsPermission {
		t.Fatalf("attention %q, want it to stay %q", got, projection.AttentionNeedsPermission)
	}
}

// A turn that ends while a request of its own is pending releases the adapter
// waiting on it, even when the harness never said it withdrew the request.
func TestTurnFinishedReleasesItsPendingRequest(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	sess := fa.thread()
	sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1"}))

	outcomes := make(chan adapter.PermissionOutcome, 1)
	go func() {
		out, _ := sess.host.RequestPermission(context.Background(), adapter.PermissionRequest{TurnID: "t1", Title: "rm -rf /"})
		outcomes <- out
	}()
	waitFor(t, func() bool {
		st, err := actor.State(context.Background())
		return err == nil && st.Attention() == projection.AttentionNeedsPermission
	})

	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopCancelled}))
	select {
	case out := <-outcomes:
		if out.Outcome != proto.OutcomeCancelled {
			t.Fatalf("outcome = %q, want cancelled", out.Outcome)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the asker outlived its turn")
	}
	st, _ := actor.State(context.Background())
	if got := st.Attention(); got != projection.AttentionNeedsPrompt {
		t.Fatalf("attention = %q, want %q", got, projection.AttentionNeedsPrompt)
	}
}

// An ask that reaches the actor after its turn's finish is answered cancelled
// and never recorded: the finish that would have settled it has been folded
// already, so a card raised now would stay up for ever.
func TestAskAfterItsTurnFinishedIsCancelled(t *testing.T) {
	for _, kind := range []string{"permission", "elicitation"} {
		t.Run(kind, func(t *testing.T) {
			actor, fa, _ := newTestActor(t)
			sess := fa.thread()
			sess.emit(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1"}))
			sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopCancelled}))
			waitFor(t, func() bool {
				st, err := actor.State(context.Background())
				return err == nil && len(st.Turns) == 1 && st.Turns[0].Done
			})

			if kind == "permission" {
				out, err := sess.host.RequestPermission(context.Background(), adapter.PermissionRequest{TurnID: "t1", Title: "rm -rf /"})
				if err != nil || out.Outcome != proto.OutcomeCancelled {
					t.Fatalf("outcome = %q, %v; want cancelled", out.Outcome, err)
				}
			} else {
				out, err := sess.host.Elicit(context.Background(), adapter.ElicitationRequest{TurnID: "t1", Prompt: "which?"})
				if err != nil || out.Action != "cancel" {
					t.Fatalf("action = %q, %v; want cancel", out.Action, err)
				}
			}
			st, _ := actor.State(context.Background())
			if len(st.Pending)+len(st.Elicitations) != 0 {
				t.Fatalf("a late ask was recorded: pending=%+v elicitations=%+v", st.Pending, st.Elicitations)
			}
			if got := st.Attention(); got != projection.AttentionNeedsPrompt {
				t.Fatalf("attention = %q, want %q", got, projection.AttentionNeedsPrompt)
			}
		})
	}
}

// TestEditQueuedPrompt: a waiting prompt can be reworded before it runs.
// Leaving the attachments out keeps them; giving a set replaces it. An edit
// that would leave nothing to send, or reaches a prompt that is gone, is
// refused, and the edited text is what the harness gets.
func TestEditQueuedPrompt(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	queued, err := actor.Prompt(ctx, "later", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/tmp/x.png"}}, proto.OriginHuman)
	if err != nil || !queued.Queued() {
		t.Fatalf("queued = %+v, %v", queued, err)
	}

	if err := actor.EditQueuedPrompt(ctx, queued.QueueID, "later, reworded", nil); err != nil {
		t.Fatal(err)
	}
	s, _ := actor.State(ctx)
	if q := s.Queued[0]; q.Prompt != "later, reworded" || len(q.Images) != 1 || q.Images[0].ID != "img" {
		t.Fatalf("after a text edit = %+v, want the attachment kept", q)
	}

	none := []proto.PromptImage{}
	if err := actor.EditQueuedPrompt(ctx, queued.QueueID, "  ", &none); !errors.Is(err, ErrEmptyPrompt) {
		t.Fatalf("edit to nothing err = %v, want ErrEmptyPrompt", err)
	}
	if err := actor.EditQueuedPrompt(ctx, queued.QueueID, "", nil); err != nil {
		t.Fatalf("clearing the text of a prompt with an attachment: %v", err)
	}
	replaced := []proto.PromptImage{{ID: "other", MediaType: "image/png", Path: "/tmp/y.png"}}
	if err := actor.EditQueuedPrompt(ctx, queued.QueueID, "look at this", &replaced); err != nil {
		t.Fatal(err)
	}
	s, _ = actor.State(ctx)
	if q := s.Queued[0]; q.Prompt != "look at this" || len(q.Images) != 1 || q.Images[0].ID != "other" {
		t.Fatalf("after replacing attachments = %+v", q)
	}
	if err := actor.EditQueuedPrompt(ctx, "gone", "x", nil); !errors.Is(err, ErrNotQueued) {
		t.Fatalf("edit of an unknown prompt err = %v, want ErrNotQueued", err)
	}

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	if in := nextInput(t, fa.thread()); in.Text != "look at this" || len(in.Images) != 1 || in.Images[0].ID != "other" {
		t.Fatalf("dispatched = %+v, want the edited prompt", in)
	}
	if err := actor.EditQueuedPrompt(ctx, queued.QueueID, "too late", nil); !errors.Is(err, ErrNotQueued) {
		t.Fatalf("edit of a started prompt err = %v, want ErrNotQueued", err)
	}
}

// TestEditRefusesSentPrompt: once the harness holds a prompt, rewording it
// on the server would change nothing the model reads.
func TestEditRefusesSentPrompt(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()
	actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	steered, _ := actor.Prompt(ctx, "steered", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	if err := actor.EditQueuedPrompt(ctx, steered.QueueID, "changed", nil); !errors.Is(err, ErrAlreadySent) {
		t.Fatalf("edit of a sent prompt err = %v, want ErrAlreadySent", err)
	}
}

// TestQueueDeliveryDoesNotSteer: on a harness that could take the message
// mid-turn, asking to queue waits for the turn to end; the default steers.
func TestQueueDeliveryDoesNotSteer(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	waiting, err := actor.PromptWith(ctx, "wait", nil, proto.DeliveryQueue, proto.OriginHuman, "")
	if err != nil || !waiting.Queued() {
		t.Fatalf("queued = %+v, %v", waiting, err)
	}
	noPrompt(t, fa.thread().prompts, 50*time.Millisecond)
	steered, _ := actor.PromptWith(ctx, "now", nil, proto.DeliveryDefault, proto.OriginHuman, "")
	if in := nextInput(t, fa.thread()); in.QueueID != steered.QueueID || in.TurnID != "" {
		t.Fatalf("default delivery = %+v, want a steer", in)
	}
	s, _ := actor.State(ctx)
	if len(s.Queued) != 2 || s.Queued[0].Sent || !s.Queued[1].Sent {
		t.Fatalf("queue = %+v, want the queued one unsent and the steered one sent", s.Queued)
	}

	fa.thread().emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: steered.QueueID, TurnID: first.TurnID}))
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	if in := nextInput(t, fa.thread()); in.Text != "wait" || in.TurnID == "" {
		t.Fatalf("after the turn = %+v, want the queued prompt as its own turn", in)
	}
}

// TestSendQueuedPromptSteersWhileBusy: sending a queued prompt now hands it
// to the running turn where it sits, under its own queue id, and it is sent
// once the harness has taken it. A held one the harness takes is no longer
// held.
func TestSendQueuedPromptSteersWhileBusy(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	queued, _ := actor.PromptWith(ctx, "later", []proto.PromptImage{{ID: "img", MediaType: "image/png", Path: "/tmp/x.png"}}, proto.DeliveryQueue, proto.OriginHuman, "")
	behind, _ := actor.PromptWith(ctx, "behind", nil, proto.DeliveryQueue, proto.OriginHuman, "")

	res, err := actor.SendQueuedPrompt(ctx, queued.QueueID)
	if err != nil || res.QueueID != queued.QueueID {
		t.Fatalf("send now = %+v, %v; want the entry's own queue id", res, err)
	}
	if in := nextInput(t, fa.thread()); in.QueueID != queued.QueueID || in.TurnID != "" || in.Text != "later" || len(in.Images) != 1 {
		t.Fatalf("steered = %+v", in)
	}
	s, _ := actor.State(ctx)
	if len(s.Queued) != 2 || s.Queued[0].QueueID != queued.QueueID || !s.Queued[0].Sent || len(s.Queued[0].Images) != 1 || s.Queued[1].QueueID != behind.QueueID || s.Queued[1].Sent {
		t.Fatalf("queue after send now = %+v, want the entry sent where it was", s.Queued)
	}
	if _, err := actor.SendQueuedPrompt(ctx, queued.QueueID); !errors.Is(err, ErrAlreadySent) {
		t.Fatalf("sending a sent prompt again err = %v, want ErrAlreadySent", err)
	}
}

// TestSteerPastAHeldQueue: a held prompt steered by hand is the harness's
// once it takes it, and no longer held.
func TestSteerPastAHeldQueue(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{steer: true})
	ctx := context.Background()
	s, _ := r.actor.State(ctx)
	if len(s.Queued) != 1 || !s.Queued[0].Held {
		t.Fatalf("queue after the restart = %+v, want it held", s.Queued)
	}
	held := s.Queued[0].QueueID
	if _, err := r.actor.SendQueuedPrompt(ctx, held); err != nil {
		t.Fatal(err)
	}
	if in := nextInput(t, r.fa.thread()); in.QueueID != held || in.Text != "after" {
		t.Fatalf("steered = %+v", in)
	}
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || !s.Queued[0].Sent || s.Queued[0].Held {
		t.Fatalf("queue after steering the held prompt = %+v, want it sent and not held", s.Queued)
	}
}

// TestRefusedSteerFallsInBehindAHold: a prompt sent mid-turn goes to the
// harness past a held queue, but one the harness refuses joins the queue
// behind the hold, held with it.
func TestRefusedSteerFallsInBehindAHold(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{steer: true, steerRefuse: errors.New("pipe closed")})
	ctx := context.Background()
	res, err := r.actor.Prompt(ctx, "steer me", nil, proto.OriginHuman)
	if err != nil || !res.Queued() {
		t.Fatalf("prompt mid-turn = %+v, %v", res, err)
	}
	s, _ := r.actor.State(ctx)
	if len(s.Queued) != 2 || s.Queued[1].QueueID != res.QueueID || !s.Queued[1].Held || s.Queued[1].Sent {
		t.Fatalf("queue after a refused steer = %+v, want it held behind the hold", s.Queued)
	}
	if _, err := r.actor.SendQueuedPrompt(ctx, res.QueueID); err == nil {
		t.Fatal("a refused steer by hand reported success")
	}
}

func TestSendQueuedPromptKeepsEntryWhenSteerFails(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true, steerRefuse: errors.New("pipe closed")})
	ctx := context.Background()
	actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	queued, _ := actor.Prompt(ctx, "later", nil, proto.OriginHuman)
	if _, err := actor.SendQueuedPrompt(ctx, queued.QueueID); err == nil {
		t.Fatal("a refused steer reported success")
	}
	if s, _ := actor.State(ctx); len(s.Queued) != 1 || s.Queued[0].QueueID != queued.QueueID || s.Queued[0].Sent {
		t.Fatalf("queue after a refused steer = %+v, want the entry untouched", s.Queued)
	}
}

// TestSendQueuedPromptNeedsSteerWhileBusy: a harness that reads messages only
// between turns cannot be handed one now; the prompt keeps its place.
func TestSendQueuedPromptNeedsSteerWhileBusy(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()
	actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	queued, _ := actor.Prompt(ctx, "later", nil, proto.OriginHuman)
	if _, err := actor.SendQueuedPrompt(ctx, queued.QueueID); !errors.Is(err, ErrCannotSteer) {
		t.Fatalf("send now on a non-steering harness err = %v, want ErrCannotSteer", err)
	}
	if s, _ := actor.State(ctx); len(s.Queued) != 1 {
		t.Fatalf("queue = %+v, want the entry kept", s.Queued)
	}
}

// TestFirstMessageRunsWhenProvisioningFinishes: the message that creates a
// thread waits while its workspace is prepared, then runs by itself the
// moment the harness starts. Nobody needs to resume it, and its turn reads as
// running: the end of provisioning comes before it, never on top of it.
func TestFirstMessageRunsWhenProvisioningFinishes(t *testing.T) {
	st, fa, meta := provisioningThread(t)
	ctx := context.Background()
	a := StartPending(st, fa, meta, nil, func(string, ...any) {})
	t.Cleanup(func() { a.Dispose("test done") })
	waitFor(t, func() bool { return a.Head() >= 1 })

	if res, err := a.Prompt(ctx, "first message", nil, proto.OriginHuman); err != nil || !res.Queued() {
		t.Fatalf("prompt while provisioning = %+v, %v", res, err)
	}
	if err := a.Activate(ctx, meta.Cwd, "", "", "", "", workspaceReady(meta)); err != nil {
		t.Fatal(err)
	}
	if in := nextInput(t, fa.thread()); in.Text != "first message" {
		t.Fatalf("prompt after provisioning = %q, want the first message", in.Text)
	}
	waitFor(t, func() bool {
		s, _ := a.State(ctx)
		return len(s.Turns) == 1
	})
	if s, _ := a.State(ctx); s.Phase != "turn" || s.Workspace.Phase != "ready" {
		t.Fatalf("phase = %q, workspace = %q, want the first turn running in a ready workspace", s.Phase, s.Workspace.Phase)
	}
	if stored, _ := st.Thread(ctx, meta.ID); stored.Phase != "turn" {
		t.Fatalf("stored phase = %q, want turn", stored.Phase)
	}
}

func workspaceReady(meta store.ThreadMeta) proto.WorkspaceReadyPayload {
	return proto.WorkspaceReadyPayload{Cwd: meta.Cwd}
}

// TestProvisioningQueueHeldAfterRestart: a restart while a thread is being
// provisioned leaves its first message in the log. Provisioning retried in
// the new process starts the harness fresh, not as a resume, and the message
// is held all the same: it was written before the server went down.
func TestProvisioningQueueHeldAfterRestart(t *testing.T) {
	st, fa, meta := provisioningThread(t)
	ctx := context.Background()
	live := StartPending(st, fa, meta, nil, func(string, ...any) {})
	waitFor(t, func() bool { return live.Head() >= 1 })
	if _, err := live.Prompt(ctx, "first message", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	live.Dispose("server stopped")

	a, err := RestorePending(ctx, st, fa, meta, nil, func(string, ...any) {})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Dispose("test done") })
	if err := a.Activate(ctx, meta.Cwd, "", "", "", "", workspaceReady(meta)); err != nil {
		t.Fatal(err)
	}
	s, _ := a.State(ctx)
	if len(s.Queued) != 1 || !s.Queued[0].Held {
		t.Fatalf("queue after a restarted provision = %+v, want the message held", s.Queued)
	}
	noPrompt(t, fa.thread().prompts, 50*time.Millisecond)

	if err := a.ResumeQueue(ctx); err != nil {
		t.Fatal(err)
	}
	if in := nextInput(t, fa.thread()); in.Text != "first message" {
		t.Fatalf("prompt after resume = %q, want the held message", in.Text)
	}
}

// provisioningThread is a thread row caught mid-provisioning, with no actor.
func provisioningThread(t *testing.T) (*store.Store, *fakeAdapter, store.ThreadMeta) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "pending.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	meta := store.ThreadMeta{ID: "provisioning-1", Cwd: t.TempDir(), Harness: "fake", Phase: "provisioning",
		CreatedAt: proto.NowMillis(), UpdatedAt: proto.NowMillis()}
	if err := st.CreateThread(context.Background(), meta); err != nil {
		t.Fatal(err)
	}
	return st, &fakeAdapter{}, meta
}

// TestRefusedQueuedStartHoldsTheRest: a harness that refuses the head of the
// queue ends it as an errored turn, and holds what is behind it rather than
// spending each on the same refusal, one per command. A human resuming the
// queue sends the rest.
func TestRefusedQueuedStartHoldsTheRest(t *testing.T) {
	actor, fa, _ := newTestActor(t)
	ctx := context.Background()
	first, _ := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	actor.Prompt(ctx, "a", nil, proto.OriginHuman)
	actor.Prompt(ctx, "b", nil, proto.OriginHuman)
	actor.Prompt(ctx, "c", nil, proto.OriginHuman)

	sess := fa.thread()
	sess.mu.Lock()
	sess.refuse = &adapter.FailureError{Kind: proto.FailureAuth, Err: errors.New("claude needs you to sign in again")}
	sess.mu.Unlock()
	sess.emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool {
		s, _ := actor.State(ctx)
		return len(s.Turns) == 2 && s.Turns[1].Done
	})

	// Every state read is a command, and each is followed by a dispatch.
	actor.State(ctx)
	s, _ := actor.State(ctx)
	if len(s.Turns) != 2 || s.Turns[1].Prompt != "a" || s.Turns[1].Failure != proto.FailureAuth {
		t.Fatalf("turns = %+v, want the refused head as the only errored turn", s.Turns)
	}
	if len(s.Queued) != 2 || s.Queued[0].Prompt != "b" || !s.Queued[0].Held || !s.Queued[1].Held {
		t.Fatalf("queue after a refused start = %+v, want the rest held", s.Queued)
	}

	sess.mu.Lock()
	sess.refuse = nil
	sess.mu.Unlock()
	if err := actor.ResumeQueue(ctx); err != nil {
		t.Fatal(err)
	}
	if in := nextInput(t, sess); in.Text != "b" {
		t.Fatalf("prompt after resume = %q, want the next in line", in.Text)
	}
}

// TestSendQueuedPromptWaitsForRestartRecovery: between the harness coming
// back after a restart and the continuation going out, the thread looks
// idle. Sending a queued prompt then would start it ahead of the work the
// server is about to continue, so it is refused.
func TestSendQueuedPromptWaitsForRestartRecovery(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "queued.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{}
	ctx := context.Background()
	mgr := newManager(st, func(string, ...any) {}, fa)
	actor, err := mgr.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })
	actor.Prompt(ctx, "start", nil, proto.OriginHuman)
	nextInput(t, fa.thread())
	queued, err := actor.Prompt(ctx, "after", nil, proto.OriginHuman)
	if err != nil || !queued.Queued() {
		t.Fatalf("queued = %+v, %v", queued, err)
	}
	mgr.Shutdown()

	m := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(m.Shutdown)
	a, err := m.View(ctx, actor.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.ActivateResume(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := a.SendQueuedPrompt(ctx, queued.QueueID); !errors.Is(err, ErrBusy) {
		t.Fatalf("send now before the continuation err = %v, want ErrBusy", err)
	}
	noPrompt(t, fa.thread().prompts, 50*time.Millisecond)
	if s, _ := a.State(ctx); len(s.Queued) != 1 || s.Queued[0].QueueID != queued.QueueID {
		t.Fatalf("queue = %+v, want the entry kept", s.Queued)
	}
}

// idleBehindASettingsChange finishes a restarted thread's continuation, so
// "after" waits held in an idle thread, and starts a mode change the harness
// has yet to answer. Closing the returned channel answers it.
func idleBehindASettingsChange(t *testing.T) (restarted, func()) {
	t.Helper()
	release, asked := make(chan struct{}), make(chan string, 1)
	r := restartWithQueue(t, &fakeAdapter{modeGate: release, modeAsked: asked})
	ctx := context.Background()
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: r.continuation, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { s, _ := r.actor.State(ctx); return s.Phase == "idle" })
	switched := make(chan error, 1)
	go func() { switched <- r.actor.SetMode(ctx, "acceptEdits") }()
	<-asked
	return r, func() {
		close(release)
		if err := <-switched; err != nil {
			t.Fatal(err)
		}
	}
}

// TestPromptBehindASettingsChangeRunsPastAHold: a message sent into an idle,
// held thread while a mode change is on its way is a human starting a run.
// It runs first once the change lands, and lets the holds go.
func TestPromptBehindASettingsChangeRunsPastAHold(t *testing.T) {
	r, answer := idleBehindASettingsChange(t)
	ctx := context.Background()
	if res, err := r.actor.Prompt(ctx, "by hand", nil, proto.OriginHuman); err != nil || !res.Queued() {
		t.Fatalf("prompt behind a mode change = %+v, %v", res, err)
	}
	r.actor.Prompt(ctx, "and another", nil, proto.OriginHuman)
	if s, _ := r.actor.State(ctx); len(s.Queued) != 3 || s.Queued[1].Held || !s.Queued[2].Held {
		t.Fatalf("queue = %+v, want only the first message sent past the hold", s.Queued)
	}
	answer()
	if in := nextInput(t, r.fa.thread()); in.Text != "by hand" {
		t.Fatalf("first to run = %q, want the message sent by hand", in.Text)
	}
	if s, _ := r.actor.State(ctx); len(s.Queued) != 2 || s.Queued[0].Held || s.Queued[1].Held {
		t.Fatalf("queue = %+v, want the rest released behind it", s.Queued)
	}
}

// TestSendNowBehindASettingsChangeStartsThatPrompt: Send now on a prompt
// behind others starts that one once the control call answers, not the head.
func TestSendNowBehindASettingsChangeStartsThatPrompt(t *testing.T) {
	r, answer := idleBehindASettingsChange(t)
	ctx := context.Background()
	behind, err := r.actor.PromptWith(ctx, "behind", nil, proto.DeliveryQueue, proto.OriginHuman, "")
	if err != nil || !behind.Queued() {
		t.Fatalf("queued prompt = %+v, %v", behind, err)
	}
	if res, err := r.actor.SendQueuedPrompt(ctx, behind.QueueID); err != nil || res.QueueID != behind.QueueID {
		t.Fatalf("send now = %+v, %v", res, err)
	}
	head, _ := r.actor.State(ctx)
	if _, err := r.actor.SendQueuedPrompt(ctx, head.Queued[0].QueueID); !errors.Is(err, ErrBusy) {
		t.Fatalf("a second send now = %v, want ErrBusy", err)
	}
	answer()
	if in := nextInput(t, r.fa.thread()); in.Text != "behind" {
		t.Fatalf("send now on %q started %q", "behind", in.Text)
	}
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || s.Queued[0].Held {
		t.Fatalf("queue = %+v, want \"after\" released", s.Queued)
	}
}

// TestHarnessExitDoesNotHoldTheQueue: only a server restart holds the queue.
// A thread whose harness died is brought back by the same server, and what
// was queued runs as it would have.
func TestHarnessExitDoesNotHoldTheQueue(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{}
	m := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(m.Shutdown)
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return a.Head() >= 1 })
	if _, err := a.Prompt(ctx, "busy", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	if res, _ := a.Prompt(ctx, "after", nil, proto.OriginHuman); !res.Queued() {
		t.Fatal("prompt mid-turn was not queued")
	}
	fa.thread().Close()
	waitFor(t, func() bool { _, ok := m.Peek(a.ID); return !ok })
	if _, err := m.Get(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if in := nextInput(t, fa.thread()); in.Text != "after" {
		t.Fatalf("first prompt after the harness came back = %q, want \"after\"", in.Text)
	}
}

// A harness that dies mid-turn takes its actor with it, and the list goes on
// answering from the stored phase. The failure has to survive that: the
// client reads this very edge to tell a failed turn from a finished one.
func TestListKeepsTheFailureAHarnessExitedOn(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{}
	m := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(m.Shutdown)
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return a.Head() >= 1 })
	if _, err := a.Prompt(ctx, "busy", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	fa.thread().Close()
	waitFor(t, func() bool { _, ok := m.Peek(a.ID); return !ok })

	metas, err := m.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(metas) != 1 || metas[0].Attention != projection.AttentionNeedsPrompt || !metas[0].TurnFailed {
		t.Fatalf("list after the harness died mid-turn = %+v, want needs_prompt and the turn failed", metas)
	}
}

// TestContinueReleasesTheHolds: pressing Continue is a human starting a run,
// so what was held for one runs after it.
func TestContinueReleasesTheHolds(t *testing.T) {
	r := restartWithQueue(t, &fakeAdapter{})
	ctx := context.Background()
	r.fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: r.continuation, StopReason: proto.StopError, Error: "boom"}))
	waitFor(t, func() bool { s, _ := r.actor.State(ctx); return s.Phase == "idle" })
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || !s.Queued[0].Held {
		t.Fatalf("setup: queue = %+v, want \"after\" held", s.Queued)
	}
	if _, err := r.actor.Continue(ctx); err != nil {
		t.Fatal(err)
	}
	nextInput(t, r.fa.thread())
	if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || s.Queued[0].Held {
		t.Fatalf("queue after Continue = %+v, want \"after\" released", s.Queued)
	}
}

// TestQueueIntoAnIdleThreadStartsATurn: a client that has yet to hear a turn
// start asks to queue on what it thinks is a busy thread. With nothing
// running there is nothing to wait behind, so the prompt starts a turn.
func TestQueueIntoAnIdleThreadStartsATurn(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	res, err := actor.PromptWith(context.Background(), "go", nil, proto.DeliveryQueue, proto.OriginHuman, "")
	if err != nil || res.TurnID == "" {
		t.Fatalf("queue into an idle thread = %+v, %v, want a turn", res, err)
	}
	if in := nextInput(t, fa.thread()); in.Text != "go" {
		t.Fatalf("harness got %q", in.Text)
	}
}

// The sent message is drawn from turn.started, so viewers have to get it while
// the turn's baseline is still being taken. The harness must not get the
// prompt until that baseline exists, or its first edits land inside the
// picture the turn is measured against.
func TestTurnStartsBeforeItsBaselineAndPromptsAfter(t *testing.T) {
	gate := make(chan struct{})
	asked := make(chan string, 1)
	original := takeBaseline
	takeBaseline = func(_ *checkpointer, ctx context.Context, turnID string) bool {
		asked <- turnID
		select {
		case <-gate:
			return true
		case <-ctx.Done():
			return false
		}
	}
	t.Cleanup(func() { takeBaseline = original })

	actor, fa, _ := newTestActor(t)
	sub := actor.Subscribe()
	defer actor.Unsubscribe(sub)

	type outcome struct {
		res PromptResult
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := actor.Prompt(context.Background(), "hello", nil, proto.OriginHuman)
		done <- outcome{res, err}
	}()

	var turnID string
	select {
	case turnID = <-asked:
	case <-time.After(5 * time.Second):
		t.Fatal("the turn never asked for a baseline")
	}

	// The baseline is held. turn.started must already be out.
	started := false
drain:
	for {
		select {
		case ev := <-sub.Ch:
			if ev.Type != proto.TurnStarted {
				continue
			}
			var p proto.TurnStartedPayload
			if err := json.Unmarshal(ev.Payload, &p); err != nil {
				t.Fatal(err)
			}
			if p.TurnID != turnID || p.Prompt != "hello" {
				t.Fatalf("turn.started = %+v, want turn %s prompting hello", p, turnID)
			}
			started = true
		default:
			break drain
		}
	}
	if !started {
		t.Fatal("turn.started waited for the baseline")
	}
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("the harness got %+v before the baseline settled", in)
	case got := <-done:
		t.Fatalf("Prompt returned %+v before the baseline settled", got)
	default:
	}

	close(gate)
	select {
	case in := <-fa.thread().prompts:
		if in.TurnID != turnID {
			t.Fatalf("harness prompted for turn %q, want %q", in.TurnID, turnID)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the harness never got the prompt once the baseline settled")
	}
	got := <-done
	if got.err != nil || got.res.TurnID != turnID {
		t.Fatalf("Prompt = %+v, %v; want turn %s", got.res, got.err, turnID)
	}
}
