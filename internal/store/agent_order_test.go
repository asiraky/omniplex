package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/project"
)

// openAgentStore is a test store with the project p1 to make agents in.
func openAgentStore(t *testing.T) *Store {
	t.Helper()
	s := openTestStore(t)
	if err := s.CreateProject(context.Background(), project.Project{ID: "p1", Name: "P"}); err != nil {
		t.Fatalf("create project: %v", err)
	}
	return s
}

func mustCreateAgent(t *testing.T, s *Store, name string) Agent {
	t.Helper()
	a, err := s.CreateAgent(context.Background(), Agent{ProjectID: "p1", Name: name, Harness: "claude", Workspace: "local"}, "", "", "")
	if err != nil {
		t.Fatalf("create agent %s: %v", name, err)
	}
	return a
}

func agentNames(t *testing.T, s *Store) []string {
	t.Helper()
	list, err := s.ListAgents(context.Background())
	if err != nil {
		t.Fatalf("list agents: %v", err)
	}
	names := make([]string, len(list))
	for i, a := range list {
		names[i] = a.Name
	}
	return names
}

func TestSetAgentPinned(t *testing.T) {
	s := openAgentStore(t)
	ctx := context.Background()
	a := mustCreateAgent(t, s, "a")
	if a.Pinned {
		t.Fatalf("a new agent starts pinned: %+v", a)
	}
	if err := s.SetAgentPinned(ctx, a.ID, true); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.ListAgents(ctx); len(list) != 1 || !list[0].Pinned || list[0].Position != a.Position {
		t.Fatalf("after pin = %+v, want pinned in place", list)
	}
	if err := s.SetAgentPinned(ctx, a.ID, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Agent(ctx, a.ID); got.Pinned {
		t.Fatalf("after unpin = %+v", got)
	}
	if err := s.SetAgentPinned(ctx, "ghost", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("pinning an unknown agent: got %v, want ErrNotFound", err)
	}
	if err := s.SetAgentPosition(ctx, "ghost", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("moving an unknown agent: got %v, want ErrNotFound", err)
	}
}

func TestSetAgentPositionReordersTheList(t *testing.T) {
	s := openAgentStore(t)
	ctx := context.Background()
	byName := map[string]Agent{}
	for _, n := range []string{"a", "b", "c"} {
		byName[n] = mustCreateAgent(t, s, n)
	}
	if got, want := agentNames(t, s), []string{"c", "b", "a"}; !slices.Equal(got, want) {
		t.Fatalf("order = %v, want newest on top %v", got, want)
	}
	if err := s.SetAgentPosition(ctx, byName["a"].ID, (byName["c"].Position+byName["b"].Position)/2); err != nil {
		t.Fatal(err)
	}
	if got, want := agentNames(t, s), []string{"c", "a", "b"}; !slices.Equal(got, want) {
		t.Fatalf("order = %v, want %v", got, want)
	}
	for _, n := range []string{"b", "c"} {
		if got, _ := s.Agent(ctx, byName[n].ID); got.Position != byName[n].Position {
			t.Fatalf("moving a rewrote %s: %v -> %v", n, byName[n].Position, got.Position)
		}
	}
}

// Threads and agents share one order, so whichever is created last lands
// above everything, private threads included.
func TestNewThreadsAndAgentsLandAboveEachOther(t *testing.T) {
	s := openAgentStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "t1")
	priv := ephemeral.NewID()
	mustCreateThread(t, s, priv)
	a := mustCreateAgent(t, s, "a")
	for _, id := range []string{"t1", priv} {
		if m, _ := s.Thread(ctx, id); a.Position >= m.Position {
			t.Fatalf("new agent at %v, not above thread %s at %v", a.Position, id, m.Position)
		}
	}
	b := mustCreateAgent(t, s, "b")
	if b.Position >= a.Position {
		t.Fatalf("second agent at %v, not above the first at %v", b.Position, a.Position)
	}
	mustCreateThread(t, s, "t2")
	if m, _ := s.Thread(ctx, "t2"); m.Position >= b.Position {
		t.Fatalf("new thread at %v, not above agent at %v", m.Position, b.Position)
	}
	b2 := mustCreateAgent(t, s, "c")
	priv2 := ephemeral.NewID()
	mustCreateThread(t, s, priv2)
	if m, _ := s.Thread(ctx, priv2); m.Position >= b2.Position {
		t.Fatalf("new private thread at %v, not above agent at %v", m.Position, b2.Position)
	}
}

// An agents table from before the user could pin or order agents opens with
// the order it had, oldest first with the id breaking a tie, and reopening
// does not backfill over what the user has arranged since.
func TestOpenBackfillsAgentPositionInTheOldOrder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		schema,
		`CREATE TABLE agents (
		  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, harness TEXT NOT NULL,
		  instance TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '',
		  mode TEXT NOT NULL DEFAULT '', folder_id TEXT NOT NULL DEFAULT '', workspace TEXT NOT NULL DEFAULT 'local',
		  compact_at INTEGER NOT NULL DEFAULT 0, kickoff TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL DEFAULT '',
		  live_prompt_rev INTEGER NOT NULL DEFAULT 0, live_compact_rev INTEGER NOT NULL DEFAULT 0,
		  restart_pending INTEGER NOT NULL DEFAULT 0, log_version INTEGER NOT NULL DEFAULT 0,
		  raw_log INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, archived_at INTEGER NOT NULL DEFAULT 0)`,
		`INSERT INTO agents (id, project_id, name, harness, created_at) VALUES
			('newest', 'p1', 'newest', 'h', 3),
			('tie-b', 'p1', 'tie-b', 'h', 2),
			('tie-a', 'p1', 'tie-a', 'h', 2),
			('oldest', 'p1', 'oldest', 'h', 1)`,
		// A database that already ordered its threads: those made since their
		// own backfill took MIN-1, so the floor is below zero by now.
		`ALTER TABLE threads ADD COLUMN position REAL NOT NULL DEFAULT 0`,
		`INSERT INTO threads (id, cwd, harness, created_at, updated_at, phase, position) VALUES
			('t-old', '/w', 'h', 1, 1, 'idle', 0),
			('t-new', '/w', 'h', 2, 1, 'idle', -7)`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	raw.Close()

	s, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	want := []string{"oldest", "tie-a", "tie-b", "newest"}
	if got := agentNames(t, s); !slices.Equal(got, want) {
		t.Fatalf("order after backfill = %v, want %v", got, want)
	}
	list, _ := s.ListAgents(context.Background())
	for i := 1; i < len(list); i++ {
		if list[i].Position <= list[i-1].Position {
			t.Fatalf("backfill left positions that do not order on their own: %+v", list)
		}
	}
	// No agent may share a number with a thread, or a drop between the two
	// has no midpoint to land on.
	threads, _ := s.ListThreads(context.Background())
	for _, a := range list {
		for _, th := range threads {
			if a.Position >= th.Position {
				t.Fatalf("agent %s at %v is not above thread %s at %v", a.ID, a.Position, th.ID, th.Position)
			}
		}
	}

	ctx := context.Background()
	if err := s.SetAgentPosition(ctx, "newest", -100); err != nil {
		t.Fatal(err)
	}
	if err := s.SetAgentPinned(ctx, "tie-a", true); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err = Open(path); err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s.Close()
	if got, want := agentNames(t, s), []string{"newest", "oldest", "tie-a", "tie-b"}; !slices.Equal(got, want) {
		t.Fatalf("reopening re-ran the backfill: %v, want %v", got, want)
	}
	if a, _ := s.Agent(ctx, "tie-a"); !a.Pinned {
		t.Fatalf("pin lost on reopen: %+v", a)
	}
}
