package server

import (
	"context"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// A thread owes the person a done notice from the moment they ask it
// something until the request has settled: the thread is idle, and nothing
// it set going for that request is still running. The thread cannot tell
// that alone, because what it set going includes delegated threads, at any
// depth, whose results reach it later as wakes. So the orchestrator, which
// knows those, decides, and the actor raises the signal.

// settling returns the threads in list whose owed request has settled, as
// far as the thread list and the orchestrator's bookkeeping can tell: the
// thread is idle, no delegated result is owed to it or on its way, and no
// thread below it made since the request is still at work. Jobs inside the
// harness (subagents, shells) are the actor's to judge, after this.
func settling(list []store.ThreadMeta, busy func(string) bool) []string {
	var kids map[string][]store.ThreadMeta
	var out []string
	for _, m := range list {
		if m.RequestSeq <= m.DoneSeq {
			continue
		}
		if m.Attention != projection.AttentionNeedsPrompt && m.Attention != projection.AttentionBackground {
			continue
		}
		if busy(m.ID) {
			continue
		}
		if kids == nil {
			kids = map[string][]store.ThreadMeta{}
			for _, d := range list {
				if d.ParentID != "" {
					kids[d.ParentID] = append(kids[d.ParentID], d)
				}
			}
		}
		if !heldBelow(m, kids, busy) {
			out = append(out, m.ID)
		}
	}
	return out
}

// heldBelow reports a thread below m, made during m's request, still at
// work. One made for an earlier request does not hold this one, though
// what it made since does: the walk goes through it.
func heldBelow(m store.ThreadMeta, kids map[string][]store.ThreadMeta, busy func(string) bool) bool {
	seen := map[string]bool{m.ID: true}
	next := kids[m.ID]
	for len(next) > 0 {
		d := next[len(next)-1]
		next = next[:len(next)-1]
		if seen[d.ID] {
			continue
		}
		seen[d.ID] = true
		if d.CreatedAt >= m.RequestAt && (atWork(d.Attention) || busy(d.ID)) {
			return true
		}
		next = append(next, kids[d.ID]...)
	}
	return false
}

// atWork is an attention that is not finished: running, or stopped on the
// person, which the parent's request waits on as much as on work.
func atWork(att string) bool {
	switch att {
	case projection.AttentionWorking, projection.AttentionBackground, projection.AttentionNeedsPermission, projection.AttentionNeedsAnswer:
		return true
	}
	return false
}

// settleRequests raises done on each thread whose request has settled. It
// runs after wakes, so a child that just finished is already a wake on its
// way and holds its parent. After a restart the first scan comes after
// load, so a parent still owed results or a wake is busy from the start,
// and a done owed before the restart fires once what held it has settled.
func (o *orchestrator) settleRequests(ctx context.Context, list []store.ThreadMeta, byID map[string]store.ThreadMeta) {
	var next int64 // the earliest shell-only hold's end
	for _, id := range settling(list, o.busy) {
		a, live := o.s.mgr.Peek(id)
		if live {
			hold, until, err := a.RequestHold(ctx, byID[id].RequestAt)
			if err != nil {
				// An actor on its way out: the list change its exit makes
				// brings another scan.
				continue
			}
			if hold {
				if until > 0 && (next == 0 || until < next) {
					next = until
				}
				continue
			}
		} else {
			// A thread listed as background with no actor is one a restart
			// cut off with work out; recovery wakes it, and its done waits
			// for that. Otherwise nothing runs in a thread with no actor.
			// Opening one only to view it reads its log without starting a
			// harness, which is all raising the signal needs.
			if byID[id].Attention == projection.AttentionBackground {
				continue
			}
			var err error
			if a, err = o.s.mgr.View(ctx, id); err != nil {
				o.s.logf("settle request on %s: %v", id, err)
				continue
			}
		}
		if _, err := a.SettleRequest(ctx, byID[id].RequestSeq); err != nil {
			o.s.logf("settle request on %s: %v", id, err)
		}
	}
	o.settleLater(next)
}

// settleLater arms the one timer that rescans when a shell-only hold runs
// out: no job event marks that moment, so nothing else would. A timer due
// sooner is kept; one due later gives way.
func (o *orchestrator) settleLater(until int64) {
	if until == 0 {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.stopped() || o.settleTimer != nil && o.settleAt <= until {
		return
	}
	if o.settleTimer != nil {
		o.settleTimer.Stop()
	}
	o.settleAt = until
	var t *time.Timer
	t = time.AfterFunc(time.Duration(until-proto.NowMillis())*time.Millisecond, func() {
		o.mu.Lock()
		if o.settleTimer == t {
			o.settleTimer, o.settleAt = nil, 0
		}
		o.mu.Unlock()
		o.poke()
	})
	o.settleTimer = t
}
