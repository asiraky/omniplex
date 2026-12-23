package thread

import "context"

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

// SettleFailures clears each stored failure the person has nothing left to do
// about: one the thread got past, or one a parent was given (see
// projection.State.FailureOwed). The log is append-only and a row holds
// whatever the rules said when it was written, so without this a failure from
// under older rules marks its thread until somebody opens it. For the
// server's start, before any actor runs. The state is folded without an
// actor, so no harness starts. A thread whose log will not load keeps its row
// and is logged; the others go on.
func (m *Manager) SettleFailures(ctx context.Context) error {
	metas, err := m.store.ListThreads(ctx)
	if err != nil {
		return err
	}
	for _, meta := range metas {
		if meta.FailSeq == 0 {
			continue
		}
		state, _, err := loadState(ctx, m.store, meta.ID)
		if err != nil {
			m.logf("settle failure of %s: %v", meta.ID, err)
			continue
		}
		if state.FailureOwed(meta.ParentID != "") {
			continue
		}
		if err := m.store.ClearFailure(ctx, meta.ID); err != nil {
			m.logf("settle failure of %s: %v", meta.ID, err)
		}
	}
	return nil
}
