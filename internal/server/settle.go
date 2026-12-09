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

// settleCheck is a thread whose owed request has settled as far as the
// thread list and the orchestrator's bookkeeping can tell. background are
// the threads below it, made during the request, whose turns are over but
// whose harness jobs still run: their actors judge those by the same rule
// as the thread's own (projection.JobHold), so a child's dev server holds
// the request no longer than the thread's own would.
type settleCheck struct {
	id         string
	background []string
}

// settling returns the threads in list whose owed request has settled, as
// far as the list and the orchestrator can tell: the thread is idle, no wake
// is on its way to it, and no thread below it made since the request is
// still at work or still owes its result. Jobs inside the harness
// (subagents, shells) are the actors' to judge, after this. wakeDue is news
// collected for a thread's wake; owedAt is when a delegated thread's result,
// not yet at its parent, became owed (0 when none is).
func settling(list []store.ThreadMeta, wakeDue func(string) bool, owedAt func(string) int64) []settleCheck {
	var kids map[string][]store.ThreadMeta
	var out []settleCheck
	for _, m := range list {
		if m.RequestSeq <= m.DoneSeq {
			continue
		}
		if m.Attention != projection.AttentionNeedsPrompt && m.Attention != projection.AttentionBackground {
			continue
		}
		if wakeDue(m.ID) {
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
		if background, held := heldBelow(m, kids, wakeDue, owedAt); !held {
			out = append(out, settleCheck{id: m.ID, background: background})
		}
	}
	return out
}

// heldBelow reports a thread below m, made or sent work during m's
// request, still at work, and lists those that only have jobs running. One
// made for an earlier request and not sent anything since does not hold
// this one, nor does the result it owes; what it made since does: the walk
// goes through it.
func heldBelow(m store.ThreadMeta, kids map[string][]store.ThreadMeta, wakeDue func(string) bool, owedAt func(string) int64) (background []string, held bool) {
	seen := map[string]bool{m.ID: true}
	next := kids[m.ID]
	for len(next) > 0 {
		d := next[len(next)-1]
		next = next[:len(next)-1]
		if seen[d.ID] {
			continue
		}
		seen[d.ID] = true
		at := owedAt(d.ID)
		if d.CreatedAt >= m.RequestAt || at >= m.RequestAt {
			if atWork(d.Attention) || at > 0 || wakeDue(d.ID) {
				return nil, true
			}
			if d.Attention == projection.AttentionBackground {
				background = append(background, d.ID)
			}
		}
		next = append(next, kids[d.ID]...)
	}
	return background, false
}

// atWork is an attention that is not finished: in a turn, or stopped on the
// person, which the parent's request waits on as much as on work.
func atWork(att string) bool {
	switch att {
	case projection.AttentionWorking, projection.AttentionNeedsPermission, projection.AttentionNeedsAnswer:
		return true
	}
	return false
}

// jobHold gathers what holds a request's done across the threads whose jobs
// are asked: open-ended (a subagent, or a thread a restart left with work
// out), or until the latest shell or grace deadline, in ms.
type jobHold struct {
	open  bool
	until int64
}

func (h *jobHold) add(held bool, until int64) {
	switch {
	case !held:
	case until == 0:
		h.open = true
	case until > h.until:
		h.until = until
	}
}

func (h jobHold) held() bool { return h.open || h.until > 0 }

// settleRequests raises done on each thread whose request has settled. It
// runs after wakes, so a child that just finished is already a wake on its
// way and holds its parent. After a restart the first scan comes after
// load, so a parent still owed results or a wake is busy from the start,
// and a done owed before the restart fires once what held it has settled.
func (o *orchestrator) settleRequests(ctx context.Context, list []store.ThreadMeta, byID map[string]store.ThreadMeta) {
	var next int64 // the earliest deadline among requests held only by one
	for _, c := range settling(list, o.wakeDue, o.owedAt) {
		m := byID[c.id]
		var hold jobHold
		a, live := o.s.mgr.Peek(c.id)
		// A thread listed as background with no actor is one a restart cut
		// off with work out; recovery wakes it, and its done waits for that.
		if !live && m.Attention == projection.AttentionBackground {
			continue
		}
		if live {
			h, until, err := a.RequestHold(ctx, m.RequestAt)
			if err != nil {
				// An actor on its way out: the list change its exit makes
				// brings another scan.
				continue
			}
			hold.add(h, until)
		}
		for _, id := range c.background {
			if hold.open {
				break
			}
			d, ok := o.s.mgr.Peek(id)
			if !ok {
				hold.add(true, 0)
				break
			}
			h, until, err := d.RequestHold(ctx, m.RequestAt)
			if err != nil {
				hold.add(true, 0)
				break
			}
			hold.add(h, until)
		}
		if hold.held() {
			if !hold.open && (next == 0 || hold.until < next) {
				next = hold.until
			}
			continue
		}
		if !live {
			// Nothing runs in a thread with no actor. Opening one only to
			// view it reads its log without starting a harness, which is
			// all raising the signal needs.
			var err error
			if a, err = o.s.mgr.View(ctx, c.id); err != nil {
				o.s.logf("settle request on %s: %v", c.id, err)
				continue
			}
		}
		if _, err := a.SettleRequest(ctx, m.RequestSeq); err != nil {
			o.s.logf("settle request on %s: %v", c.id, err)
		}
	}
	o.rescanLater(next)
}

// rescanLater arms the one timer that rescans when a shell-only hold, on a
// request or on a delegated thread's result, runs out: no job event marks
// that moment, so nothing else would. A timer due sooner is kept; one due
// later gives way.
func (o *orchestrator) rescanLater(until int64) {
	if until == 0 {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.stopped() || o.rescanTimer != nil && o.rescanAt <= until {
		return
	}
	if o.rescanTimer != nil {
		o.rescanTimer.Stop()
	}
	o.rescanAt = until
	var t *time.Timer
	t = time.AfterFunc(time.Duration(until-proto.NowMillis())*time.Millisecond, func() {
		o.mu.Lock()
		if o.rescanTimer == t {
			o.rescanTimer, o.rescanAt = nil, 0
		}
		o.mu.Unlock()
		o.poke()
	})
	o.rescanTimer = t
}
