package thread

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

func digestQueued(t *testing.T, a *Actor) int {
	t.Helper()
	d, err := a.Digest(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return d.Queued
}

// TestSteeredPromptCountsUntilTheHarnessReadsIt: a prompt the harness takes
// mid-turn is reported as steered, and still to run until the harness reads
// it into the turn.
func TestSteeredPromptCountsUntilTheHarnessReadsIt(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true})
	ctx := context.Background()

	first, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	if n := digestQueued(t, actor); n != 0 {
		t.Fatalf("digest queued with only the running turn = %d, want 0", n)
	}

	res, err := actor.Prompt(ctx, "now", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Steered || !res.Queued() || res.TurnID != "" {
		t.Fatalf("prompt mid-turn = %+v, want steered under a queue id", res)
	}
	if in := nextInput(t, fa.thread()); in.QueueID != res.QueueID {
		t.Fatalf("harness got %+v, want the steer", in)
	}
	if n := digestQueued(t, actor); n != 1 {
		t.Fatalf("digest queued before the harness read the steer = %d, want 1", n)
	}

	fa.thread().emit(proto.Emit(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: res.QueueID, TurnID: first.TurnID}))
	waitFor(t, func() bool { return digestQueued(t, actor) == 0 })
}

// TestQueuedPromptIsNotSteered: a prompt that waits for the turn to end,
// because it asked to or because the harness cannot take one mid-turn, is
// not reported as steered, and counts as still to run until its own turn
// starts.
func TestQueuedPromptIsNotSteered(t *testing.T) {
	cases := []struct {
		name     string
		fa       *fakeAdapter
		delivery string
	}{
		{"queue delivery on a steering harness", &fakeAdapter{steer: true}, proto.DeliveryQueue},
		{"harness that cannot steer", &fakeAdapter{}, proto.DeliveryDefault},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			actor, fa, _ := newTestActorWith(t, tc.fa)
			ctx := context.Background()

			first, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman)
			if err != nil {
				t.Fatal(err)
			}
			nextInput(t, fa.thread())
			res, err := actor.PromptWith(ctx, "later", nil, tc.delivery, proto.OriginHuman, "", nil)
			if err != nil {
				t.Fatal(err)
			}
			if res.Steered || !res.Queued() {
				t.Fatalf("prompt mid-turn = %+v, want queued and not steered", res)
			}
			noPrompt(t, fa.thread().prompts, 50*time.Millisecond)
			if n := digestQueued(t, actor); n != 1 {
				t.Fatalf("digest queued = %d, want 1", n)
			}

			fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: first.TurnID, StopReason: proto.StopEndTurn}))
			if in := nextInput(t, fa.thread()); in.Text != "later" {
				t.Fatalf("after the turn = %+v, want the queued prompt", in)
			}
			waitFor(t, func() bool { return digestQueued(t, actor) == 0 })
		})
	}
}

// TestRefusedSteerIsNotSteered: a steer the harness refuses falls back to
// the queue, and is reported as queued, not steered.
func TestRefusedSteerIsNotSteered(t *testing.T) {
	actor, fa, _ := newTestActorWith(t, &fakeAdapter{steer: true, steerRefuse: errors.New("pipe closed")})
	ctx := context.Background()

	if _, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	res, err := actor.Prompt(ctx, "now", nil, proto.OriginHuman)
	if err != nil {
		t.Fatal(err)
	}
	if res.Steered || !res.Queued() {
		t.Fatalf("refused steer = %+v, want queued and not steered", res)
	}
	if n := digestQueued(t, actor); n != 1 {
		t.Fatalf("digest queued = %d, want 1", n)
	}
}

// TestHeldPromptIsNotCountedAsQueued: a prompt waiting on a human, held by a
// restart or behind a usage limit, is not one the thread will run on its
// own. A steer past the hold still is; a refused steer that falls in behind
// it is not.
func TestHeldPromptIsNotCountedAsQueued(t *testing.T) {
	t.Run("held by a restart", func(t *testing.T) {
		r := restartWithQueue(t, &fakeAdapter{steer: true})
		ctx := context.Background()
		if s, _ := r.actor.State(ctx); len(s.Queued) != 1 || !s.Queued[0].Held {
			t.Fatalf("queue after restart = %+v, want one held prompt", s.Queued)
		}
		if n := digestQueued(t, r.actor); n != 0 {
			t.Fatalf("digest queued with only a held prompt = %d, want 0", n)
		}

		res, err := r.actor.Prompt(ctx, "steer me", nil, proto.OriginHuman)
		if err != nil || !res.Steered || res.Held {
			t.Fatalf("prompt mid-turn past the hold = %+v, %v; want steered", res, err)
		}
		nextInput(t, r.fa.thread())
		if n := digestQueued(t, r.actor); n != 1 {
			t.Fatalf("digest queued with a held prompt and a steer = %d, want 1", n)
		}
	})

	t.Run("refused steer behind a restart hold", func(t *testing.T) {
		r := restartWithQueue(t, &fakeAdapter{steer: true, steerRefuse: errors.New("pipe closed")})
		ctx := context.Background()
		res, err := r.actor.Prompt(ctx, "steer me", nil, proto.OriginHuman)
		if err != nil || res.Steered || !res.Held {
			t.Fatalf("refused steer = %+v, %v; want held behind the restart's prompt, not steered", res, err)
		}
		if s, _ := r.actor.State(ctx); len(s.Queued) != 2 {
			t.Fatalf("queue = %+v, want the held prompt and the refused steer", s.Queued)
		}
		if n := digestQueued(t, r.actor); n != 0 {
			t.Fatalf("digest queued with both held = %d, want 0", n)
		}
	})

	t.Run("queued behind a restart hold", func(t *testing.T) {
		r := restartWithQueue(t, &fakeAdapter{})
		res, err := r.actor.Prompt(context.Background(), "later", nil, proto.OriginHuman)
		if err != nil || !res.Held {
			t.Fatalf("prompt behind the hold = %+v, %v; want held", res, err)
		}
		if n := digestQueued(t, r.actor); n != 0 {
			t.Fatalf("digest queued with both held = %d, want 0", n)
		}
	})

	t.Run("held by a usage limit", func(t *testing.T) {
		actor, fa, _ := newTestActor(t)
		hitLimit(t, actor, fa.thread(), time.Now().Add(time.Hour).UnixMilli(), "after")
		if s, _ := actor.State(context.Background()); len(s.Queued) != 1 {
			t.Fatalf("queue after the limit = %+v, want the prompt kept", s.Queued)
		}
		if n := digestQueued(t, actor); n != 0 {
			t.Fatalf("digest queued behind a limit = %d, want 0", n)
		}
	})
}

// TestSteerLostWithTheHarnessIsNotCounted: a steer the harness took is gone
// when its process exits before reading it. It waits for whatever starts the
// thread next, so it no longer counts as still to run.
func TestSteerLostWithTheHarnessIsNotCounted(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &fakeAdapter{steer: true}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(mgr.Shutdown)
	ctx := context.Background()
	actor, err := mgr.Create(ctx, "fake", "", t.TempDir(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	if _, err := actor.Prompt(ctx, "first", nil, proto.OriginHuman); err != nil {
		t.Fatal(err)
	}
	nextInput(t, fa.thread())
	res, err := actor.Prompt(ctx, "now", nil, proto.OriginHuman)
	if err != nil || !res.Steered {
		t.Fatalf("prompt mid-turn = %+v, %v; want steered", res, err)
	}
	nextInput(t, fa.thread())
	if n := digestQueued(t, actor); n != 1 {
		t.Fatalf("digest queued before the exit = %d, want 1", n)
	}

	fa.thread().Close()
	var after *Actor
	waitFor(t, func() bool {
		a, err := mgr.View(ctx, actor.ID)
		if err != nil || a == actor {
			return false
		}
		after = a
		return true
	})
	if s, _ := after.State(ctx); len(s.Queued) != 1 {
		t.Fatalf("queue after the exit = %+v, want the steer kept for the next start", s.Queued)
	}
	if n := digestQueued(t, after); n != 0 {
		t.Fatalf("digest queued with no harness to read the steer = %d, want 0", n)
	}
}
