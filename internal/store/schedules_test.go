package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/asiraky/omniplex/internal/proto"
)

// A one-off's turn starting sends it; a repeating schedule's does not: it
// moved on to its next firing just before, and stays due then.
func TestScheduleIndexTurnStartSendsOnlyOneOffs(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "s.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	if err := st.CreateThread(ctx, ThreadMeta{ID: "t", Cwd: "/x", Harness: "fake", CreatedAt: 1, UpdatedAt: 1, Phase: "idle"}); err != nil {
		t.Fatal(err)
	}
	for _, em := range []proto.Emission{
		proto.Emit(proto.PromptScheduled, proto.ScheduledPrompt{ID: "once", DueAt: 100, Status: "ready"}),
		proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", QueueID: "once"}),
		proto.Emit(proto.PromptScheduled, proto.ScheduledPrompt{ID: "daily", Cron: "0 9 * * *", DueAt: 500, Status: "pending", LastFiredAt: 200}),
		proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", QueueID: "daily"}),
	} {
		if _, err := st.Append(ctx, "t", em); err != nil {
			t.Fatal(err)
		}
	}
	if due, err := st.DueScheduleThreads(ctx, 499); err != nil || len(due) != 0 {
		t.Fatalf("due before the next firing = %v, %v; want none", due, err)
	}
	if due, err := st.DueScheduleThreads(ctx, 500); err != nil || len(due) != 1 {
		t.Fatalf("due at the next firing = %v, %v; want the thread", due, err)
	}
	if n, err := st.ScheduleCount(ctx, "t"); err != nil || n != 1 {
		t.Fatalf("pending schedules = %d, %v; want the repeating one", n, err)
	}
}
