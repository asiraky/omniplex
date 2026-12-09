package store

import (
	"context"
	"encoding/json"
)

// Work is a thread's OWN running work, never its children's: the client sums
// a thread's descendants itself from the list it already holds. Omitted when
// all zero.
type Work struct {
	A int `json:"a,omitempty"` // running agents (subagent jobs)
	S int `json:"s,omitempty"` // running shells
	M int `json:"m,omitempty"` // running monitors
	W int `json:"w,omitempty"` // waiting on the user: pending permissions + questions
	F int `json:"f,omitempty"` // failed subagents that finished past the thread's WorkAckSeq
}

// Zero reports whether there is nothing to show.
func (w Work) Zero() bool { return w == Work{} }

// Settled is what is left of w once nothing runs and nothing waits: the
// failures, which stay until someone dismisses them.
func (w Work) Settled() Work { return Work{F: w.F} }

// Ptr is w for a row: nil when there is nothing to show.
func (w Work) Ptr() *Work {
	if w.Zero() {
		return nil
	}
	return &w
}

func parseWork(s string) *Work {
	if s == "" {
		return nil
	}
	var w Work
	if json.Unmarshal([]byte(s), &w) != nil {
		return nil
	}
	return w.Ptr()
}

func formatWork(w Work) string {
	if w.Zero() {
		return ""
	}
	b, _ := json.Marshal(w)
	return string(b)
}

// SetThreadWork stores a thread's work rollup. Like reading a thread, it is
// not activity: updated_at stays where it is.
func (s *Store) SetThreadWork(ctx context.Context, threadID string, w Work) error {
	if p := s.private(threadID); p != nil {
		return p.SetThreadWork(ctx, threadID, w)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx, `UPDATE threads SET work = ? WHERE id = ?`, formatWork(w), threadID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrNotFound
	}
	return nil
}

// AckWork dismisses the thread's failed subagents up to seq, on every device. MAX
// keeps it monotonic, so two devices acking out of order cannot bring a
// failure back; MIN caps it at the head, so no failure still to come is
// dismissed in advance.
func (s *Store) AckWork(ctx context.Context, threadID string, seq int64) error {
	if p := s.private(threadID); p != nil {
		return p.AckWork(ctx, threadID, seq)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.ExecContext(ctx,
		`UPDATE threads SET work_ack_seq = MAX(work_ack_seq, MIN(?, head_seq)) WHERE id = ?`, seq, threadID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrNotFound
	}
	return nil
}

// ZeroLiveWork clears what was running from every stored rollup and keeps
// the failures, for thread.Manager.RecountFailures to recount. For the
// server's start, when nothing runs yet: a stored rollup still counting the
// agents and shells of a process that has gone would show work that is not
// happening.
func (s *Store) ZeroLiveWork(ctx context.Context) error {
	if s.mem != nil {
		if err := s.mem.ZeroLiveWork(ctx); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.QueryContext(ctx, `SELECT id, work FROM threads WHERE work != ''`)
	if err != nil {
		return err
	}
	kept := map[string]string{}
	for rows.Next() {
		var id, raw string
		if err := rows.Scan(&id, &raw); err != nil {
			rows.Close()
			return err
		}
		var w Work
		if json.Unmarshal([]byte(raw), &w) == nil {
			w = w.Settled()
		}
		kept[id] = formatWork(w)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for id, w := range kept {
		if _, err := s.db.ExecContext(ctx, `UPDATE threads SET work = ? WHERE id = ?`, w, id); err != nil {
			return err
		}
	}
	return nil
}
