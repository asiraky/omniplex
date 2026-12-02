package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/asiraky/omniplex/internal/proto"
)

func TestThreadWorkIsStoredAndListed(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	mustCreateThread(t, s, "s2")

	if err := s.SetThreadWork(ctx, "s1", Work{A: 2, S: 1, F: 3}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Thread(ctx, "s1")
	if got.Work == nil || *got.Work != (Work{A: 2, S: 1, F: 3}) {
		t.Fatalf("row work %+v", got.Work)
	}
	list, err := s.ListThreads(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range list {
		switch m.ID {
		case "s1":
			if m.Work == nil || *m.Work != (Work{A: 2, S: 1, F: 3}) {
				t.Fatalf("listed work %+v", m.Work)
			}
		case "s2":
			if m.Work != nil {
				t.Fatalf("a thread with no work lists %+v", m.Work)
			}
		}
	}

	// All zero is no work at all.
	if err := s.SetThreadWork(ctx, "s1", Work{}); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Thread(ctx, "s1"); got.Work != nil {
		t.Fatalf("cleared work reads %+v", got.Work)
	}
	if err := s.SetThreadWork(ctx, "ghost", Work{A: 1}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("work of an unknown thread: %v", err)
	}
}

func TestZeroLiveWorkKeepsFailures(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"running", "failed", "both", "idle"} {
		mustCreateThread(t, s, id)
	}
	s.SetThreadWork(ctx, "running", Work{A: 1, S: 2, M: 1, W: 1})
	s.SetThreadWork(ctx, "failed", Work{F: 2})
	s.SetThreadWork(ctx, "both", Work{S: 4, F: 1})

	if err := s.ZeroLiveWork(ctx); err != nil {
		t.Fatal(err)
	}
	want := map[string]*Work{"running": nil, "failed": {F: 2}, "both": {F: 1}, "idle": nil}
	for id, w := range want {
		got, _ := s.Thread(ctx, id)
		if (got.Work == nil) != (w == nil) || (w != nil && *got.Work != *w) {
			t.Fatalf("%s: work %+v, want %+v", id, got.Work, w)
		}
	}
}

func TestAckWork(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	for range 5 {
		if _, err := s.Append(ctx, "s1", proto.Emit("message.chunk", map[string]any{"delta": "hi"})); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.AckWork(ctx, "ghost", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("acking an unknown thread: %v", err)
	}
	if err := s.AckWork(ctx, "s1", 4); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Thread(ctx, "s1"); got.WorkAckSeq != 4 {
		t.Fatalf("ack %d, want 4", got.WorkAckSeq)
	}
	// Never backwards: a device acking late undoes nothing.
	if err := s.AckWork(ctx, "s1", 2); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Thread(ctx, "s1"); got.WorkAckSeq != 4 {
		t.Fatalf("ack moved back to %d", got.WorkAckSeq)
	}
	// Never past the head: a failure still to come is not dismissed.
	if err := s.AckWork(ctx, "s1", 99); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Thread(ctx, "s1"); got.WorkAckSeq != 5 {
		t.Fatalf("ack %d, want capped at the head, 5", got.WorkAckSeq)
	}
}

// A database from before the cursor existed acknowledges everything it holds,
// so the upgrade does not greet the user with every failure ever.
func TestWorkAckSeqBackfillsToTheHead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	for range 3 {
		s.Append(ctx, "s1", proto.Emit("message.chunk", map[string]any{"delta": "hi"}))
	}
	if _, err := s.db.Exec(`ALTER TABLE threads DROP COLUMN work_ack_seq`); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got, _ := s.Thread(ctx, "s1"); got.WorkAckSeq != 3 {
		t.Fatalf("backfilled ack %d, want the head, 3", got.WorkAckSeq)
	}
	// Reopening does not backfill again.
	s.Append(ctx, "s1", proto.Emit("message.chunk", map[string]any{"delta": "hi"}))
	s.Close()
	s, _ = Open(path)
	defer s.Close()
	if got, _ := s.Thread(ctx, "s1"); got.WorkAckSeq != 3 {
		t.Fatalf("ack %d after a reopen, want 3", got.WorkAckSeq)
	}
}
