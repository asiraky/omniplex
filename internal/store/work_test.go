package store

import (
	"context"
	"errors"
	"testing"
)

func TestThreadWorkIsStoredAndListed(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	mustCreateThread(t, s, "s2")

	if err := s.SetThreadWork(ctx, "s1", Work{A: 2, S: 1, W: 3}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Thread(ctx, "s1")
	if got.Work == nil || *got.Work != (Work{A: 2, S: 1, W: 3}) {
		t.Fatalf("row work %+v", got.Work)
	}
	list, err := s.ListThreads(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range list {
		switch m.ID {
		case "s1":
			if m.Work == nil || *m.Work != (Work{A: 2, S: 1, W: 3}) {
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

func TestZeroLiveWorkClearsEveryRow(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "running")
	mustCreateThread(t, s, "idle")
	s.SetThreadWork(ctx, "running", Work{A: 1, S: 2, M: 1, W: 1})

	if err := s.ZeroLiveWork(ctx); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"running", "idle"} {
		if got, _ := s.Thread(ctx, id); got.Work != nil {
			t.Fatalf("%s: work %+v, want none", id, got.Work)
		}
	}
}
