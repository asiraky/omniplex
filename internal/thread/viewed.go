package thread

import (
	"context"
	"errors"
)

// Viewed state is pure metadata over threads, exactly like pinning: no actor,
// no harness, works on a thread with no live process, and reaches every
// paired device through the thread-list broadcast the sidebar already
// consumes. That broadcast is the point — "I read this on the phone" is what
// clears the unread dot on the laptop.

// MarkThreadViewed records that the user has seen the thread up to seq.
// The store keeps it monotonic, so a stale device cannot un-read anything.
func (m *Manager) MarkThreadViewed(ctx context.Context, threadID string, seq int64) error {
	if err := m.store.MarkThreadViewed(ctx, threadID, seq); err != nil {
		return err
	}
	m.notifyThread(threadID)
	return nil
}

// MarkThreadUnread puts the thread back in the "needs a look" state — the
// user's explicit flag, and the one path that moves the cursor backwards.
func (m *Manager) MarkThreadUnread(ctx context.Context, threadID string) error {
	if err := m.store.MarkThreadUnread(ctx, threadID); err != nil {
		return err
	}
	m.notifyThread(threadID)
	return nil
}

// AckWork dismisses the thread's failed jobs up to seq, on every device. The
// store keeps the cursor monotonic and caps it at the head. A live actor is
// told, so its rollup stops counting what was dismissed before the row goes
// out; a thread with no actor whose stored rollup still counts failures is
// restored to recount them against the new cursor, which only its log can.
func (m *Manager) AckWork(ctx context.Context, threadID string, seq int64) error {
	if err := m.store.AckWork(ctx, threadID, seq); err != nil {
		return err
	}
	meta, err := m.store.Thread(ctx, threadID)
	if err != nil {
		return err
	}
	a, live := m.Peek(threadID)
	if !live && meta.Work != nil && meta.Work.F > 0 {
		if a, err = m.View(ctx, threadID); err != nil {
			return err
		}
		live = true
	}
	if live {
		if err := a.AckWork(ctx, meta.WorkAckSeq); err != nil && !errors.Is(err, ErrClosed) {
			return err
		}
	}
	m.notifyThread(threadID)
	return nil
}
