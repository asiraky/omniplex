package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// modeAdapter is the orch harness with sessions that can change mode, so a
// test can narrow a parent after it made a schedule.
type modeAdapter struct{ *orchAdapter }

func (a modeAdapter) CreateSession(ctx context.Context, hs adapter.HostServices, o adapter.CreateOptions) (adapter.Session, error) {
	s, err := a.orchAdapter.CreateSession(ctx, hs, o)
	if err != nil {
		return nil, err
	}
	return modeSession{s.(*orchSession)}, nil
}

type modeSession struct{ *orchSession }

func (modeSession) SetMode(context.Context, string) error { return nil }

// bigAdapter is a second harness with two models, small by default.
type bigAdapter struct{ *orchAdapter }

func (bigAdapter) Models() []adapter.ModelMeta {
	return []adapter.ModelMeta{{ID: "m-small", Label: "Small", Default: true}, {ID: "m-big", Label: "Big"}}
}
func (a bigAdapter) ListModels(context.Context, map[string]string) ([]adapter.ModelMeta, error) {
	return a.Models(), nil
}

type schedRig struct {
	*orchRig
	other *orchAdapter
}

func newScheduleRig(t *testing.T) *schedRig {
	t.Helper()
	prev := wakeWindow
	wakeWindow = 100 * time.Millisecond
	t.Cleanup(func() { wakeWindow = prev })
	t.Setenv("HOME", t.TempDir())
	t.Setenv("OMNIPLEX_CONFIG", filepath.Join(t.TempDir(), "config.json"))

	st, err := store.Open(filepath.Join(t.TempDir(), "sched.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h, other := newOrchAdapter("orch"), newOrchAdapter("other")
	mgr := newManager(st, t.Logf, modeAdapter{h}, bigAdapter{other})
	t.Cleanup(mgr.Shutdown)
	signer := artefact.NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	srv := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort), ArtefactSigner: signer, Logf: t.Logf})
	t.Cleanup(srv.Close)
	remote := httptest.NewServer(asRemote(srv.Handler()))
	t.Cleanup(remote.Close)
	r := &orchRig{h: h}
	r.toolRig = &toolRig{t: t, st: st, mgr: mgr, srv: srv, signer: signer, remote: remote}
	return &schedRig{orchRig: r, other: other}
}

// schedule makes a schedule through the tool and returns its id.
func (r *schedRig) schedule(threadID string, args map[string]any) string {
	r.t.Helper()
	text := r.ok(threadID, "schedule", args)
	f := strings.Fields(text)
	if len(f) < 2 || f[0] != "Scheduled" {
		r.t.Fatalf("schedule said %q", text)
	}
	return strings.TrimRight(f[1], ",.")
}

func (r *schedRig) schedules(threadID string) []proto.ScheduledPrompt {
	r.t.Helper()
	a, err := r.mgr.View(context.Background(), threadID)
	if err != nil {
		r.t.Fatal(err)
	}
	st, err := a.WireState(context.Background(), 1)
	if err != nil {
		r.t.Fatal(err)
	}
	return st.Scheduled
}

func (r *schedRig) one(threadID, id string) proto.ScheduledPrompt {
	r.t.Helper()
	for _, p := range r.schedules(threadID) {
		if p.ID == id {
			return p
		}
	}
	r.t.Fatalf("thread %s has no schedule %s", threadID, id)
	return proto.ScheduledPrompt{}
}

// fire runs the scheduler's pass over threadID as at time at.
func (r *schedRig) fire(threadID string, at int64) {
	r.t.Helper()
	if err := r.mgr.FireSchedules(context.Background(), threadID, at); err != nil {
		r.t.Fatalf("fire at %d: %v", at, err)
	}
}

// fireNext fires the schedule at its due time and returns it as it then is.
func (r *schedRig) fireNext(threadID, id string) proto.ScheduledPrompt {
	r.t.Helper()
	r.fire(threadID, r.one(threadID, id).DueAt)
	return r.one(threadID, id)
}

// finishes waits for a thread's last turn to be done.
func (r *schedRig) finishes(id string) {
	r.t.Helper()
	eventually(r.t, id+" finishes", func() bool {
		d := r.digest(id)
		return d.Last != nil && d.Last.Done && d.Attention == projection.AttentionNeedsPrompt
	})
}

func (r *schedRig) phase(id string) string {
	r.t.Helper()
	m, err := r.st.Thread(context.Background(), id)
	if err != nil {
		r.t.Fatal(err)
	}
	return m.Phase
}

func TestScheduleToolCreatesOneOffAndRepeatingSchedules(t *testing.T) {
	r := newScheduleRig(t)
	parent, _ := r.parent()
	mel, _ := time.LoadLocation("Australia/Melbourne")

	at := time.Now().In(mel).Add(48 * time.Hour).Truncate(time.Minute)
	id := r.schedule(parent, map[string]any{"prompt": "deploy", "at": at.Format("2006-01-02T15:04"), "time_zone": "Australia/Melbourne", "title": "Deploy"})
	got := r.one(parent, id)
	if got.DueAt != at.UnixMilli() || got.Cron != "" || got.Target != proto.ScheduleTargetThis || got.By != proto.ScheduleByAgent || got.Title != "Deploy" || got.Status != "pending" {
		t.Fatalf("one-off = %+v, want pending at %v, made by an agent, into this thread", got, at)
	}

	text := r.ok(parent, "schedule", map[string]any{"prompt": "check the backlog", "cron": "30 2 * * *", "time_zone": "Europe/London"})
	cronID := strings.TrimRight(strings.Fields(text)[1], ",.")
	rep := r.one(parent, cronID)
	lon, _ := time.LoadLocation("Europe/London")
	next := time.UnixMilli(rep.DueAt).In(lon)
	if rep.Cron != "30 2 * * *" || next.Hour() != 2 || next.Minute() != 30 || !next.After(time.Now()) || next.Sub(time.Now()) > 25*time.Hour {
		t.Fatalf("repeating = %+v (next %v), want the next 02:30 in London", rep, next)
	}
	if !strings.Contains(text, next.Format(time.RFC3339)) {
		t.Fatalf("schedule said %q, want its next firing %s", text, next.Format(time.RFC3339))
	}
}

func TestScheduleToolRefusesWhatItCannotKeep(t *testing.T) {
	r := newScheduleRig(t)
	parent, _ := r.parent()
	soon := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for name, args := range map[string]map[string]any{
		"both at and cron":            {"prompt": "x", "at": soon, "cron": "0 9 * * *", "time_zone": "UTC"},
		"neither at nor cron":         {"prompt": "x", "time_zone": "UTC"},
		"no zone":                     {"prompt": "x", "at": soon},
		"a zone that is not IANA":     {"prompt": "x", "at": soon, "time_zone": "Mars/Olympus"},
		"more than 30 days ahead":     {"prompt": "x", "at": time.Now().Add(31 * 24 * time.Hour).UTC().Format(time.RFC3339), "time_zone": "UTC"},
		"a time in the past":          {"prompt": "x", "at": time.Now().Add(-time.Minute).UTC().Format(time.RFC3339), "time_zone": "UTC"},
		"a cron of three fields":      {"prompt": "x", "cron": "* * *", "time_zone": "UTC"},
		"run settings on target this": {"prompt": "x", "at": soon, "time_zone": "UTC", "model": "test-model"},
		"an unknown target":           {"prompt": "x", "at": soon, "time_zone": "UTC", "target": "elsewhere"},
		"an unknown harness":          {"prompt": "x", "at": soon, "time_zone": "UTC", "target": "new", "harness": "nope"},
		"no prompt":                   {"at": soon, "time_zone": "UTC"},
	} {
		if got := r.call(parent, "schedule", args); got.code != http.StatusBadRequest {
			t.Errorf("%s: %d %q, want 400", name, got.code, got.text)
		}
	}
	// Up to 30 days is fine.
	r.schedule(parent, map[string]any{"prompt": "x", "at": time.Now().Add(29 * 24 * time.Hour).UTC().Format(time.RFC3339), "time_zone": "UTC"})
	if n := len(r.schedules(parent)); n != 1 {
		t.Fatalf("%d schedules stored, want only the valid one", n)
	}
}

func TestScheduledRunStartsAChildWithItsHarnessAndWakesTheParent(t *testing.T) {
	r := newScheduleRig(t)
	parent, p := r.parent()
	at := time.Now().Add(2 * time.Hour).Truncate(time.Minute)
	id := r.schedule(parent, map[string]any{"prompt": "nightly report", "at": at.UTC().Format(time.RFC3339), "time_zone": "Australia/Melbourne", "target": "new", "title": "Nightly", "harness": "other", "model": "m-big"})
	if got := r.one(parent, id); got.Target != proto.ScheduleTargetNew || got.Run == nil || got.Run.Harness != "other" {
		t.Fatalf("schedule = %+v, want target new on other", got)
	}

	s := r.fireNext(parent, id)
	if s.Status != "sent" || s.LastOutcome != "started" || s.LastThreadID == "" {
		t.Fatalf("after firing: %+v, want sent with a run", s)
	}
	run, err := r.st.Thread(context.Background(), s.LastThreadID)
	if err != nil {
		t.Fatal(err)
	}
	mel, _ := time.LoadLocation("Australia/Melbourne")
	wantTitle := "Nightly · " + at.In(mel).Format("Mon 2 Jan 15:04")
	if run.ParentID != parent || run.ProjectID != p.ID || run.Harness != "other" || run.Model != "m-big" || run.Mode != "edits" || run.Title != wantTitle {
		t.Fatalf("run = %+v, want a child of %s on other/m-big in mode edits titled %q", run, parent, wantTitle)
	}
	eventually(t, "the run gets the schedule's prompt", func() bool {
		return slices.Equal(r.other.promptsOf(run.ID), []string{"nightly report"})
	})
	eventually(t, "the parent is woken with the run's result", func() bool {
		for _, w := range r.wakes(parent) {
			if strings.Contains(w, run.ID) && strings.Contains(w, "done: nightly report") {
				return true
			}
		}
		return false
	})
	// The scheduling thread's own harness got nothing but the wake.
	for _, p := range r.h.promptsOf(parent) {
		if p == "nightly report" {
			t.Fatal("a target new firing was sent into the scheduling thread")
		}
	}
}

func TestScheduledFiringIsSkippedWhileThePreviousRunWorks(t *testing.T) {
	r := newScheduleRig(t)
	parent, _ := r.parent()
	id := r.schedule(parent, map[string]any{"prompt": "HOLD sweep", "cron": "*/5 * * * *", "time_zone": "UTC", "target": "new"})

	first := r.fireNext(parent, id)
	if first.LastOutcome != "started" {
		t.Fatalf("first firing: %+v", first)
	}
	r.running("HOLD sweep")
	second := r.fireNext(parent, id)
	if second.LastOutcome != "skipped" || second.LastThreadID != first.LastThreadID || len(second.Runs) != 1 {
		t.Fatalf("firing while the run works: %+v, want skipped with no new run", second)
	}
	if second.Status != "pending" || second.DueAt <= first.DueAt {
		t.Fatalf("a skipped firing left %+v, want the next firing pending", second)
	}

	r.h.release(t, "HOLD sweep")
	r.finishes(first.LastThreadID)
	third := r.fireNext(parent, id)
	if third.LastOutcome != "started" || third.LastThreadID == first.LastThreadID {
		t.Fatalf("firing once the run finished: %+v, want a new run", third)
	}
}

func TestScheduledRunsAreCappedAtTheCallersMode(t *testing.T) {
	r := newScheduleRig(t)
	ctx := context.Background()
	parent, _ := r.parent() // mode edits

	// Asked for more than the caller has: refused when it is made.
	got := r.call(parent, "schedule", map[string]any{"prompt": "x", "cron": "0 * * * *", "time_zone": "UTC", "target": "new", "mode": "all"})
	if got.code != http.StatusBadRequest || !strings.Contains(got.err, "more than this thread") {
		t.Fatalf("mode above the caller's = %d %q, want refused", got.code, got.err)
	}

	inherit := r.schedule(parent, map[string]any{"prompt": "inherit", "cron": "0 * * * *", "time_zone": "UTC", "target": "new"})
	// Due long after the other, so firing that one leaves this one be.
	asked := r.schedule(parent, map[string]any{"prompt": "asked", "cron": "0 0 1 1 *", "time_zone": "UTC", "target": "new", "mode": "edits"})
	s := r.fireNext(parent, inherit)
	if m, _ := r.st.Thread(ctx, s.LastThreadID); m.Mode != "edits" {
		t.Fatalf("run mode = %q, want the caller's edits", m.Mode)
	}
	r.finishes(s.LastThreadID)

	// The caller is narrowed after making them: runs follow it down.
	a, err := r.mgr.Get(ctx, parent)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.ActivateResume(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.SetMode(ctx, "ask"); err != nil {
		t.Fatal(err)
	}
	s = r.fireNext(parent, inherit)
	if m, _ := r.st.Thread(ctx, s.LastThreadID); s.LastOutcome != "started" || m.Mode != "ask" {
		t.Fatalf("run after narrowing: %+v mode %q, want ask", s, m.Mode)
	}
	s = r.fireNext(parent, asked)
	if s.LastOutcome != "failed" || len(s.Runs) != 0 || !strings.Contains(s.Error, "more than this thread") {
		t.Fatalf("an asked mode now above the caller's: %+v, want the firing failed with no run", s)
	}
}

func TestScheduleListShowsNextAndLastFiring(t *testing.T) {
	r := newScheduleRig(t)
	parent, _ := r.parent()
	if got := r.ok(parent, "schedule_list", nil); !strings.Contains(got, "no schedules") {
		t.Fatalf("schedule_list with none = %q", got)
	}
	id := r.schedule(parent, map[string]any{"prompt": "tidy", "cron": "0 3 * * *", "time_zone": "Australia/Melbourne", "target": "new", "title": "Tidy"})
	before := r.one(parent, id)
	s := r.fireNext(parent, id)
	mel, _ := time.LoadLocation("Australia/Melbourne")

	list := r.ok(parent, "schedule_list", nil)
	for _, want := range []string{id, `"Tidy"`, "new thread", `"0 3 * * *"`, "Australia/Melbourne",
		"Next firing: " + time.UnixMilli(s.DueAt).In(mel).Format(whenLayout),
		"Last firing: " + time.UnixMilli(before.DueAt).In(mel).Format(whenLayout), "started", s.LastThreadID} {
		if !strings.Contains(list, want) {
			t.Fatalf("schedule_list = %q, lacks %q", list, want)
		}
	}
}

func TestScheduleCancelStopsItAndReachesOnlyTheCallersOwn(t *testing.T) {
	r := newScheduleRig(t)
	parent, p := r.parent()
	sibling := r.threadIn(p)
	id := r.schedule(parent, map[string]any{"prompt": "ping", "cron": "0 * * * *", "time_zone": "UTC", "target": "new"})
	due := r.one(parent, id).DueAt

	if got := r.call(sibling, "schedule_cancel", map[string]any{"id": id}); got.code != http.StatusNotFound {
		t.Fatalf("another thread cancelling = %d %q, want 404", got.code, got.text)
	}
	if s := r.one(parent, id); s.Status != "pending" {
		t.Fatalf("after another thread's cancel: %+v", s)
	}
	r.ok(parent, "schedule_cancel", map[string]any{"id": id})
	r.fire(parent, due)
	if s := r.one(parent, id); s.Status != "cancelled" || s.LastThreadID != "" {
		t.Fatalf("cancelled schedule after its time: %+v, want no run", s)
	}
	if desc, _ := r.mgr.Descendants(context.Background(), parent); len(desc) != 0 {
		t.Fatalf("a cancelled schedule started %d runs", len(desc))
	}
}

func TestScheduledRunsKeepTheLastTenFinished(t *testing.T) {
	r := newScheduleRig(t)
	ctx := context.Background()
	parent, _ := r.parent()
	id := r.schedule(parent, map[string]any{"prompt": "report", "cron": "* * * * *", "time_zone": "UTC", "target": "new"})
	start := func() string {
		t.Helper()
		s := r.fireNext(parent, id)
		if s.LastOutcome != "started" {
			t.Fatalf("firing: %+v", s)
		}
		r.finishes(s.LastThreadID)
		return s.LastThreadID
	}

	pinned, working, waiting := start(), start(), start()
	done := []string{start()}
	// Older runs that went back to work, or wait on the user: a firing only
	// waits for the last run, so these are behind it.
	if err := r.st.SetThreadPinned(ctx, pinned, true); err != nil {
		t.Fatal(err)
	}
	r.ok(parent, "thread_send", map[string]any{"id": working, "prompt": "HOLD more"})
	r.running("HOLD more")
	r.ok(parent, "thread_send", map[string]any{"id": waiting, "prompt": "ASK colour"})
	eventually(t, "the run asks", func() bool { return r.digest(waiting).Attention == projection.AttentionNeedsAnswer })
	for len(done) < keepRuns {
		done = append(done, start())
	}
	time.Sleep(3 * wakeWindow)
	for _, run := range append([]string{pinned, working, waiting}, done...) {
		if ph := r.phase(run); ph == "closed" {
			t.Fatalf("run %s closed with only %d finished", run, keepRuns)
		}
	}

	// The 11th finished run closes the oldest finished one, when it
	// finishes: not the pinned, working or waiting runs older still.
	newest := start()
	eventually(t, "the oldest finished run closes", func() bool { return r.phase(done[0]) == "closed" })
	eventually(t, "the schedule forgets it", func() bool { return !slices.Contains(r.one(parent, id).Runs, done[0]) })
	for _, run := range append([]string{pinned, working, waiting, newest}, done[1:]...) {
		if ph := r.phase(run); ph == "closed" {
			t.Fatalf("run %s closed; only %s should have", run, done[0])
		}
	}
	if runs := r.one(parent, id).Runs; len(runs) != 3+keepRuns {
		t.Fatalf("schedule keeps %d runs, want %d", len(runs), 3+keepRuns)
	}
}

func TestScheduledRunsStartAfterARestart(t *testing.T) {
	r := newRestartRig(t)
	parent, _ := r.parent()
	text := r.ok(parent, "schedule", map[string]any{"prompt": "after restart", "cron": "0 4 * * *", "time_zone": "UTC", "target": "new"})
	id := strings.TrimRight(strings.Fields(text)[1], ",.")
	r.restart()

	sr := &schedRig{orchRig: r.orchRig}
	s := sr.fireNext(parent, id)
	if s.LastOutcome != "started" {
		t.Fatalf("firing after a restart: %+v", s)
	}
	eventually(t, "the parent is woken", func() bool {
		return slices.ContainsFunc(r.wakes(parent), func(w string) bool { return strings.Contains(w, "done: after restart") })
	})
}

// A one-off sent into this thread lists its last firing at its due time,
// sent.
func TestScheduleListShowsAOneOffSentIntoThisThread(t *testing.T) {
	r := newScheduleRig(t)
	parent, _ := r.parent()
	at := time.Now().UTC().Add(48 * time.Hour).Truncate(time.Minute)
	id := r.schedule(parent, map[string]any{"prompt": "once", "at": at.Format(time.RFC3339), "time_zone": "UTC"})
	r.fire(parent, at.UnixMilli())
	eventually(t, "the one-off is sent", func() bool { return r.one(parent, id).Status == "sent" })
	r.finishes(parent)
	if list, want := r.ok(parent, "schedule_list", nil), "Last firing: "+when(at.UnixMilli(), time.UTC)+", sent"; !strings.Contains(list, want) {
		t.Fatalf("schedule_list = %q, lacks %q", list, want)
	}
}

// A local time the clock skips is refused rather than moved; one it
// repeats, or one clear of a change, is read as given.
func TestScheduleAtRefusesATimeTheClockSkips(t *testing.T) {
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := parseAt("2027-03-14T02:30", ny); err == nil {
		t.Fatalf("2027-03-14T02:30 in New York read as %v, want refused", got)
	}
	for _, at := range []string{"2027-03-14T03:30", "2027-03-14 01:59", "2026-11-01T01:30"} {
		got, err := parseAt(at, ny)
		if err != nil {
			t.Fatalf("%s: %v", at, err)
		}
		if wall := got.In(ny).Format("2006-01-02 15:04"); wall != strings.Replace(at, "T", " ", 1) {
			t.Fatalf("%s read as %s", at, wall)
		}
	}
}

// A run chosen for closing that changes before it is closed (here, pinned)
// is looked at again and kept.
func TestScheduledRunPinnedWhileBeingPrunedIsKept(t *testing.T) {
	var (
		mu     sync.Mutex
		chosen []string
		st     *store.Store
	)
	pruneChosen = func(ids []string) {
		mu.Lock()
		defer mu.Unlock()
		for _, id := range ids {
			if err := st.SetThreadPinned(context.Background(), id, true); err != nil {
				t.Error(err)
			}
		}
		chosen = append(chosen, ids...)
	}
	t.Cleanup(func() { pruneChosen = nil })
	r := newScheduleRig(t)
	mu.Lock()
	st = r.st
	mu.Unlock()
	parent, _ := r.parent()
	id := r.schedule(parent, map[string]any{"prompt": "report", "cron": "* * * * *", "time_zone": "UTC", "target": "new"})
	var runs []string
	for range keepRuns + 1 {
		s := r.fireNext(parent, id)
		if s.LastOutcome != "started" {
			t.Fatalf("firing: %+v", s)
		}
		r.finishes(s.LastThreadID)
		runs = append(runs, s.LastThreadID)
	}
	eventually(t, "the oldest run is chosen", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return slices.Contains(chosen, runs[0])
	})
	time.Sleep(3 * wakeWindow)
	for _, run := range runs {
		if ph := r.phase(run); ph == "closed" {
			t.Fatalf("run %s closed after it was pinned", run)
		}
	}
	if !slices.Contains(r.one(parent, id).Runs, runs[0]) {
		t.Fatal("the schedule forgot a run that was kept")
	}
}
