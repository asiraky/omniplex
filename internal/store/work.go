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
}

// Zero reports whether there is nothing to show.
func (w Work) Zero() bool { return w == Work{} }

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

// ZeroLiveWork clears every stored rollup. For the server's start, when
// nothing runs yet: a rollup still counting the agents and shells of a
// process that has gone would show work that is not happening.
func (s *Store) ZeroLiveWork(ctx context.Context) error {
	if s.mem != nil {
		if err := s.mem.ZeroLiveWork(ctx); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE threads SET work = '' WHERE work != ''`)
	return err
}
