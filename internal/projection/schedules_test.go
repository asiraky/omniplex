package projection

import (
	"testing"

	"github.com/asiraky/omniplex/internal/proto"
)

func scheduleNotices(s *State) []Item {
	var out []Item
	for _, it := range s.Items {
		if it.Kind == ItemNotice && it.NoticeKind == "schedule" {
			out = append(out, it)
		}
	}
	return out
}

// A repeating schedule's firing starts a turn without sending the schedule:
// it is already pending for its next firing. The turn failing is recorded
// on it, and it keeps that next firing.
func TestRepeatingScheduleTurnLeavesItPending(t *testing.T) {
	s := New("s1")
	s.Apply(event(t, 1, proto.PromptScheduled, proto.ScheduledPrompt{ID: "daily", Revision: 3, Cron: "0 9 * * *", DueAt: 900, Status: "pending", LastFiredAt: 800, LastOutcome: "sent"}))
	s.Apply(event(t, 2, proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", QueueID: "daily", Prompt: "check"}))
	got := s.Scheduled[0]
	if got.Status != "pending" || got.DueAt != 900 || got.TurnID != "t1" {
		t.Fatalf("after start = %+v; want pending for 900, turn t1", got)
	}
	s.Apply(event(t, 3, proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t1", StopReason: proto.StopError, Error: "boom"}))
	got = s.Scheduled[0]
	if got.Status != "pending" || got.DueAt != 900 || got.LastOutcome != "failed" || got.Error != "boom" {
		t.Fatalf("after failure = %+v; want pending for 900, failed boom", got)
	}

	// A one-off is still sent by its turn, and failed by its failure.
	s.Apply(event(t, 4, proto.PromptScheduled, proto.ScheduledPrompt{ID: "once", Revision: 2, DueAt: 950, Status: "ready"}))
	s.Apply(event(t, 5, proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", QueueID: "once", Prompt: "go"}))
	if got := s.Scheduled[1]; got.Status != "sent" {
		t.Fatalf("one-off after start = %+v; want sent", got)
	}
	s.Apply(event(t, 6, proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t2", StopReason: proto.StopError, Error: "nope"}))
	if got := s.Scheduled[1]; got.Status != "failed" {
		t.Fatalf("one-off after failure = %+v; want failed", got)
	}
}

// Closing a thread cancels what has yet to fire, and leaves the record of
// what already did.
func TestThreadClosedCancelsSchedules(t *testing.T) {
	s := New("s1")
	s.Apply(event(t, 1, proto.PromptScheduled, proto.ScheduledPrompt{ID: "a", Revision: 1, Cron: "0 9 * * *", Status: "pending"}))
	s.Apply(event(t, 2, proto.PromptScheduled, proto.ScheduledPrompt{ID: "b", Revision: 2, Status: "ready"}))
	s.Apply(event(t, 3, proto.PromptScheduled, proto.ScheduledPrompt{ID: "c", Revision: 3, Status: "sent"}))
	s.Apply(event(t, 4, proto.ThreadClosed, proto.ThreadClosedPayload{Reason: "done"}))
	want := map[string]string{"a": "cancelled", "b": "cancelled", "c": "sent"}
	for _, p := range s.Scheduled {
		if p.Status != want[p.ID] {
			t.Fatalf("%s = %s, want %s", p.ID, p.Status, want[p.ID])
		}
	}
}

// Each missed firing is one warning line in the thread, carrying the
// schedule's account of it; records of the same firing, and a usage-limit
// continuation's misses, add none.
func TestMissedFiringIsOneNotice(t *testing.T) {
	s := New("s1")
	daily := proto.ScheduledPrompt{ID: "daily", Revision: 1, Cron: "0 9 * * *", DueAt: 1000, Status: "pending"}
	s.Apply(event(t, 1, proto.PromptScheduled, daily))
	if n := len(scheduleNotices(s)); n != 0 {
		t.Fatalf("notices before a miss = %d", n)
	}

	daily.Revision, daily.DueAt, daily.LastFiredAt, daily.LastOutcome, daily.Error = 2, 2000, 1000, "missed", "missed the 1000 one"
	s.Apply(event(t, 2, proto.PromptScheduled, daily))
	notices := scheduleNotices(s)
	if len(notices) != 1 || notices[0].Text != daily.Error || notices[0].Level != proto.NotifyWarning {
		t.Fatalf("notices after a miss = %+v", notices)
	}

	// An edit keeps the record of the last firing: no new line.
	daily.Revision, daily.Prompt = 3, "edited"
	s.Apply(event(t, 3, proto.PromptScheduled, daily))
	if n := len(scheduleNotices(s)); n != 1 {
		t.Fatalf("notices after an edit = %d, want 1", n)
	}

	// The next firing missed too is a line of its own.
	daily.Revision, daily.DueAt, daily.LastFiredAt, daily.Error = 4, 3000, 2000, "missed the 2000 one"
	s.Apply(event(t, 4, proto.PromptScheduled, daily))
	if notices := scheduleNotices(s); len(notices) != 2 || notices[1].Text != daily.Error {
		t.Fatalf("notices after a second miss = %+v", notices)
	}

	// A one-off missed is a line too.
	s.Apply(event(t, 5, proto.PromptScheduled, proto.ScheduledPrompt{ID: "once", Revision: 1, DueAt: 500, Status: "pending"}))
	s.Apply(event(t, 6, proto.PromptScheduled, proto.ScheduledPrompt{ID: "once", Revision: 2, DueAt: 500, Status: "missed", LastFiredAt: 500, LastOutcome: "missed", Error: "missed once"}))
	if n := len(scheduleNotices(s)); n != 3 {
		t.Fatalf("notices after a one-off miss = %d, want 3", n)
	}

	s.Apply(event(t, 7, proto.PromptScheduled, proto.ScheduledPrompt{ID: "limit-t1", Kind: proto.ScheduleLimit, Revision: 2, DueAt: 500, Status: "missed", LastFiredAt: 500, LastOutcome: "missed", Error: "late"}))
	if n := len(scheduleNotices(s)); n != 3 {
		t.Fatalf("notices after a continuation's miss = %d, want 3", n)
	}
}
