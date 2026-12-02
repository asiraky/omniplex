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

func newBusManager(t *testing.T, ids ...string) (*Manager, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "bus.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	for _, id := range ids {
		if err := st.CreateThread(context.Background(), store.ThreadMeta{ID: id, Cwd: "/tmp", Harness: "h", Phase: "idle"}); err != nil {
			t.Fatal(err)
		}
	}
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	t.Cleanup(mgr.Shutdown)
	return mgr, st
}

// pings counts the pings on ch within d, draining the changes after each and
// noting when each came.
func pings(mgr *Manager, sub string, ch chan struct{}, d time.Duration) (at []time.Duration, ids [][]string) {
	start := time.Now()
	deadline := time.After(d)
	for {
		select {
		case <-ch:
			at = append(at, time.Since(start))
			got, _ := mgr.TakeListChanges(sub)
			ids = append(ids, got)
		case <-deadline:
			return at, ids
		}
	}
}

func TestListChangesNameTheirThreads(t *testing.T) {
	mgr, _ := newBusManager(t, "a", "b", "c")
	sub, ch := mgr.SubscribeListChanges()
	defer mgr.UnsubscribeList(sub)

	ctx := context.Background()
	if err := mgr.SetThreadPinned(ctx, "c", true); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.RenameThread(ctx, "a", "renamed"); err != nil {
		t.Fatal(err)
	}
	<-ch
	ids, all := mgr.TakeListChanges(sub)
	if all || len(ids) != 2 || ids[0] != "a" || ids[1] != "c" {
		t.Fatalf("changes %v all=%v, want [a c]", ids, all)
	}
	if ids, all := mgr.TakeListChanges(sub); all || len(ids) != 0 {
		t.Fatalf("taken twice: %v all=%v", ids, all)
	}

	mgr.NotifyList()
	<-ch
	if _, all := mgr.TakeListChanges(sub); !all {
		t.Fatal("a change naming no thread must resync the whole list")
	}
}

func TestASubscriberFarBehindResyncs(t *testing.T) {
	mgr, _ := newBusManager(t)
	sub, _ := mgr.SubscribeListChanges()
	defer mgr.UnsubscribeList(sub)
	for i := range listDirtyCap + 1 {
		mgr.NotifyThread(string(rune('a'+i%26)) + string(rune('a'+i/26)))
	}
	if ids, all := mgr.TakeListChanges(sub); !all || len(ids) != 0 {
		t.Fatalf("got %d ids all=%v, want a resync", len(ids), all)
	}
}

func TestRollupChangesAreDebouncedPerThread(t *testing.T) {
	mgr, _ := newBusManager(t, "a", "b")
	sub, ch := mgr.SubscribeListChanges()
	defer mgr.UnsubscribeList(sub)

	// A burst on one thread: the first goes out at once, the rest together
	// once the debounce has passed.
	go func() {
		for range 20 {
			mgr.NotifyRollup("a")
			time.Sleep(10 * time.Millisecond)
		}
	}()
	at, ids := pings(mgr, sub, ch, RollupDebounce+400*time.Millisecond)
	if len(at) != 2 {
		t.Fatalf("%d pings at %v, want 2", len(at), at)
	}
	if at[0] > RollupDebounce/2 {
		t.Fatalf("the first rollup change waited %v", at[0])
	}
	if gap := at[1] - at[0]; gap < RollupDebounce-50*time.Millisecond {
		t.Fatalf("second ping %v after the first, want about %v", gap, RollupDebounce)
	}
	for _, got := range ids {
		if len(got) != 1 || got[0] != "a" {
			t.Fatalf("changes %v, want [a]", ids)
		}
	}

	// Another thread is not held back by the first one's debounce.
	mgr.NotifyRollup("a")
	mgr.NotifyRollup("b")
	select {
	case <-ch:
	case <-time.After(RollupDebounce / 2):
		t.Fatal("b's first rollup change waited on a's debounce")
	}
	if got, _ := mgr.TakeListChanges(sub); len(got) != 1 || got[0] != "b" {
		t.Fatalf("changes %v, want [b]", got)
	}
}

func TestARowChangeIsNotHeldByTheDebounce(t *testing.T) {
	mgr, _ := newBusManager(t, "a")
	sub, ch := mgr.SubscribeListChanges()
	defer mgr.UnsubscribeList(sub)

	mgr.NotifyRollup("a")
	<-ch
	mgr.TakeListChanges(sub)
	mgr.NotifyRollup("a") // held
	mgr.NotifyThread("a") // goes now, and takes the held one with it
	select {
	case <-ch:
	case <-time.After(RollupDebounce / 2):
		t.Fatal("a row change waited on the rollup debounce")
	}
	mgr.TakeListChanges(sub)
	at, _ := pings(mgr, sub, ch, RollupDebounce+200*time.Millisecond)
	if len(at) != 0 {
		t.Fatalf("the held rollup change went out again after the row change carried it: %v", at)
	}
}

func TestPingOnlySubscribersSkipRollups(t *testing.T) {
	mgr, _ := newBusManager(t, "a")
	sub, ch := mgr.SubscribeList()
	defer mgr.UnsubscribeList(sub)
	mgr.NotifyRollup("a")
	select {
	case <-ch:
		t.Fatal("a rollup change pinged a subscriber that reads no rollups")
	case <-time.After(50 * time.Millisecond):
	}
	mgr.NotifyThread("a")
	select {
	case <-ch:
	case <-time.After(time.Second):
		t.Fatal("a row change did not ping")
	}
}

func TestRowMatchesTheList(t *testing.T) {
	mgr, st := newBusManager(t, "a", "b")
	ctx := context.Background()
	if _, err := st.Append(ctx, "b", proto.Emit(proto.PromptScheduled, proto.ScheduledPrompt{ID: "s1", Prompt: "later", DueAt: time.Now().Add(time.Hour).UnixMilli(), Status: "pending"})); err != nil {
		t.Fatal(err)
	}
	list, err := mgr.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range list {
		got, err := mgr.Row(ctx, want.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.ID != want.ID || got.Attention != want.Attention || got.ScheduledCount != want.ScheduledCount || got.Phase != want.Phase || got.Title != want.Title {
			t.Fatalf("row %+v, list has %+v", got, want)
		}
	}
	if _, err := mgr.Row(ctx, "gone"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row of a missing thread: %v, want ErrNotFound", err)
	}
}
