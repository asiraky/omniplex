package thread

import (
	"cmp"
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

func scheduled(t *testing.T, a *Actor, id string) proto.ScheduledPrompt {
	t.Helper()
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range s.Scheduled {
		if p.ID == id {
			return p
		}
	}
	t.Fatalf("missing schedule %s", id)
	return proto.ScheduledPrompt{}
}
func scheduleInput(id string) proto.ScheduledPrompt {
	return proto.ScheduledPrompt{ID: id, Prompt: "work overnight", DueAt: time.Now().Add(time.Minute).UnixMilli(), TimeZone: "Australia/Brisbane"}
}

func TestScheduledDispatchIsDueOnceAndIndependentOfStop(t *testing.T) {
	a, fa, st := newTestActor(t)
	ctx := context.Background()
	p := scheduleInput("overnight")
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	} // duplicate command after reconnect
	if err := a.Cancel(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, p.DueAt-1); err != nil {
		t.Fatal(err)
	}
	select {
	case <-fa.thread().prompts:
		t.Fatal("sent early")
	default:
	}
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-fa.thread().prompts:
		if got.Text != p.Prompt {
			t.Fatal(got)
		}
	case <-time.After(time.Second):
		t.Fatal("not delivered")
	}
	if err := a.scheduleTick(ctx, p.DueAt+1); err != nil {
		t.Fatal(err)
	}
	select {
	case <-fa.thread().prompts:
		t.Fatal("sent twice")
	default:
	}
	if scheduled(t, a, p.ID).Status != "sent" {
		t.Fatal("not sent")
	}
	ids, err := st.DueScheduleThreads(ctx, p.DueAt)
	if err != nil || len(ids) != 0 {
		t.Fatalf("index still due: %v %v", ids, err)
	}
}
func TestScheduledBusyWaitDoesNotExpireAndNormalQueueIsNotBlocked(t *testing.T) {
	a, fa, _ := newTestActor(t)
	ctx := context.Background()
	p := scheduleInput("later")
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	turn, err := a.Prompt(ctx, "now", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	if scheduled(t, a, p.ID).Status != "ready" {
		t.Fatal("not waiting")
	}
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turn.TurnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { s, _ := a.State(ctx); return s.Phase == "idle" })
	if err := a.scheduleTick(ctx, p.DueAt+2*scheduleGrace); err != nil {
		t.Fatal(err)
	}
	select {
	case <-fa.thread().prompts:
	case <-time.After(time.Second):
		t.Fatal("busy wait expired")
	}
}
func TestScheduledCatchUpBoundaryAndRestart(t *testing.T) {
	for _, tc := range []struct {
		name   string
		late   int64
		status string
	}{{"within", scheduleGrace, "sent"}, {"missed", scheduleGrace + 1, "missed"}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st, err := store.Open(filepath.Join(t.TempDir(), "restart.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			m := newManager(st, t.Logf, &fakeAdapter{})
			a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
			if err != nil {
				t.Fatal(err)
			}
			p := scheduleInput("restart")
			if _, err := a.Schedule(ctx, p); err != nil {
				t.Fatal(err)
			}
			id := a.ID
			m.Shutdown()
			fa := &fakeAdapter{}
			m = newManager(st, t.Logf, fa)
			defer m.Shutdown()
			ids, err := st.DueScheduleThreads(ctx, p.DueAt+tc.late)
			if err != nil || len(ids) != 1 {
				t.Fatalf("lost schedule %v %v", ids, err)
			}
			a, err = m.View(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if err := a.scheduleTick(ctx, p.DueAt+tc.late); err != nil {
				t.Fatal(err)
			}
			if got := scheduled(t, a, p.ID).Status; got != tc.status {
				t.Fatalf("got %s want %s", got, tc.status)
			}
			if tc.status == "missed" && fa.thread() != nil {
				t.Fatal("missed message started provider")
			}
		})
	}
}
func TestScheduledEditCancelAndValidation(t *testing.T) {
	a, fa, _ := newTestActor(t)
	ctx := context.Background()
	p := scheduleInput("edit")
	for _, bad := range []proto.ScheduledPrompt{{ID: "empty", DueAt: p.DueAt, TimeZone: p.TimeZone}, {ID: "past", Prompt: "x", DueAt: 1, TimeZone: p.TimeZone}, {ID: "far", Prompt: "x", DueAt: time.Now().Add(31 * 24 * time.Hour).UnixMilli(), TimeZone: p.TimeZone}, {ID: "zone", Prompt: "x", DueAt: p.DueAt, TimeZone: "bad/zone"}} {
		if _, err := a.Schedule(ctx, bad); err == nil {
			t.Fatal("accepted invalid schedule", bad)
		}
	}
	if _, err := a.Schedule(ctx, proto.ScheduledPrompt{ID: "month", Prompt: "x", DueAt: time.Now().Add(29 * 24 * time.Hour).UnixMilli(), TimeZone: p.TimeZone}); err != nil {
		t.Fatalf("a one-off 29 days out was refused: %v", err)
	}
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	p = scheduled(t, a, p.ID)
	p.Prompt = "edited"
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	if err := a.ScheduleAction(ctx, "cancel_schedule", p.ID, p.Revision); err == nil {
		t.Fatal("stale cancel accepted")
	}
	p = scheduled(t, a, p.ID)
	if err := a.ScheduleAction(ctx, "cancel_schedule", p.ID, p.Revision); err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	select {
	case <-fa.thread().prompts:
		t.Fatal("cancelled prompt sent")
	default:
	}
}
func TestScheduledFailureDoesNotRetry(t *testing.T) {
	a, fa, _ := newTestActor(t)
	ctx := context.Background()
	p := scheduleInput("fail")
	fa.thread().mu.Lock()
	fa.thread().refuse = errors.New("out of tokens")
	fa.thread().mu.Unlock()
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	_ = a.scheduleTick(ctx, p.DueAt)
	got := scheduled(t, a, p.ID)
	if got.Status != "failed" || got.Error != "out of tokens" {
		t.Fatal(got)
	}
	fa.thread().mu.Lock()
	fa.thread().refuse = nil
	fa.thread().mu.Unlock()
	_ = a.scheduleTick(ctx, p.DueAt+1)
	select {
	case <-fa.thread().prompts:
		t.Fatal("failure retried automatically")
	default:
	}
	if err := a.ScheduleAction(ctx, "send_schedule", p.ID, got.Revision); err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-fa.thread().prompts:
	case <-time.After(time.Second):
		t.Fatal("explicit retry did not send")
	}
}

func TestScheduledBusyWaitSurvivesHarnessExit(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "harness-exit.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fa := &fakeAdapter{}
	m := newManager(st, t.Logf, fa)
	defer m.Shutdown()
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	p := scheduleInput("busy-exit")
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Prompt(ctx, "busy", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	if scheduled(t, a, p.ID).Status != "ready" {
		t.Fatal("not picked up")
	}
	if err := fa.thread().Close(); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { _, ok := m.Peek(a.ID); return !ok })
	a, err = m.View(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, p.DueAt+2*scheduleGrace); err != nil {
		t.Fatal(err)
	}
	if got := scheduled(t, a, p.ID); got.Status != "sent" {
		t.Fatalf("host stayed up but lost busy wait: %+v", got)
	}
	select {
	case got := <-fa.thread().prompts:
		if got.Text != p.Prompt {
			t.Fatal(got)
		}
	case <-time.After(time.Second):
		t.Fatal("no scheduled delivery")
	}
}

func TestScheduledRestoreClearsStaleRequestsAndSkipsHeldQueue(t *testing.T) {
	for _, kind := range []string{"permission", "elicitation", "queue"} {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			st, err := store.Open(filepath.Join(t.TempDir(), "stale.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			m := newManager(st, t.Logf, &fakeAdapter{})
			a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
			if err != nil {
				t.Fatal(err)
			}
			p := scheduleInput("stale")
			if _, err := a.Schedule(ctx, p); err != nil {
				t.Fatal(err)
			}
			id := a.ID
			m.Shutdown()
			var em proto.Emission
			switch kind {
			case "permission":
				em = proto.Emit(proto.PermissionRequested, proto.PermissionRequestedPayload{RequestID: "stale-permission"})
			case "elicitation":
				em = proto.Emit(proto.ElicitationRequested, proto.ElicitationRequestedPayload{RequestID: "stale-question"})
			case "queue":
				em = proto.Emit(proto.PromptQueued, proto.PromptQueuedPayload{QueueID: "queued", Prompt: "ordinary queued work"})
			}
			if _, err := st.Append(ctx, id, em); err != nil {
				t.Fatal(err)
			}
			fa := &fakeAdapter{}
			m = newManager(st, t.Logf, fa)
			defer m.Shutdown()
			a, err = m.View(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if err := a.scheduleTick(ctx, p.DueAt); err != nil {
				t.Fatal(err)
			}
			if fa.thread() == nil {
				t.Fatal("stale request prevented activation")
			}
			select {
			case got := <-fa.thread().prompts:
				if got.Text != p.Prompt {
					t.Fatal(got)
				}
			case <-time.After(time.Second):
				t.Fatal("stale request blocked delivery")
			}
			// The restart held the queue for a human. The schedule did not
			// wait on it, and it did not run behind the schedule either.
			if kind == "queue" {
				s, _ := a.State(ctx)
				if len(s.Queued) != 1 || !s.Queued[0].Held {
					t.Fatalf("queue after the schedule = %+v, want it still held", s.Queued)
				}
			}
		})
	}
}

func TestScheduledReadyExpiresAcrossHostRestart(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "ready-restart.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	p := scheduleInput("ready-restart")
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	id := a.ID
	m.Shutdown()
	p.Revision = 2
	p.Status = "ready"
	if _, err := st.Append(ctx, id, proto.Emit(proto.PromptScheduled, p)); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{}
	m = newManager(st, t.Logf, fa)
	defer m.Shutdown()
	a, err = m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, p.DueAt+scheduleGrace+1); err != nil {
		t.Fatal(err)
	}
	if got := scheduled(t, a, p.ID).Status; got != "missed" {
		t.Fatalf("got %s", got)
	}
	if fa.thread() != nil {
		t.Fatal("expired schedule started provider")
	}
}

// scheduleAt creates or edits p as if at now.
func scheduleAt(t *testing.T, a *Actor, p proto.ScheduledPrompt, now int64) proto.ScheduledPrompt {
	t.Helper()
	v, err := a.call(context.Background(), command{kind: "schedule_prompt", schedule: &p, now: now})
	if err != nil {
		t.Fatal(err)
	}
	return v.(proto.ScheduledPrompt)
}

func wallMillis(t *testing.T, zone, wall string) int64 {
	t.Helper()
	loc, err := time.LoadLocation(zone)
	if err != nil {
		t.Fatal(err)
	}
	at, err := time.ParseInLocation("2006-01-02 15:04", wall, loc)
	if err != nil {
		t.Fatal(err)
	}
	return at.UnixMilli()
}

func firedPrompt(t *testing.T, fa *fakeAdapter) adapter.PromptInput {
	t.Helper()
	select {
	case in := <-fa.thread().prompts:
		return in
	case <-time.After(2 * time.Second):
		t.Fatal("no prompt delivered")
	}
	return adapter.PromptInput{}
}

func noFiring(t *testing.T, fa *fakeAdapter) {
	t.Helper()
	if fa.thread() == nil {
		return
	}
	select {
	case in := <-fa.thread().prompts:
		t.Fatalf("unexpected prompt %q", in.Text)
	case <-time.After(50 * time.Millisecond):
	}
}

func finishTurn(t *testing.T, a *Actor, fa *fakeAdapter, turnID string) {
	t.Helper()
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: turnID, StopReason: proto.StopEndTurn}))
	waitFor(t, func() bool { s, _ := a.State(context.Background()); return s.Phase == "idle" })
}

func scheduleNoticeTexts(t *testing.T, a *Actor) []string {
	t.Helper()
	s, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, it := range s.Items {
		if it.Kind == projection.ItemNotice && it.NoticeKind == "schedule" {
			out = append(out, it.Text)
		}
	}
	return out
}

// A daily schedule fires on each day's match in its own zone, including
// the night the clock skips its time.
func TestRepeatingScheduleFiresOnEachMatchAcrossDaylightSaving(t *testing.T) {
	a, fa, _ := newTestActor(t)
	const zone = "America/New_York" // springs forward at 02:00 on 14 March 2027
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "nightly", Prompt: "nightly check", Cron: "30 2 * * *", TimeZone: zone}, wallMillis(t, zone, "2027-03-12 12:00"))
	want := []int64{wallMillis(t, zone, "2027-03-13 02:30"), wallMillis(t, zone, "2027-03-14 03:00"), wallMillis(t, zone, "2027-03-15 02:30")}
	for i, due := range want {
		if p.DueAt != due {
			t.Fatalf("firing %d due %v, want %v", i, time.UnixMilli(p.DueAt), time.UnixMilli(due))
		}
		if err := a.scheduleTick(context.Background(), due-1); err != nil {
			t.Fatal(err)
		}
		noFiring(t, fa)
		if err := a.scheduleTick(context.Background(), due); err != nil {
			t.Fatal(err)
		}
		in := firedPrompt(t, fa)
		if in.Text != "nightly check" {
			t.Fatalf("prompt = %q", in.Text)
		}
		finishTurn(t, a, fa, in.TurnID)
		p = scheduled(t, a, p.ID)
		if p.Status != "pending" || p.LastFiredAt != due || p.LastOutcome != "sent" {
			t.Fatalf("after firing %d: %+v", i, p)
		}
	}
}

// Target this while the thread is busy: the firing waits for it, and a
// firing that comes due meanwhile is skipped rather than stacked.
func TestRepeatingScheduleWaitsForBusyThreadWithoutStacking(t *testing.T) {
	a, fa, _ := newTestActor(t)
	ctx := context.Background()
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "tick", Prompt: "check the queue", Cron: "*/5 * * * *", TimeZone: "UTC"}, wallMillis(t, "UTC", "2027-01-04 08:58"))
	due := p.DueAt
	busy, err := a.Prompt(ctx, "busy", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	for _, now := range []int64{due, due + 5*60_000} {
		if err := a.scheduleTick(ctx, now); err != nil {
			t.Fatal(err)
		}
		if got := scheduled(t, a, p.ID); got.Status != "ready" {
			t.Fatalf("while busy: %+v, want ready", got)
		}
	}
	noFiring(t, fa)
	finishTurn(t, a, fa, busy.TurnID)
	now := due + 6*60_000
	for range 2 {
		if err := a.scheduleTick(ctx, now); err != nil {
			t.Fatal(err)
		}
	}
	in := firedPrompt(t, fa)
	if in.Text != "check the queue" {
		t.Fatalf("prompt = %q", in.Text)
	}
	noFiring(t, fa)
	got := scheduled(t, a, p.ID)
	if got.Status != "pending" || got.DueAt <= now || got.LastFiredAt != due {
		t.Fatalf("after the queued firing: %+v; want pending, next after now, fired for %d", got, due)
	}
	finishTurn(t, a, fa, in.TurnID)
	if err := a.scheduleTick(ctx, got.DueAt); err != nil {
		t.Fatal(err)
	}
	firedPrompt(t, fa)
}

// A repeating firing the server was down for: under an hour late it fires
// once on start; over, it is skipped and the thread is told which firing
// it missed. Either way the schedule carries on from its next firing.
func TestRepeatingScheduleCatchUpAcrossRestart(t *testing.T) {
	const zone = "Australia/Brisbane"
	for _, tc := range []struct {
		name string
		late int64
		sent bool
	}{{"within", scheduleGrace, true}, {"missed", scheduleGrace + 1, false}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st, err := store.Open(filepath.Join(t.TempDir(), "restart.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			m := newManager(st, t.Logf, &fakeAdapter{})
			a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
			if err != nil {
				t.Fatal(err)
			}
			p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "deploy", Title: "Nightly deploy", Prompt: "deploy", Cron: "0 2 * * *", TimeZone: zone}, wallMillis(t, zone, "2027-01-04 12:00"))
			id := a.ID
			m.Shutdown()
			fa := &fakeAdapter{}
			m = newManager(st, t.Logf, fa)
			defer m.Shutdown()
			now := p.DueAt + tc.late
			if ids, err := st.DueScheduleThreads(ctx, now); err != nil || len(ids) != 1 {
				t.Fatalf("lost schedule %v %v", ids, err)
			}
			a, err = m.View(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := a.scheduleTick(ctx, now); err != nil {
					t.Fatal(err)
				}
			}
			got := scheduled(t, a, p.ID)
			if got.Status != "pending" || got.DueAt <= now || got.LastFiredAt != p.DueAt {
				t.Fatalf("after catch-up: %+v; want pending for the next firing, last fired %d", got, p.DueAt)
			}
			notices := scheduleNoticeTexts(t, a)
			if tc.sent {
				if in := firedPrompt(t, fa); in.Text != "deploy" {
					t.Fatalf("prompt = %q", in.Text)
				}
				noFiring(t, fa)
				if got.LastOutcome != "sent" || len(notices) != 0 {
					t.Fatalf("outcome %q, notices %v", got.LastOutcome, notices)
				}
				return
			}
			if fa.thread() != nil {
				t.Fatal("missed firing started the harness")
			}
			loc, _ := time.LoadLocation(zone)
			due := time.UnixMilli(p.DueAt).In(loc)
			if got.LastOutcome != "missed" || len(notices) != 1 ||
				!strings.Contains(notices[0], "Nightly deploy") || !strings.Contains(notices[0], due.Format("2 Jan 15:04")) {
				t.Fatalf("outcome %q, notices %v; want one naming the firing due %v", got.LastOutcome, notices, due)
			}
		})
	}
}

// A one-off the server was down for is missed, and the thread is told.
func TestMissedOneOffTellsTheThread(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "restart.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	defer m.Shutdown()
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	p := scheduleInput("once")
	p.Title = "Release notes"
	if _, err := a.Schedule(ctx, p); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := a.scheduleTick(ctx, p.DueAt+scheduleGrace+1); err != nil {
			t.Fatal(err)
		}
	}
	got := scheduled(t, a, p.ID)
	notices := scheduleNoticeTexts(t, a)
	if got.Status != "missed" || len(notices) != 1 || !strings.Contains(notices[0], "Release notes") {
		t.Fatalf("schedule %+v, notices %v", got, notices)
	}
}

// A repeating schedule carries on after a restart from its next firing.
func TestRepeatingScheduleResumesAfterRestart(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "resume.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fa := &fakeAdapter{}
	m := newManager(st, t.Logf, fa)
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "hourly", Prompt: "hourly", Cron: "0 * * * *", TimeZone: "UTC"}, wallMillis(t, "UTC", "2027-01-04 08:30"))
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, a, fa, firedPrompt(t, fa).TurnID)
	next := scheduled(t, a, p.ID).DueAt
	id := a.ID
	m.Shutdown()

	fa = &fakeAdapter{}
	m = newManager(st, t.Logf, fa)
	defer m.Shutdown()
	if ids, err := st.DueScheduleThreads(ctx, next-1); err != nil || len(ids) != 0 {
		t.Fatalf("due early: %v %v", ids, err)
	}
	if ids, err := st.DueScheduleThreads(ctx, next); err != nil || len(ids) != 1 {
		t.Fatalf("not due at its next firing: %v %v", ids, err)
	}
	if err := m.FireSchedules(ctx, id, next); err != nil {
		t.Fatal(err)
	}
	if in := firedPrompt(t, fa); in.Text != "hourly" {
		t.Fatalf("prompt = %q", in.Text)
	}
}

// Cancelling a repeating schedule stops its firings.
func TestCancelStopsRepeatingSchedule(t *testing.T) {
	a, fa, st := newTestActor(t)
	ctx := context.Background()
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "hourly", Prompt: "hourly", Cron: "0 * * * *", TimeZone: "UTC"}, wallMillis(t, "UTC", "2027-01-04 08:30"))
	if err := a.scheduleTick(ctx, p.DueAt); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, a, fa, firedPrompt(t, fa).TurnID)
	p = scheduled(t, a, p.ID)
	if err := a.ScheduleAction(ctx, "cancel_schedule", p.ID, p.Revision); err != nil {
		t.Fatal(err)
	}
	if err := a.scheduleTick(ctx, p.DueAt+1); err != nil {
		t.Fatal(err)
	}
	noFiring(t, fa)
	if ids, err := st.DueScheduleThreads(ctx, p.DueAt+1); err != nil || len(ids) != 0 {
		t.Fatalf("cancelled schedule still due: %v %v", ids, err)
	}
}

// Closing a thread cancels its schedules.
func TestClosingThreadCancelsSchedules(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "close.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	defer m.Shutdown()
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	scheduleAt(t, a, proto.ScheduledPrompt{ID: "hourly", Prompt: "hourly", Cron: "0 * * * *", TimeZone: "UTC"}, now)
	scheduleAt(t, a, proto.ScheduledPrompt{ID: "once", Prompt: "once", DueAt: now + 60_000, TimeZone: "UTC"}, now)
	if err := m.Close(ctx, a.ID, "done"); err != nil {
		t.Fatal(err)
	}
	if ids, err := st.DueScheduleThreads(ctx, now+30*24*scheduleGrace); err != nil || len(ids) != 0 {
		t.Fatalf("closed thread still due: %v %v", ids, err)
	}
	a, err = m.View(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"hourly", "once"} {
		if got := scheduled(t, a, id); got.Status != "cancelled" {
			t.Fatalf("%s after close: %+v", id, got)
		}
	}
}

// What an edit may change, and what makes a repeating schedule invalid.
func TestRepeatingScheduleValidationAndEdit(t *testing.T) {
	a, _, _ := newTestActor(t)
	ctx := context.Background()
	now := wallMillis(t, "UTC", "2027-01-04 08:30")
	for _, bad := range []proto.ScheduledPrompt{
		{ID: "cron", Prompt: "x", Cron: "0 9 * *", TimeZone: "UTC"},
		{ID: "never", Prompt: "x", Cron: "0 0 30 2 *", TimeZone: "UTC"},
		{ID: "zone", Prompt: "x", Cron: "0 9 * * *", TimeZone: "Nowhere/Land"},
		{ID: "target", Prompt: "x", Cron: "0 9 * * *", TimeZone: "UTC", Target: "elsewhere"},
		{ID: "run", Prompt: "x", Cron: "0 9 * * *", TimeZone: "UTC", Run: &proto.ScheduleRun{Harness: "codex"}},
	} {
		if _, err := a.call(ctx, command{kind: "schedule_prompt", schedule: &bad, now: now}); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "daily", Prompt: "x", Cron: "0 9 * * *", TimeZone: "UTC", Target: proto.ScheduleTargetNew, By: proto.ScheduleByAgent, Run: &proto.ScheduleRun{Harness: "fake"}, DueAt: 1}, now)
	if p.DueAt != wallMillis(t, "UTC", "2027-01-04 09:00") || p.Status != "pending" {
		t.Fatalf("created %+v", p)
	}
	edit := p
	edit.Cron, edit.Prompt, edit.Title = "0 10 * * *", "y", "Daily"
	edit.Target, edit.By, edit.Run, edit.Runs = "", "", nil, []string{"forged"}
	got := scheduleAt(t, a, edit, now)
	if got.DueAt != wallMillis(t, "UTC", "2027-01-04 10:00") || got.Prompt != "y" || got.Title != "Daily" ||
		got.Target != proto.ScheduleTargetNew || got.By != proto.ScheduleByAgent || got.Run == nil || len(got.Runs) != 0 {
		t.Fatalf("edited %+v", got)
	}
	got.Cron = ""
	if _, err := a.call(ctx, command{kind: "schedule_prompt", schedule: &got, now: now}); err == nil {
		t.Fatal("a repeating schedule was made a one-off")
	}
	once := scheduleAt(t, a, proto.ScheduledPrompt{ID: "once", Prompt: "x", DueAt: now + 60_000, TimeZone: "UTC"}, now)
	once.Cron = "0 9 * * *"
	if _, err := a.call(ctx, command{kind: "schedule_prompt", schedule: &once, now: now}); err == nil {
		t.Fatal("a one-off was made repeating")
	}
}

type runStart struct {
	parent  string
	firedAt int64
	run     proto.ScheduleRun
}

type fakeRunner struct {
	mu       sync.Mutex
	working  map[string]bool
	starts   []runStart
	startErr error
	gone     []string
	pruned   [][]string
}

func (r *fakeRunner) Working(_ context.Context, id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.working[id]
}

func (r *fakeRunner) StartRun(_ context.Context, parent string, p proto.ScheduledPrompt, firedAt int64) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.startErr != nil {
		return "", r.startErr
	}
	s := runStart{parent: parent, firedAt: firedAt}
	if p.Run != nil {
		s.run = *p.Run
	}
	r.starts = append(r.starts, s)
	return "run-" + strconv.Itoa(len(r.starts)), nil
}

func (r *fakeRunner) PruneRuns(_ context.Context, _ string, runs []string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruned = append(r.pruned, slices.Clone(runs))
	return r.gone
}

func (r *fakeRunner) set(f func(*fakeRunner)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	f(r)
}

func (r *fakeRunner) startCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.starts)
}

// Target new: each firing is handed to the runner, never to this thread's
// harness. A firing is skipped while the last run still works, a failure to
// start is recorded, and runs the runner closed are forgotten.
func TestTargetNewFiringsGoToTheRunner(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "runs.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	run := proto.ScheduleRun{Harness: "fake", Model: "small"}
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "triage", Title: "Triage", Prompt: "triage the backlog", Cron: "0 2 * * *", TimeZone: "UTC", Target: proto.ScheduleTargetNew, Run: &run}, wallMillis(t, "UTC", "2027-01-04 12:00"))
	id := a.ID
	m.Shutdown()

	fa := &fakeAdapter{}
	m = newManager(st, t.Logf, fa)
	defer m.Shutdown()
	r := &fakeRunner{working: map[string]bool{}}
	m.SetScheduleRunner(r)
	a, err = m.View(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	const day = 24 * scheduleGrace
	due := p.DueAt
	fire := func() proto.ScheduledPrompt {
		t.Helper()
		if err := m.FireSchedules(ctx, id, due); err != nil {
			t.Fatal(err)
		}
		got := scheduled(t, a, p.ID)
		if got.Status != "pending" || got.DueAt != due+day || got.LastFiredAt != due {
			t.Fatalf("after firing at %d: %+v", due, got)
		}
		return got
	}

	got := fire()
	if r.startCount() != 1 || r.starts[0] != (runStart{parent: id, firedAt: due, run: run}) {
		t.Fatalf("starts = %+v", r.starts)
	}
	if got.LastOutcome != "started" || got.LastThreadID != "run-1" || !slices.Equal(got.Runs, []string{"run-1"}) {
		t.Fatalf("after start: %+v", got)
	}
	if err := m.FireSchedules(ctx, id, due); err != nil {
		t.Fatal(err)
	}
	if r.startCount() != 1 {
		t.Fatal("fired twice for one due time")
	}

	due += day
	r.set(func(r *fakeRunner) { r.working["run-1"] = true })
	got = fire()
	if r.startCount() != 1 || got.LastOutcome != "skipped" || !slices.Equal(got.Runs, []string{"run-1"}) {
		t.Fatalf("while the last run works: starts %d, %+v", r.startCount(), got)
	}

	due += day
	r.set(func(r *fakeRunner) { r.working["run-1"] = false; r.gone = []string{"run-1"} })
	got = fire()
	if r.startCount() != 2 || got.LastOutcome != "started" || got.LastThreadID != "run-2" || !slices.Equal(got.Runs, []string{"run-2"}) {
		t.Fatalf("after a run was closed: %+v", got)
	}
	if last := r.pruned[len(r.pruned)-1]; !slices.Equal(last, []string{"run-1", "run-2"}) {
		t.Fatalf("pruned from %v, want both runs", last)
	}

	due += day
	r.set(func(r *fakeRunner) { r.gone = nil; r.startErr = errors.New("no worktree") })
	got = fire()
	if got.LastOutcome != "failed" || got.Error != "no worktree" || !slices.Equal(got.Runs, []string{"run-2"}) {
		t.Fatalf("after a failed start: %+v", got)
	}

	due += day
	m.SetScheduleRunner(nil)
	got = fire()
	if got.LastOutcome != "failed" || got.Error == "" {
		t.Fatalf("without a runner: %+v", got)
	}
	if fa.thread() != nil {
		t.Fatal("a target-new firing started this thread's harness")
	}
}

// A one-off for a new thread is sent when its run starts, and failed when
// it cannot.
func TestTargetNewOneOff(t *testing.T) {
	for _, tc := range []struct {
		name   string
		err    error
		status string
	}{{"started", nil, "sent"}, {"failed", errors.New("no worktree"), "failed"}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st, err := store.Open(filepath.Join(t.TempDir(), "once.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer st.Close()
			m := newManager(st, t.Logf, &fakeAdapter{})
			defer m.Shutdown()
			a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
			if err != nil {
				t.Fatal(err)
			}
			r := &fakeRunner{startErr: tc.err}
			m.SetScheduleRunner(r)
			now := time.Now().UnixMilli()
			p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "once", Prompt: "once", DueAt: now + 60_000, TimeZone: "UTC", Target: proto.ScheduleTargetNew}, now)
			if err := m.FireSchedules(ctx, a.ID, p.DueAt); err != nil {
				t.Fatal(err)
			}
			if err := m.FireSchedules(ctx, a.ID, p.DueAt+1); err != nil {
				t.Fatal(err)
			}
			got := scheduled(t, a, p.ID)
			if got.Status != tc.status || got.LastOutcome != tc.name || len(r.starts) > 1 {
				t.Fatalf("%+v, starts %d", got, len(r.starts))
			}
		})
	}
}

// A repeating schedule that came due while firings could not go out fires
// once for its latest occurrence within the grace, however stale its stored
// due time, and carries on from the occurrence after. Only when even the
// latest is over the grace is it missed.
func TestRepeatingScheduleCatchUpFiresTheLatestOccurrence(t *testing.T) {
	const zone = "UTC"
	for _, tc := range []struct {
		name, cron, created, now string
		fired, next, lastAt      string // wall times; fired "" = missed
	}{
		{"quarter-hourly", "*/15 * * * *", "2027-01-04 08:50", "2027-01-04 10:10", "2027-01-04 10:00", "2027-01-04 10:15", "2027-01-04 10:00"},
		{"every minute after a month", "* * * * *", "2027-01-04 08:50", "2027-02-03 08:50", "2027-02-03 08:50", "2027-02-03 08:51", "2027-02-03 08:50"},
		{"daily, latest over the grace", "0 9 * * *", "2027-01-04 08:50", "2027-01-05 10:10", "", "2027-01-06 09:00", "2027-01-04 09:00"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, fa, _ := newTestActor(t)
			ctx := context.Background()
			p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "rep", Prompt: "check", Cron: tc.cron, TimeZone: zone}, wallMillis(t, zone, tc.created))
			now := wallMillis(t, zone, tc.now)
			for range 2 {
				if err := a.scheduleTick(ctx, now); err != nil {
					t.Fatal(err)
				}
			}
			got := scheduled(t, a, p.ID)
			notices := scheduleNoticeTexts(t, a)
			if tc.fired == "" {
				noFiring(t, fa)
				if got.LastOutcome != "missed" || len(notices) != 1 {
					t.Fatalf("%+v, notices %v; want missed with one notice and no firing", got, notices)
				}
			} else {
				if in := firedPrompt(t, fa); in.Text != "check" {
					t.Fatalf("prompt = %q", in.Text)
				}
				noFiring(t, fa)
				if got.LastOutcome != "sent" || len(notices) != 0 {
					t.Fatalf("%+v, notices %v; want sent with no notice", got, notices)
				}
			}
			if got.Status != "pending" || got.LastFiredAt != wallMillis(t, zone, tc.lastAt) || got.DueAt != wallMillis(t, zone, tc.next) {
				t.Fatalf("after catch-up: %+v; want last %s, next %s", got, tc.lastAt, tc.next)
			}
		})
	}
}

// At firing, a person's schedule restores the settings it was made with; an
// agent's goes out with the thread as it now is, so it cannot undo a mode
// the user narrowed after the agent scheduled it.
func TestAgentScheduleFiresWithTheThreadsCurrentMode(t *testing.T) {
	for _, tc := range []struct {
		by, want string
	}{{"", "bypassPermissions"}, {proto.ScheduleByAgent, "plan"}} {
		t.Run(cmp.Or(tc.by, "human"), func(t *testing.T) {
			a, fa, _ := newTestActor(t)
			ctx := context.Background()
			if err := a.SetMode(ctx, "bypassPermissions"); err != nil {
				t.Fatal(err)
			}
			p := scheduleInput("later")
			p.By = tc.by
			if _, err := a.Schedule(ctx, p); err != nil {
				t.Fatal(err)
			}
			if err := a.SetMode(ctx, "plan"); err != nil {
				t.Fatal(err)
			}
			if err := a.scheduleTick(ctx, p.DueAt); err != nil {
				t.Fatal(err)
			}
			firedPrompt(t, fa)
			s, err := a.State(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if s.Mode != tc.want || fa.thread().currentMode() != tc.want {
				t.Fatalf("mode at firing = %q (harness %q), want %q", s.Mode, fa.thread().currentMode(), tc.want)
			}
		})
	}
}

// A target-new firing after which the cron has no next occurrence ends the
// schedule failed, and starts no run.
func TestTargetNewScheduleWithNoNextOccurrenceStartsNothing(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "last.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := newManager(st, t.Logf, &fakeAdapter{})
	defer m.Shutdown()
	a, err := m.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	r := &fakeRunner{}
	m.SetScheduleRunner(r)
	// 29 February 2096 is the last one for over five years: 2100 is not a
	// leap year, and the cron search gives up after five.
	p := scheduleAt(t, a, proto.ScheduledPrompt{ID: "leap", Prompt: "leap day", Cron: "0 0 29 2 *", TimeZone: "UTC", Target: proto.ScheduleTargetNew}, wallMillis(t, "UTC", "2096-01-01 00:00"))
	if p.DueAt != wallMillis(t, "UTC", "2096-02-29 00:00") {
		t.Fatalf("due %v", time.UnixMilli(p.DueAt).UTC())
	}
	if err := m.FireSchedules(ctx, a.ID, p.DueAt); err != nil {
		t.Fatal(err)
	}
	got := scheduled(t, a, p.ID)
	if r.startCount() != 0 || got.Status != "failed" || got.Error == "" {
		t.Fatalf("starts %d, %+v; want no run and the schedule failed", r.startCount(), got)
	}
}
