package thread

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/store"
)

// The thread-list bus. A change to a thread names the thread, so a presenter
// can send that one row rather than the whole list: every device pays for
// every change, over 4G, and a list of fifty threads is tens of kilobytes.
//
// Changes come in two kinds. A row change (attention, title, phase, pin,
// order, read state, create, delete) goes out at once. A rollup change (the
// thread's running work, how many children owe it a result) can move many
// times a second while jobs start and finish, and nobody reads it that fast,
// so it goes out at most once per thread per RollupDebounce. The debounce
// lives here, once for every connection, never in an actor's loop.

// RollupDebounce is the least time between two rollup-only changes of one
// thread reaching the list.
const RollupDebounce = 500 * time.Millisecond

// listDirtyCap is how many changed ids a subscriber may hold undrained before
// they are dropped for a resync of the whole list: a connection that has
// fallen that far behind is cheaper to send everything to.
const listDirtyCap = 512

// listWatcher is one subscriber. track is set for a presenter that drains the
// changed ids (SubscribeListChanges); a ping-only subscriber hears row changes
// alone, since nothing it does reads a rollup.
type listWatcher struct {
	ch    chan struct{}
	track bool
	dirty map[string]bool
	all   bool
}

// SubscribeList registers for a ping on every row change. Rollup-only
// changes do not ping it.
func (m *Manager) SubscribeList() (string, chan struct{}) {
	return m.subscribeList(false)
}

// SubscribeListChanges registers for every change, row and rollup, with the
// ids that changed kept for TakeListChanges.
func (m *Manager) SubscribeListChanges() (string, chan struct{}) {
	return m.subscribeList(true)
}

func (m *Manager) subscribeList(track bool) (string, chan struct{}) {
	id := uuid.NewString()
	w := &listWatcher{ch: make(chan struct{}, 1), track: track}
	if track {
		w.dirty = map[string]bool{}
	}
	m.listMu.Lock()
	m.listSub[id] = w
	m.listMu.Unlock()
	return id, w.ch
}

func (m *Manager) UnsubscribeList(id string) {
	m.listMu.Lock()
	delete(m.listSub, id)
	m.listMu.Unlock()
}

// TakeListChanges drains what changed since the subscriber last took: the
// ids, sorted, or all when it must re-read the whole list.
func (m *Manager) TakeListChanges(id string) (ids []string, all bool) {
	m.listMu.Lock()
	defer m.listMu.Unlock()
	w, ok := m.listSub[id]
	if !ok || !w.track {
		return nil, false
	}
	all = w.all
	if !all {
		ids = make([]string, 0, len(w.dirty))
		for id := range w.dirty {
			ids = append(ids, id)
		}
		sort.Strings(ids)
	}
	w.all = false
	clear(w.dirty)
	return ids, all
}

// NotifyList tells every subscriber the whole list may have changed.
func (m *Manager) NotifyList() { m.notifyList() }

// NotifyThread tells every subscriber one thread's row changed.
func (m *Manager) NotifyThread(id string) { m.notifyThread(id) }

// NotifyRollup tells every presenter one thread's rollup changed, debounced.
func (m *Manager) NotifyRollup(id string) { m.notifyRollup(id) }

func (m *Manager) notifyList() { m.publish("", true) }

// notifyThread sends a row change at once. Whatever rollup change was
// waiting on the debounce rides along, since the row is read when it is sent.
func (m *Manager) notifyThread(id string) {
	m.rollMu.Lock()
	if t, ok := m.rollTimer[id]; ok {
		t.Stop()
		delete(m.rollTimer, id)
	}
	m.rollLast[id] = time.Now()
	m.pruneRollLocked()
	m.rollMu.Unlock()
	m.publish(id, true)
}

// notifyRollup sends a rollup change at once when the thread's row has not
// gone out for RollupDebounce, and otherwise once that much time has passed.
// Never blocks: an actor's loop calls it.
func (m *Manager) notifyRollup(id string) {
	m.rollMu.Lock()
	if _, pending := m.rollTimer[id]; pending {
		m.rollMu.Unlock()
		return
	}
	wait := RollupDebounce - time.Since(m.rollLast[id])
	if wait <= 0 {
		m.rollLast[id] = time.Now()
		m.pruneRollLocked()
		m.rollMu.Unlock()
		m.publish(id, false)
		return
	}
	m.rollTimer[id] = time.AfterFunc(wait, func() {
		m.rollMu.Lock()
		delete(m.rollTimer, id)
		m.rollLast[id] = time.Now()
		m.rollMu.Unlock()
		m.publish(id, false)
	})
	m.rollMu.Unlock()
}

// pruneRollLocked forgets send times old enough not to hold anything back, so
// the map stays the size of what changed lately. Caller holds rollMu.
func (m *Manager) pruneRollLocked() {
	if len(m.rollLast) < 256 {
		return
	}
	for id, at := range m.rollLast {
		if time.Since(at) >= RollupDebounce {
			delete(m.rollLast, id)
		}
	}
}

// publish marks id changed (every row when id is empty) for every presenter
// and pings it; ping-only subscribers are pinged for row changes alone.
func (m *Manager) publish(id string, row bool) {
	m.listMu.Lock()
	defer m.listMu.Unlock()
	for _, w := range m.listSub {
		if w.track {
			switch {
			case w.all:
			case id == "" || len(w.dirty) >= listDirtyCap:
				w.all = true
				clear(w.dirty)
			default:
				w.dirty[id] = true
			}
		} else if !row {
			continue
		}
		select {
		case w.ch <- struct{}{}:
		default:
		}
	}
}

// Row is one thread as List shows it. store.ErrNotFound means the thread is
// gone.
func (m *Manager) Row(ctx context.Context, id string) (store.ThreadMeta, error) {
	meta, err := m.store.Thread(ctx, id)
	if err != nil {
		return store.ThreadMeta{}, err
	}
	// Columns List does not read stay out of the row, so the two cannot
	// differ by them.
	meta.ProvisionScript, meta.DeprovisionScript, meta.ProvisionResult = "", "", nil
	rows := []store.ThreadMeta{meta}
	m.decorate(rows)
	n, err := m.store.ScheduleCount(ctx, id)
	if err != nil {
		return store.ThreadMeta{}, err
	}
	rows[0].ScheduledCount = n
	return rows[0], nil
}

func (m *Manager) List(ctx context.Context) ([]store.ThreadMeta, error) {
	metas, err := m.store.ListThreads(ctx)
	if err != nil {
		return nil, err
	}
	m.decorate(metas)
	counts, err := m.store.ScheduleCounts(ctx)
	if err != nil {
		return nil, err
	}
	for i := range metas {
		metas[i].ScheduledCount = counts[metas[i].ID]
	}
	return metas, nil
}

// decorate fills what a row derives rather than stores, the same for List and
// Row so the two cannot drift.
//
// Attention is derived, never stored: a live actor answers from its
// projection (which knows about pending permissions and questions), and a
// thread with no actor answers from its phase — a dead actor cancelled its
// pending requests on the way down, so the phase is the whole story.
// TurnFailed is derived the same way but only a live actor knows it. The
// client reads it only to classify a working → idle edge it saw live, so a
// thread with no actor reports it only when its harness just exited on the
// failure: that edge reaches the list after the actor has gone.
//
// Work is stored, but a live actor's is newer than its row by up to one
// write, so a live actor answers. Awaiting is the orchestrator's (see
// SetAwaiting), asked for outside m.mu.
func (m *Manager) decorate(metas []store.ThreadMeta) {
	m.mu.Lock()
	for i := range metas {
		if a, ok := m.actors[metas[i].ID]; ok {
			metas[i].Attention = a.Attention()
			metas[i].TurnFailed = a.TurnFailed()
			metas[i].Work = a.Work().Ptr()
		} else {
			metas[i].Attention = projection.AttentionForPhase(metas[i].Phase)
			metas[i].TurnFailed = m.exitedFailed[metas[i].ID]
		}
	}
	m.mu.Unlock()
	m.awaitMu.RLock()
	awaiting := m.awaiting
	m.awaitMu.RUnlock()
	if awaiting != nil {
		owed := awaiting()
		for i := range metas {
			metas[i].Awaiting = owed[metas[i].ID]
		}
	}
}

// SetAwaiting installs what says how many delegated threads still owe each
// thread a result, by parent id. It is called on every List and Row, never
// under the manager's lock, so it may take its own; whoever changes those
// counts tells the list with NotifyThread(parent).
func (m *Manager) SetAwaiting(fn func() map[string]int) {
	m.awaitMu.Lock()
	m.awaiting = fn
	m.awaitMu.Unlock()
}
