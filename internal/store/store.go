// Package store is the durable event log. It is the single source of truth;
// projections and snapshots are derived and may be rebuilt at any time.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	_ "modernc.org/sqlite"

	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/proto"
)

const schema = `
CREATE TABLE IF NOT EXISTS threads (
  id            TEXT PRIMARY KEY,
  cwd           TEXT NOT NULL,
  harness       TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  head_seq      INTEGER NOT NULL DEFAULT 0,
  phase         TEXT NOT NULL
);

` + projectsDDL + `
CREATE TABLE IF NOT EXISTS events (
  thread_id    TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  type          TEXT NOT NULL,
  payload       BLOB NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (thread_id, seq)
);

CREATE TABLE IF NOT EXISTS snapshots (
  thread_id    TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  state         BLOB NOT NULL,
  PRIMARY KEY (thread_id, seq)
);

CREATE TABLE IF NOT EXISTS commands (
  command_id    TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL,
  result        BLOB,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_prompts (
 thread_id TEXT NOT NULL,
 schedule_id TEXT NOT NULL,
 due_at INTEGER NOT NULL,
 status TEXT NOT NULL,
 PRIMARY KEY (thread_id, schedule_id)
);
CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_prompts(status, due_at);

CREATE INDEX IF NOT EXISTS events_type_time ON events(type, created_at);

` + delegationsDDL + `

` + toolCallIndexDDL + `
`

// dsnPragmas go in the DSN rather than through db.Exec because a pragma is
// per connection: one Exec reaches whichever pooled connection ran it, and
// every other connection keeps the defaults — a full fsync on each commit,
// in synchronous's case. journal_size_limit is what lets the WAL shrink back
// after a checkpoint instead of keeping its high-water mark on disk.
//
// auto_vacuum is not here: it lives in the file header, not the connection,
// and setting it on an incremental database writes that header, so each
// new connection would open a write transaction just to connect. It is set
// once, by convertToIncrementalVacuum.
const dsnPragmas = "?_pragma=busy_timeout(5000)" +
	"&_pragma=journal_mode(WAL)" +
	"&_pragma=synchronous(NORMAL)" +
	"&_pragma=journal_size_limit(67108864)"

// toolCallKey is the expression events_tool_body is built on, and ToolBody
// must say it the same way or the planner will not match it to the index. The
// CAST is deliberate: payload is a BLOB, and SQLite's json functions take a
// BLOB for JSONB, reading text JSON out of one only through a deprecated
// fallback. As TEXT it is plain JSON, whatever the bytes happen to look like.
const toolCallKey = `json_extract(CAST(payload AS TEXT), '$.toolCallId')`

// toolCallTypes are the rows that make up a tool call's body. The index
// predicate and the query must say this the same way, or the planner cannot
// prove the query only wants rows the index holds.
const toolCallTypes = `type IN ('tool_call.started', 'tool_call.updated')`

// toolCallIndexDDL finds one tool call's rows without reading the rest of the
// thread. Partial, so only tool call rows pay for it; seq last, so the rows
// come out in fold order with no sort. events_tool_call was its predecessor,
// over updates alone; Open drops it.
const toolCallIndexDDL = `CREATE INDEX IF NOT EXISTS events_tool_body ON events(thread_id, ` + toolCallKey + `, seq) WHERE ` + toolCallTypes + `;`

// ThreadMeta is the row-level view of a thread, enough for a thread list.
type ThreadMeta struct {
	ScheduledCount int    `json:"scheduledCount,omitempty"`
	ID             string `json:"id"`
	Cwd            string `json:"cwd"`
	Harness        string `json:"harness"`
	// ProviderInstance is the provider instance the thread was created under.
	// It sits alongside Harness rather than repurposing it, so existing rows
	// keep meaning what they say; empty is a row from before accounts, and
	// means the account whose id is Harness.
	ProviderInstance string `json:"providerInstance,omitempty"`
	Title            string `json:"title"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
	HeadSeq          int64  `json:"headSeq"`
	Phase            string `json:"phase"`
	// Attention is the derived whose-turn-is-it signal — see
	// projection.Attention. It is not a column: the thread manager fills it
	// from the live projection (or from Phase for a thread with no running
	// actor) when it serves a list. The stored row never holds it, so it can
	// never go stale in the database.
	Attention string `json:"attention,omitempty"`
	// TurnFailed is true when the thread's latest turn ended with stop reason
	// error — see projection.State.LastTurnFailed. A failed turn goes idle
	// just as a finished one does, so Attention alone cannot tell them apart.
	// Like Attention it is not a column: the thread manager fills it from the
	// live actor when it serves a list, and a thread with no actor leaves it
	// false.
	TurnFailed bool   `json:"turnFailed,omitempty"`
	ProjectID  string `json:"projectId,omitempty"`
	// FolderID is the project folder the thread works in. Empty in a project
	// means the thread's scope is everything: it starts in the home folder.
	FolderID      string `json:"folderId,omitempty"`
	Branch        string `json:"branch,omitempty"`
	Model         string `json:"model,omitempty"`
	Mode          string `json:"mode,omitempty"`
	Effort        string `json:"effort,omitempty"`
	ServiceTier   string `json:"serviceTier,omitempty"`
	WorkspaceMode string `json:"workspaceMode,omitempty"`
	// BaseRef is the ref a managed worktree was branched from, chosen per
	// thread. Empty falls back to the project's default base branch, which is
	// what every thread created before this field existed did.
	BaseRef string `json:"baseRef,omitempty"`
	// ParentID is the thread that delegated this one; empty for a thread the
	// user started.
	ParentID string `json:"parentId,omitempty"`
	// Pinned keeps the thread at the top of the sidebar. It is the user's own
	// marker, not lifecycle: nothing in the server reads it, it only syncs
	// across devices.
	Pinned bool `json:"pinned,omitempty"`
	// AgentID is the agent the thread runs for, "" for an ordinary thread.
	// Set when the thread is created and never changed.
	AgentID string `json:"agentId,omitempty"`
	// LastViewedSeq is the head the user had seen when they last looked at the
	// thread, on any paired device. HeadSeq beyond it means something happened
	// that nobody has read — the sidebar's unread signal. Stored, unlike
	// attention, because "seen" is a fact about the user, not derivable from
	// the log. Never omitted: zero is a meaning ("nothing read" — a fresh
	// thread, or an explicit mark-unread), not an absence.
	LastViewedSeq int64 `json:"lastViewedSeq"`
	// RequestSeq and RequestAt are the seq and time of the thread's latest
	// human request (see projection.State.RequestSeq). The server reads them
	// to tell whether the thread owes a done signal without opening it.
	RequestSeq int64 `json:"-"`
	RequestAt  int64 `json:"-"`
	// DoneSeq, AskSeq, FailSeq and UpdateSeq are the seqs of the latest
	// signal.raised of each kind: what the sidebar, toasts and pushes key on,
	// rather than the end of a turn. Zero is none raised yet.
	DoneSeq   int64 `json:"doneSeq,omitempty"`
	AskSeq    int64 `json:"askSeq,omitempty"`
	FailSeq   int64 `json:"failSeq,omitempty"`
	UpdateSeq int64 `json:"updateSeq,omitempty"`
	// NotifyText is what the latest notify said, clipped (see
	// notifyTextLimit), so a toast raised from the list diff can say it
	// without opening the thread. Empty once the person sends anything.
	NotifyText string `json:"notifyText,omitempty"`
	// Position is the user's own order for the sidebar, smallest first. A new
	// thread takes one below the smallest, so it lands at the top; after that
	// only the user moves it — activity, status and renames never do, which
	// is what lets the list be a map the user keeps in their head. Fractional
	// on purpose: a move writes the midpoint of its new neighbours, so
	// reordering one thread writes one row and nothing else shifts. Never
	// omitted: zero is a real place in the order.
	Position float64 `json:"position"`
	// Work is the thread's own running work, nil when there is none. Stored,
	// written by the thread's actor when it changes, so the failures it
	// counts outlive the actor; the live counts are zeroed when the server
	// starts, since nothing is running then.
	Work *Work `json:"work,omitempty"`
	// Awaiting is how many threads this one delegated still owe it a result.
	// Not a column: the orchestrator knows, and the manager asks it when it
	// serves a list.
	Awaiting int `json:"awaiting,omitempty"`
	// WorkAckSeq dismisses failed subagents: one that finished at or below
	// it is no longer counted in Work.F. Like LastViewedSeq, one cursor
	// shared by every device, and it only moves forward.
	WorkAckSeq int64 `json:"workAckSeq,omitempty"`
	// Private is a thread that is never written to disk: its rows live in the
	// store's in-memory database and are gone when the server stops. Read off
	// the id, not stored, so it cannot disagree with where the rows are.
	Private bool `json:"private,omitempty"`
	// Deleting is a thread whose teardown ends in its delete, set as the
	// delete starts and kept through cleanup_failed. Closing and deleting
	// share the cleaning phase, so this is what tells them apart: news of a
	// thread on its way out wakes nobody, and a restart finishes the delete.
	// DeleteWorktree is the delete's answer to removing the checkout.
	Deleting          bool            `json:"-"`
	DeleteWorktree    bool            `json:"-"`
	ProvisionScript   string          `json:"-"`
	DeprovisionScript string          `json:"-"`
	ProvisionResult   json.RawMessage `json:"-"`
}

// Store wraps the database. Writes are serialised through a single mutex-held
// connection; reads use the pool. The thread actor is the only writer per
// thread in-process, and this guards the cross-thread case.
//
// mem holds the private threads (see package ephemeral): every method that
// takes a thread id sends a private one there, and the thread list is both
// databases together. It is nil on the in-memory store itself.
type Store struct {
	db  *sql.DB
	mu  sync.Mutex
	mem *Store
	// path is the database file, "" for the in-memory store.
	path string
}

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path+dsnPragmas)
	if err != nil {
		return nil, err
	}
	convertToIncrementalVacuum(db)
	if err := renameSessionsToThreads(db, path); err != nil {
		db.Close()
		return nil, fmt.Errorf("rename sessions to threads: %w", err)
	}
	s, err := migrate(db)
	if err != nil {
		return nil, err
	}
	if s.mem, err = openMemory(); err != nil {
		db.Close()
		return nil, fmt.Errorf("open private store: %w", err)
	}
	s.path = path
	return s, nil
}

// openMemory is the database private threads live in. An in-memory SQLite
// database belongs to the connection that made it, so the pool is held to
// that one connection and never lets it go idle and close: a second
// connection, or a reopened first, would be a different, empty database.
func openMemory() (*Store, error) {
	db, err := sql.Open("sqlite", ":memory:?_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)
	return migrate(db)
}

// private routes a thread: the in-memory store when the thread is private,
// nil when its rows are on disk.
func (s *Store) private(threadID string) *Store {
	if s.mem != nil && ephemeral.Is(threadID) {
		return s.mem
	}
	return nil
}

// migrate brings an open database up to the current schema.
func migrate(db *sql.DB) (*Store, error) {
	if _, err := db.Exec(schema); err != nil {
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	for _, migration := range []string{
		`ALTER TABLE threads ADD COLUMN project_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN branch TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN model TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN mode TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN effort TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'local'`,
		`ALTER TABLE threads ADD COLUMN provision_script TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN deprovision_script TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN provision_result BLOB`,
		`ALTER TABLE threads ADD COLUMN provider_instance TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN base_ref TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN folder_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE projects ADD COLUMN home TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN service_tier TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN parent_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''`,
		// No backfill for the signal columns: a thread from before them has
		// raised nothing, and owes nothing either.
		`ALTER TABLE threads ADD COLUMN request_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN request_at INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN done_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN ask_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN notify_text TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE threads ADD COLUMN fail_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN update_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN delete_worktree INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE threads ADD COLUMN work TEXT NOT NULL DEFAULT ''`,
	} {
		if _, err := db.Exec(migration); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
			return nil, fmt.Errorf("migrate schema: %w", err)
		}
	}
	// last_viewed_seq gets its backfill in the same breath as the column: a
	// database upgraded today has been looked at for months, and defaulting to
	// zero would greet the user with a wall of unread dots. One transaction,
	// because the duplicate-column error is the only "already migrated"
	// signal: a crash between ALTER and UPDATE would otherwise leave the
	// column added but unbackfilled, and every later start would see the
	// duplicate and skip the backfill forever.
	if tx, err := db.Begin(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	} else if _, err := tx.Exec(`ALTER TABLE threads ADD COLUMN last_viewed_seq INTEGER NOT NULL DEFAULT 0`); err != nil {
		tx.Rollback()
		if !strings.Contains(err.Error(), "duplicate column name") {
			return nil, fmt.Errorf("migrate schema: %w", err)
		}
	} else if _, err := tx.Exec(`UPDATE threads SET last_viewed_seq = head_seq`); err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("backfill last_viewed_seq: %w", err)
	} else if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	// work_ack_seq likewise: a database upgraded today holds months of
	// failed jobs nobody needs told about, so every one of them is
	// acknowledged as of the upgrade.
	if tx, err := db.Begin(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	} else if _, err := tx.Exec(`ALTER TABLE threads ADD COLUMN work_ack_seq INTEGER NOT NULL DEFAULT 0`); err != nil {
		tx.Rollback()
		if !strings.Contains(err.Error(), "duplicate column name") {
			return nil, fmt.Errorf("migrate schema: %w", err)
		}
	} else if _, err := tx.Exec(`UPDATE threads SET work_ack_seq = head_seq`); err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("backfill work_ack_seq: %w", err)
	} else if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	// position likewise, and for the same crash-safety reason. The backfill
	// ranks the existing rows by the order the list used to have, newest
	// created first, so the first start after the upgrade shows the sidebar
	// exactly as the user left it.
	if tx, err := db.Begin(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	} else if _, err := tx.Exec(`ALTER TABLE threads ADD COLUMN position REAL NOT NULL DEFAULT 0`); err != nil {
		tx.Rollback()
		if !strings.Contains(err.Error(), "duplicate column name") {
			return nil, fmt.Errorf("migrate schema: %w", err)
		}
	} else if _, err := tx.Exec(`UPDATE threads SET position = (
		SELECT COUNT(*) FROM threads t
		WHERE t.created_at > threads.created_at OR (t.created_at = threads.created_at AND t.id > threads.id))`); err != nil {
		tx.Rollback()
		return nil, fmt.Errorf("backfill position: %w", err)
	} else if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	if err := importProjects(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("move projects to folders: %w", err)
	}
	// Usage is read from the harnesses' own transcripts now; the prices the
	// event-log aggregation froze per event have no reader.
	if _, err := db.Exec(`DROP TABLE IF EXISTS usage_pricing`); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	// Labels gave way to pinning. Nothing carries over: a label was a group,
	// a pin is not, so there is no faithful conversion. A database that never
	// had labels has no label_id column, and that error is the "already done"
	// signal.
	if _, err := db.Exec(`ALTER TABLE threads DROP COLUMN label_id`); err != nil && !strings.Contains(err.Error(), "no such column") {
		db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	if _, err := db.Exec(`DROP TABLE IF EXISTS labels`); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	// Superseded by events_tool_body, which covers tool_call.started too.
	if _, err := db.Exec(`DROP INDEX IF EXISTS events_tool_call`); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	// A claim with no result belongs to a command that was running when the
	// last process died. Nothing else would ever free it, and every retry of
	// that id would wait on it and fail: a prompt caught by a restart could
	// never be sent again under its id. The cost: a command the dead process
	// had already started runs again if it is retried, which beats never.
	if _, err := db.Exec(`DELETE FROM commands WHERE result IS NULL`); err != nil {
		db.Close()
		return nil, fmt.Errorf("free unfinished commands: %w", err)
	}
	s := &Store{db: db}
	if err := s.initAuth(); err != nil {
		return nil, fmt.Errorf("apply auth schema: %w", err)
	}
	if err := s.initPush(); err != nil {
		return nil, fmt.Errorf("apply push schema: %w", err)
	}
	if err := s.initAgents(); err != nil {
		return nil, fmt.Errorf("apply agents schema: %w", err)
	}
	return s, nil
}

// renameSessionsToThreads moves a database from before sessions were called
// threads: the table, every session_id column, and the event types. Snapshots
// are a cache holding the old field names, so they go and rebuild from the
// log. A database with no sessions table is new or already moved.
//
// The move is one way, so a copy of the database as it was goes beside it
// first, at path + ".before-threads". A binary from before the move cannot
// open a moved database, but trying leaves an empty sessions table behind
// (its CREATE TABLE IF NOT EXISTS); that one is dropped here, or a rolled
// back deploy could never roll forward again.
func renameSessionsToThreads(db *sql.DB, path string) error {
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('sessions', 'threads')`).Scan(&n); err != nil {
		return err
	}
	var hasSessions int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='sessions'`).Scan(&hasSessions); err != nil || hasSessions == 0 {
		return err
	}
	if n == 2 {
		var rows int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&rows); err != nil {
			return err
		}
		if rows > 0 {
			return fmt.Errorf("both sessions and threads tables hold rows; a pre-threads binary wrote to a moved database (the copy from before the move is %s.before-threads)", path)
		}
		_, err := db.Exec(`DROP TABLE sessions`)
		return err
	}
	// Copied under a temp name and renamed, so a restart that kills the copy
	// halfway leaves no partial file to be mistaken for a finished one.
	backup := path + ".before-threads"
	if _, err := os.Stat(backup); errors.Is(err, fs.ErrNotExist) {
		os.Remove(backup + ".tmp")
		if _, err := db.Exec(`VACUUM INTO ?`, backup+".tmp"); err != nil {
			return fmt.Errorf("copy the database before moving it: %w", err)
		}
		if err := os.Rename(backup+".tmp", backup); err != nil {
			return fmt.Errorf("copy the database before moving it: %w", err)
		}
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range []string{
		`ALTER TABLE sessions RENAME TO threads`,
		`ALTER TABLE events RENAME COLUMN session_id TO thread_id`,
		`ALTER TABLE snapshots RENAME COLUMN session_id TO thread_id`,
		`ALTER TABLE commands RENAME COLUMN session_id TO thread_id`,
		`ALTER TABLE scheduled_prompts RENAME COLUMN session_id TO thread_id`,
		`UPDATE events SET type = 'thread.' || substr(type, 9) WHERE type LIKE 'session.%'`,
		`DELETE FROM snapshots`,
	} {
		if _, err := tx.Exec(stmt); err != nil && !strings.Contains(err.Error(), "no such table") {
			return fmt.Errorf("%s: %w", stmt, err)
		}
	}
	return tx.Commit()
}

// Dir is the folder the database file is in: where what belongs beside the
// database (an agent's files, say) goes.
func (s *Store) Dir() string { return filepath.Dir(s.path) }

func (s *Store) Close() error {
	if s.mem != nil {
		s.mem.Close()
	}
	return s.db.Close()
}

// CreateThread inserts the thread, checking in the same transaction that its
// project is still there. That check is what makes DeleteProject's refusal
// hold: creating a thread reads the project long before it writes the row —
// probing the harness and resolving a workspace happen in between — and a
// delete landing in that gap would otherwise count zero threads, commit, and
// leave this insert to succeed against a project that no longer exists.
func (s *Store) CreateThread(ctx context.Context, m ThreadMeta) error {
	// A new thread lands above every other thread, private or not, and every
	// agent, so the top is read from the database the thread is not going
	// into and the INSERT goes one below whichever is lower.
	other, into := s.mem, s
	if p := s.private(m.ID); p != nil {
		other, into = s, p
	}
	floor := 1.0
	if other != nil {
		if err := other.db.QueryRowContext(ctx, `SELECT `+topPosition).Scan(&floor); err != nil {
			return err
		}
	}
	return into.createThread(ctx, m, floor)
}

// topPosition is the smallest position in a database, threads and agents
// both since they share one order, and 1 in an empty one so the first row
// lands at 0.
const topPosition = `MIN(COALESCE((SELECT MIN(position) FROM threads), 1), COALESCE((SELECT MIN(position) FROM agents), 1))`

func (s *Store) createThread(ctx context.Context, m ThreadMeta, floor float64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// A thread with no project is the pre-project shape and still legal;
	// there is nothing to check for one.
	if m.ProjectID != "" {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM projects WHERE id = ?`, m.ProjectID).Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("%w: project %s", ErrNotFound, m.ProjectID)
		}
	}

	// The position is claimed inside the INSERT, one below the current top of
	// threads and agents, so a new thread always lands first however the user
	// has arranged the rest — and the store mutex means two creates cannot
	// claim the same one.
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO threads (id, cwd, harness, provider_instance, title, created_at, updated_at, head_seq, phase, project_id, folder_id, branch, model, mode, effort, service_tier, workspace_mode, base_ref, parent_id, provision_script, deprovision_script, pinned, agent_id, position)
		 VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT MIN(`+topPosition+`, ?) - 1))`,
		m.ID, m.Cwd, m.Harness, m.ProviderInstance, m.Title, m.CreatedAt, m.UpdatedAt, m.Phase, m.ProjectID, m.FolderID, m.Branch, m.Model, m.Mode, m.Effort, m.ServiceTier, m.WorkspaceMode, m.BaseRef, m.ParentID, m.ProvisionScript, m.DeprovisionScript, m.Pinned, m.AgentID, floor); err != nil {
		return err
	}
	return tx.Commit()
}

// Append writes one event at seq = head_seq+1 and bumps head_seq in the same
// transaction. Returns the sequenced event.
func (s *Store) Append(ctx context.Context, threadID string, em proto.Emission) (proto.Event, error) {
	if p := s.private(threadID); p != nil {
		return p.Append(ctx, threadID, em)
	}
	payload, err := json.Marshal(em.Payload)
	if err != nil {
		return proto.Event{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return proto.Event{}, err
	}
	defer tx.Rollback()

	var head int64
	if err := tx.QueryRowContext(ctx, `SELECT head_seq FROM threads WHERE id = ?`, threadID).Scan(&head); err != nil {
		return proto.Event{}, fmt.Errorf("load head_seq for %s: %w", threadID, err)
	}
	seq := head + 1
	ts := proto.NowMillis()

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO events (thread_id, seq, type, payload, created_at) VALUES (?,?,?,?,?)`,
		threadID, seq, em.Type, payload, ts); err != nil {
		return proto.Event{}, err
	}
	set, args, err := signalColumns(em.Type, payload, seq, ts)
	if err != nil {
		return proto.Event{}, err
	}
	// A suggested next prompt is not news: it lands after the turn it follows,
	// often once the reader has moved on, and a thread read up to that turn
	// stays read rather than lighting up with nothing new to see. A signal is
	// not content either: it marks what is already in the log, and a reader at
	// the head has seen it.
	follow := em.Type == proto.TurnSuggested || em.Type == proto.SignalRaised
	if _, err := tx.ExecContext(ctx,
		`UPDATE threads SET head_seq = ?, updated_at = ?,
			last_viewed_seq = CASE WHEN ? AND last_viewed_seq = ? THEN ? ELSE last_viewed_seq END`+set+`
		WHERE id = ?`, append(append([]any{seq, ts, follow, head, seq}, args...), threadID)...); err != nil {
		return proto.Event{}, err
	}
	if err := updateScheduleIndex(ctx, tx, threadID, em, payload); err != nil {
		return proto.Event{}, err
	}
	if err := tx.Commit(); err != nil {
		return proto.Event{}, err
	}

	return proto.Event{ThreadID: threadID, Seq: seq, Timestamp: ts, Type: em.Type, Payload: payload}, nil
}

// signalColumns is the extra SET clause, and its arguments, for an event the
// thread row keeps a signal column for: a human request, or a signal raised.
// A request the person stopped owes nothing, so it clears request_seq.
// "" for anything else. Only those event types have their payload decoded.
func signalColumns(typ string, payload []byte, seq, ts int64) (string, []any, error) {
	switch typ {
	case proto.TurnStarted, proto.PromptInjected:
		var p struct {
			Origin proto.Origin `json:"origin"`
		}
		if err := json.Unmarshal(payload, &p); err != nil {
			return "", nil, err
		}
		if p.Origin == proto.OriginHuman {
			// A request made while one is still owed carries it on, so
			// request_at keeps the first (projection.State.request). The
			// person answering pays off any notify, so its text goes.
			return `, request_at = CASE WHEN request_seq > done_seq THEN request_at ELSE ? END, request_seq = ?, notify_text = ''`, []any{ts, seq}, nil
		}
	case proto.SignalRaised:
		var p proto.SignalPayload
		if err := json.Unmarshal(payload, &p); err != nil {
			return "", nil, err
		}
		if p.Kind == proto.SignalStopped {
			return `, request_seq = 0`, nil, nil
		}
		if col, ok := signalColumn[p.Kind]; ok {
			set, args := `, `+col+` = ?`, []any{seq}
			// A prose question leaves the notify text be: it is a reply's
			// tail, its question last, so a toast's three lines would show
			// the lead-up; and one that follows a notify the person has not
			// answered yet still wants what the notify said.
			if p.Kind == proto.SignalAsk && p.Notify {
				set, args = set+`, notify_text = ?`, append(args, clipNotifyText(p.Text))
			}
			return set, args, nil
		}
	}
	return "", nil, nil
}

// notifyTextLimit caps the notify text the row keeps, in runes: every thread
// list frame carries it, to phones on flaky 4G, so it stays a toast's worth.
const notifyTextLimit = 160

// clipNotifyText trims text and clips it to notifyTextLimit runes, marking a
// cut with an ellipsis.
func clipNotifyText(text string) string {
	text = strings.TrimSpace(text)
	r := []rune(text)
	if len(r) <= notifyTextLimit {
		return text
	}
	return string(r[:notifyTextLimit-1]) + "…"
}

// signalColumn is the threads column each signal kind records its seq in.
var signalColumn = map[proto.SignalKind]string{
	proto.SignalDone:   "done_seq",
	proto.SignalAsk:    "ask_seq",
	proto.SignalFailed: "fail_seq",
	proto.SignalUpdate: "update_seq",
}

// SetPhase records idle | turn | background | closed, or a workspace phase.
func (s *Store) SetPhase(ctx context.Context, threadID, phase string) error {
	if p := s.private(threadID); p != nil {
		return p.SetPhase(ctx, threadID, phase)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET phase = ?, updated_at = ? WHERE id = ?`,
		phase, proto.NowMillis(), threadID)
	return err
}

// SetCleaning starts a thread's teardown: phase cleaning, and whether it
// ends in a delete, removing the checkout or not. A close clears what an
// earlier delete that failed left.
func (s *Store) SetCleaning(ctx context.Context, threadID string, deleting, deleteWorktree bool) error {
	if p := s.private(threadID); p != nil {
		return p.SetCleaning(ctx, threadID, deleting, deleteWorktree)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET phase = 'cleaning', deleting = ?, delete_worktree = ?, updated_at = ? WHERE id = ?`,
		deleting, deleting && deleteWorktree, proto.NowMillis(), threadID)
	return err
}

// SetProviderInstance moves a thread to another account of its harness.
func (s *Store) SetProviderInstance(ctx context.Context, threadID, instance string) error {
	if p := s.private(threadID); p != nil {
		return p.SetProviderInstance(ctx, threadID, instance)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET provider_instance = ?, updated_at = ? WHERE id = ?`,
		instance, proto.NowMillis(), threadID)
	return err
}

func (s *Store) SetTitle(ctx context.Context, threadID, title string) error {
	if p := s.private(threadID); p != nil {
		return p.SetTitle(ctx, threadID, title)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET title = ? WHERE id = ? AND title = ''`, title, threadID)
	return err
}

// RenameThread replaces a thread's title with one the user chose. Unlike
// SetTitle it overwrites: the user is the last word on what a thread is
// called. updated_at is left alone for the same reason as pinning — naming a
// thread is not activity.
func (s *Store) RenameThread(ctx context.Context, threadID, title string) error {
	if p := s.private(threadID); p != nil {
		return p.RenameThread(ctx, threadID, title)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx, `UPDATE threads SET title = ? WHERE id = ?`, title, threadID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// ReadEvents returns events in (afterSeq, afterSeq+limit], ordered by seq.
func (s *Store) ReadEvents(ctx context.Context, threadID string, afterSeq int64, limit int) ([]proto.Event, error) {
	if p := s.private(threadID); p != nil {
		return p.ReadEvents(ctx, threadID, afterSeq, limit)
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, type, payload, created_at FROM events
		 WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, threadID, afterSeq, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []proto.Event
	for rows.Next() {
		ev := proto.Event{ThreadID: threadID}
		var payload []byte
		if err := rows.Scan(&ev.Seq, &ev.Type, &payload, &ev.Timestamp); err != nil {
			return nil, err
		}
		ev.Payload = json.RawMessage(payload)
		out = append(out, ev)
	}
	return out, rows.Err()
}

// HasEvent reports whether a thread's log holds at least one event of type typ.
func (s *Store) HasEvent(ctx context.Context, threadID, typ string) (bool, error) {
	if p := s.private(threadID); p != nil {
		return p.HasEvent(ctx, threadID, typ)
	}
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM events WHERE thread_id = ? AND type = ? LIMIT 1`, threadID, typ).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// toolBodyQuery is a seek on events_tool_body, which a test holds it to.
const toolBodyQuery = `SELECT payload FROM events
	WHERE thread_id = ? AND ` + toolCallKey + ` = ? AND ` + toolCallTypes + `
	ORDER BY seq ASC`

// ToolBody is everything a tool call carried, uncapped: what the wire copy of
// its item and events cut to a preview.
type ToolBody struct {
	// Content is every update's content appended, the fold the projection
	// does. Never nil: a call with no output has an empty list.
	Content []proto.ToolContent
	// Input is the last non-empty rawInput the call's rows carried, nil when
	// none did. Harnesses send a call's input at the start, then again on an
	// update once it has streamed in whole.
	Input json.RawMessage
}

// ToolBody reads one tool call's whole body from the log, in seq order. The
// projection keeps only a preview, so this is where the rest comes from,
// without opening the thread. ErrNotFound when the thread has no row for that
// call.
func (s *Store) ToolBody(ctx context.Context, threadID, toolCallID string) (ToolBody, error) {
	if p := s.private(threadID); p != nil {
		return p.ToolBody(ctx, threadID, toolCallID)
	}
	rows, err := s.db.QueryContext(ctx, toolBodyQuery, threadID, toolCallID)
	if err != nil {
		return ToolBody{}, err
	}
	defer rows.Close()

	found := false
	body := ToolBody{Content: []proto.ToolContent{}}
	for rows.Next() {
		var payload []byte
		if err := rows.Scan(&payload); err != nil {
			return ToolBody{}, err
		}
		// The fields both kinds share; a started row has no content.
		var p struct {
			Content  []proto.ToolContent `json:"content"`
			RawInput json.RawMessage     `json:"rawInput"`
		}
		if err := json.Unmarshal(payload, &p); err != nil {
			return ToolBody{}, fmt.Errorf("decode tool call row: %w", err)
		}
		found = true
		body.Content = append(body.Content, p.Content...)
		if len(p.RawInput) > 0 && string(p.RawInput) != "null" {
			body.Input = p.RawInput
		}
	}
	if err := rows.Err(); err != nil {
		return ToolBody{}, err
	}
	if !found {
		return ToolBody{}, ErrNotFound
	}
	return body, nil
}

func (s *Store) Thread(ctx context.Context, id string) (ThreadMeta, error) {
	if p := s.private(id); p != nil {
		return p.Thread(ctx, id)
	}
	var m ThreadMeta
	var provisionResult []byte
	var work string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, cwd, harness, provider_instance, title, created_at, updated_at, head_seq, phase, project_id, folder_id, branch, model, mode, effort, service_tier, workspace_mode, base_ref, parent_id, pinned, agent_id, last_viewed_seq, position, request_seq, request_at, done_seq, ask_seq, notify_text, fail_seq, update_seq, deleting, delete_worktree, work, work_ack_seq, provision_script, deprovision_script, provision_result FROM threads WHERE id = ?`, id).
		Scan(&m.ID, &m.Cwd, &m.Harness, &m.ProviderInstance, &m.Title, &m.CreatedAt, &m.UpdatedAt, &m.HeadSeq, &m.Phase, &m.ProjectID, &m.FolderID, &m.Branch, &m.Model, &m.Mode, &m.Effort, &m.ServiceTier, &m.WorkspaceMode, &m.BaseRef, &m.ParentID, &m.Pinned, &m.AgentID, &m.LastViewedSeq, &m.Position, &m.RequestSeq, &m.RequestAt, &m.DoneSeq, &m.AskSeq, &m.NotifyText, &m.FailSeq, &m.UpdateSeq, &m.Deleting, &m.DeleteWorktree, &work, &m.WorkAckSeq, &m.ProvisionScript, &m.DeprovisionScript, &provisionResult)
	m.ProvisionResult = json.RawMessage(provisionResult)
	m.Work = parseWork(work)
	m.Private = ephemeral.Is(m.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return m, ErrNotFound
	}
	return m, err
}

// ListThreads returns every thread in the user's order. Activity must never
// reorder the list (T3 Code's rule, kept): a thread emitting an event bumps
// updated_at but holds its position, so the sidebar only moves when a thread
// enters or leaves it, or the user drags one — the sort a user can keep a
// mental map of. Positions can tie (a midpoint that ran out of precision), so
// the old newest-created-first anchor breaks the tie, and the id after it
// keeps two threads created in the same millisecond in one stable order.
func (s *Store) ListThreads(ctx context.Context) ([]ThreadMeta, error) {
	out, err := s.listThreads(ctx)
	if err != nil || s.mem == nil {
		return out, err
	}
	private, err := s.mem.listThreads(ctx)
	if err != nil {
		return nil, err
	}
	if len(private) == 0 {
		return out, nil
	}
	out = append(out, private...)
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Position != b.Position {
			return a.Position < b.Position
		}
		if a.CreatedAt != b.CreatedAt {
			return a.CreatedAt > b.CreatedAt
		}
		return a.ID > b.ID
	})
	return out, nil
}

func (s *Store) listThreads(ctx context.Context) ([]ThreadMeta, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, cwd, harness, provider_instance, title, created_at, updated_at, head_seq, phase, project_id, folder_id, branch, model, mode, effort, service_tier, workspace_mode, base_ref, parent_id, pinned, agent_id, last_viewed_seq, position, request_seq, request_at, done_seq, ask_seq, notify_text, fail_seq, update_seq, deleting, delete_worktree, work, work_ack_seq
		 FROM threads ORDER BY position ASC, created_at DESC, id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ThreadMeta{}
	for rows.Next() {
		var m ThreadMeta
		var work string
		if err := rows.Scan(&m.ID, &m.Cwd, &m.Harness, &m.ProviderInstance, &m.Title, &m.CreatedAt, &m.UpdatedAt, &m.HeadSeq, &m.Phase, &m.ProjectID, &m.FolderID, &m.Branch, &m.Model, &m.Mode, &m.Effort, &m.ServiceTier, &m.WorkspaceMode, &m.BaseRef, &m.ParentID, &m.Pinned, &m.AgentID, &m.LastViewedSeq, &m.Position, &m.RequestSeq, &m.RequestAt, &m.DoneSeq, &m.AskSeq, &m.NotifyText, &m.FailSeq, &m.UpdateSeq, &m.Deleting, &m.DeleteWorktree, &work, &m.WorkAckSeq); err != nil {
			return nil, err
		}
		m.Work = parseWork(work)
		m.Private = ephemeral.Is(m.ID)
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) UpdateWorkspace(ctx context.Context, id, cwd, branch, phase string, result json.RawMessage) error {
	if p := s.private(id); p != nil {
		return p.UpdateWorkspace(ctx, id, cwd, branch, phase, result)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET cwd=?, branch=?, phase=?, provision_result=?, updated_at=? WHERE id=?`, cwd, branch, phase, []byte(result), proto.NowMillis(), id)
	return err
}

func (s *Store) DeleteThread(ctx context.Context, id string) error {
	if p := s.private(id); p != nil {
		return p.DeleteThread(ctx, id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`DELETE FROM scheduled_prompts WHERE thread_id = ?`,
		`DELETE FROM events WHERE thread_id = ?`,
		`DELETE FROM snapshots WHERE thread_id = ?`,
		`DELETE FROM commands WHERE thread_id = ?`,
		`DELETE FROM compactions WHERE thread_id = ?`,
		`DELETE FROM threads WHERE id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, q, id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// SetThreadPinned pins a thread to the top of the sidebar, or unpins it. It
// leaves updated_at alone on purpose: pinning is not activity, and bumping the
// stamp would reshuffle anything sorted by it.
func (s *Store) SetThreadPinned(ctx context.Context, threadID string, pinned bool) error {
	if p := s.private(threadID); p != nil {
		return p.SetThreadPinned(ctx, threadID, pinned)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx, `UPDATE threads SET pinned=? WHERE id=?`, pinned, threadID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// SetThreadPosition moves one thread to a new place in the user's order. The
// caller has already worked out the midpoint of its new neighbours, so this
// is the whole write: one row, nothing renumbered. updated_at is left alone —
// arranging the list is not activity.
func (s *Store) SetThreadPosition(ctx context.Context, threadID string, position float64) error {
	if p := s.private(threadID); p != nil {
		return p.SetThreadPosition(ctx, threadID, position)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx, `UPDATE threads SET position = ? WHERE id = ?`, position, threadID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// MarkThreadViewed records that the user has seen the thread up to seq, on
// whatever device they were looking from. MAX keeps it monotonic: a stale
// client reporting an old head must not un-read events a fresher device has
// already seen. MIN caps it at the head: nobody has seen events that do not
// exist, and a cursor past the head would keep future completions read until
// the log caught up to a number a buggy client invented. updated_at is left
// alone — looking is not activity, and the stamp no longer orders the list
// anyway.
func (s *Store) MarkThreadViewed(ctx context.Context, threadID string, seq int64) error {
	if p := s.private(threadID); p != nil {
		return p.MarkThreadViewed(ctx, threadID, seq)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx,
		`UPDATE threads SET last_viewed_seq = MAX(last_viewed_seq, MIN(?, head_seq)) WHERE id = ?`, seq, threadID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// MarkThreadUnread drops the viewed cursor to zero — the explicit "come back
// to this" action, the one legal way the cursor moves backwards.
func (s *Store) MarkThreadUnread(ctx context.Context, threadID string) error {
	if p := s.private(threadID); p != nil {
		return p.MarkThreadUnread(ctx, threadID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx,
		`UPDATE threads SET last_viewed_seq = 0 WHERE id = ?`, threadID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// ---- Snapshots (a cache; deleting the table changes only latency) ----

func (s *Store) PutSnapshot(ctx context.Context, threadID string, seq int64, state any) error {
	blob, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return s.PutSnapshotBlob(ctx, threadID, seq, blob)
}

// PutSnapshotBlob stores an already-encoded snapshot and drops the older ones,
// in one transaction so a snapshot costs one commit. A thread deleted before
// the write lands gets no row: the actor writes snapshots off its own
// goroutine, and one must not outlive the thread it belongs to.
func (s *Store) PutSnapshotBlob(ctx context.Context, threadID string, seq int64, blob []byte) error {
	if p := s.private(threadID); p != nil {
		return p.PutSnapshotBlob(ctx, threadID, seq, blob)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx,
		`INSERT OR REPLACE INTO snapshots (thread_id, seq, state)
		 SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM threads WHERE id = ?)`, threadID, seq, blob, threadID); err != nil {
		return err
	}
	// Keep only the newest snapshot per thread.
	if _, err := tx.ExecContext(ctx, `DELETE FROM snapshots WHERE thread_id = ? AND seq < ?`, threadID, seq); err != nil {
		return err
	}
	return tx.Commit()
}

// LatestSnapshot returns the newest snapshot, or (0, nil, nil) if none exists.
func (s *Store) LatestSnapshot(ctx context.Context, threadID string) (int64, json.RawMessage, error) {
	if p := s.private(threadID); p != nil {
		return p.LatestSnapshot(ctx, threadID)
	}
	var seq int64
	var blob []byte
	err := s.db.QueryRowContext(ctx,
		`SELECT seq, state FROM snapshots WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`, threadID).Scan(&seq, &blob)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil, nil
	}
	if err != nil {
		return 0, nil, err
	}
	return seq, json.RawMessage(blob), nil
}

// ---- Command idempotency ----

var ErrNotFound = errors.New("not found")
var ErrCommandInProgress = errors.New("command is still in progress")

// ClaimCommand records a command id. A NULL result is an in-progress claim;
// completed commands always carry their JSON result. This distinction is what
// keeps a concurrent retry from mistaking a placeholder for a successful null
// result.
func (s *Store) ClaimCommand(ctx context.Context, commandID, threadID string) (json.RawMessage, bool, error) {
	if p := s.private(threadID); p != nil {
		return p.ClaimCommand(ctx, commandID, threadID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var existingThread string
	var result []byte
	err := s.db.QueryRowContext(ctx, `SELECT thread_id, result FROM commands WHERE command_id = ?`, commandID).
		Scan(&existingThread, &result)
	if err == nil {
		if existingThread != threadID {
			return nil, false, fmt.Errorf("command id already belongs to another thread")
		}
		if result == nil {
			return nil, false, ErrCommandInProgress
		}
		return json.RawMessage(result), true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, false, err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO commands (command_id, thread_id, result, created_at) VALUES (?,?,NULL,?)`,
		commandID, threadID, proto.NowMillis())
	return nil, false, err
}

// ReleaseCommand gives a failed command id back so the same client operation
// can be retried. A completed result is never removed.
func (s *Store) ReleaseCommand(ctx context.Context, commandID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM commands WHERE command_id = ? AND result IS NULL`, commandID)
	if err == nil && s.mem != nil {
		err = s.mem.ReleaseCommand(ctx, commandID)
	}
	return err
}

// CompleteCommand stores a command's result in whichever database claimed
// it: the caller has the command id, not always the thread it was for.
func (s *Store) CompleteCommand(ctx context.Context, commandID string, result any) error {
	blob, err := json.Marshal(result)
	if err != nil {
		return err
	}
	if err := s.completeCommand(ctx, commandID, blob); err != nil {
		return err
	}
	if s.mem != nil {
		return s.mem.completeCommand(ctx, commandID, blob)
	}
	return nil
}

func (s *Store) completeCommand(ctx context.Context, commandID string, blob []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE commands SET result = ? WHERE command_id = ?`, blob, commandID)
	return err
}

// ---- Device pairing ----
//
// Auth state lives beside the event log: one file to back up, one file to
// delete to revoke everything.

const authSchema = `
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  token_hash  BLOB NOT NULL UNIQUE,
  label       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pairings (
  code_hash   BLOB PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
`

// Device is a paired client, individually revocable.
type Device struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	CreatedAt int64  `json:"createdAt"`
	LastSeen  int64  `json:"lastSeen"`
}

func (s *Store) initAuth() error {
	_, err := s.db.Exec(authSchema)
	return err
}

func (s *Store) CreateDevice(ctx context.Context, id string, tokenHash []byte, label string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := proto.NowMillis()
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO devices (id, token_hash, label, created_at, last_seen) VALUES (?,?,?,?,?)`,
		id, tokenHash, label, now, now)
	return err
}

// DeviceByToken looks a device up by the hash of its token and refreshes
// last_seen. Returns ErrNotFound when the token is unknown or revoked.
func (s *Store) DeviceByToken(ctx context.Context, tokenHash []byte) (Device, error) {
	var d Device
	err := s.db.QueryRowContext(ctx,
		`SELECT id, label, created_at, last_seen FROM devices WHERE token_hash = ?`, tokenHash).
		Scan(&d.ID, &d.Label, &d.CreatedAt, &d.LastSeen)
	if errors.Is(err, sql.ErrNoRows) {
		return d, ErrNotFound
	}
	if err != nil {
		return d, err
	}

	// Throttle the write: last_seen is for the device list, not an audit log.
	if now := proto.NowMillis(); now-d.LastSeen > 60_000 {
		s.mu.Lock()
		_, _ = s.db.ExecContext(ctx, `UPDATE devices SET last_seen = ? WHERE id = ?`, now, d.ID)
		s.mu.Unlock()
	}
	return d, nil
}

func (s *Store) ListDevices(ctx context.Context) ([]Device, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, label, created_at, last_seen FROM devices ORDER BY last_seen DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Device{}
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.Label, &d.CreatedAt, &d.LastSeen); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// RevokeDevice forgets a paired device along with its push subscriptions, so
// a lost phone stops getting agent messages on its lock screen.
func (s *Store) RevokeDevice(ctx context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE id = ?`, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM push_subscriptions WHERE device_id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) CreatePairing(ctx context.Context, codeHash []byte, expiresAt int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx,
		`INSERT OR REPLACE INTO pairings (code_hash, created_at, expires_at, used_at) VALUES (?,?,?,NULL)`,
		codeHash, proto.NowMillis(), expiresAt)
	return err
}

// RedeemPairing consumes a pairing code exactly once. The single-statement
// UPDATE is what makes it atomic: two devices racing the same code cannot both
// win, because only one UPDATE can match the un-used row.
func (s *Store) RedeemPairing(ctx context.Context, codeHash []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := proto.NowMillis()
	res, err := s.db.ExecContext(ctx,
		`UPDATE pairings SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
		now, codeHash, now)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// RedeemPairingForDevice consumes a pairing code and creates the device it
// paid for, in one transaction.
//
// Doing these separately leaves a state where the code is spent but no device
// exists: the caller sees an error, the user retries, and the retry is
// rejected as already-used. Since the code is single-use by design, that is
// unrecoverable without minting a new one.
func (s *Store) RedeemPairingForDevice(ctx context.Context, codeHash []byte, id string, tokenHash []byte, label string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	now := proto.NowMillis()

	// The conditional UPDATE is what makes single-use race-safe: only one
	// statement can match the un-used, unexpired row.
	res, err := tx.ExecContext(ctx,
		`UPDATE pairings SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
		now, codeHash, now)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO devices (id, token_hash, label, created_at, last_seen) VALUES (?,?,?,?,?)`,
		id, tokenHash, label, now, now); err != nil {
		return err
	}

	return tx.Commit()
}

// PurgePairings drops codes that are spent or expired.
func (s *Store) PurgePairings(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx,
		`DELETE FROM pairings WHERE expires_at < ? OR used_at IS NOT NULL`, proto.NowMillis())
	return err
}
