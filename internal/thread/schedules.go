package thread

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
)

const scheduleGrace = int64(time.Hour / time.Millisecond)

func (a *Actor) Schedule(ctx context.Context, p proto.ScheduledPrompt) error {
	_, err := a.call(ctx, command{kind: "schedule_prompt", schedule: &p})
	return err
}
func (a *Actor) ScheduleAction(ctx context.Context, action, id string, revision int) error {
	if action != "cancel_schedule" && action != "send_schedule" {
		return errors.New("unknown schedule action")
	}
	_, err := a.call(ctx, command{kind: action, schedule: &proto.ScheduledPrompt{ID: id, Revision: revision}})
	return err
}
func (a *Actor) scheduleTick(ctx context.Context, now int64) error {
	_, err := a.call(ctx, command{kind: "schedule_tick", now: now})
	return err
}

func (a *Actor) handleSchedule(c command) error {
	now := c.now
	if now == 0 {
		now = time.Now().UnixMilli()
	}
	if a.state.Closed {
		return ErrClosed
	}
	if c.kind == "schedule_tick" {
		return a.dispatchScheduled(now)
	}
	p := *c.schedule
	var old *proto.ScheduledPrompt
	for i := range a.state.Scheduled {
		if a.state.Scheduled[i].ID == p.ID {
			copy := a.state.Scheduled[i]
			old = &copy
			break
		}
	}
	if p.ID == "" {
		return errors.New("schedule id is required")
	}
	if c.kind == "schedule_prompt" && p.Revision == 0 && old != nil {
		return nil
	} // retried creation
	if old != nil && (old.Revision != p.Revision || old.Status == "sent" || old.Status == "cancelled") {
		return errors.New("schedule changed or already sent; refresh and try again")
	}
	if old == nil && (p.Revision != 0 || c.kind != "schedule_prompt") {
		return errors.New("schedule no longer exists")
	}
	if c.kind == "schedule_prompt" {
		if strings.TrimSpace(p.Prompt) == "" && len(p.Images) == 0 {
			return errors.New("write a message first")
		}
		if p.DueAt <= now || p.DueAt-now > 24*scheduleGrace {
			return errors.New("choose a time in the next 24 hours")
		}
		if _, err := time.LoadLocation(p.TimeZone); err != nil || p.TimeZone == "" || p.TimeZone == "Local" {
			return errors.New("choose a valid IANA timezone")
		}
		// Kind is the server's to set: a human creates plain schedules, and
		// editing a continuation does not turn it into one.
		if old == nil {
			p.Model, p.Mode, p.Effort, p.ServiceTier, p.Kind = a.state.Model, a.state.Mode, a.state.Effort, a.state.ServiceTier, ""
		} else {
			p.Model, p.Mode, p.Effort, p.ServiceTier, p.Kind = old.Model, old.Mode, old.Effort, old.ServiceTier, old.Kind
		}
		p.Status = "pending"
		p.Error = ""
		p.TurnID = ""
	} else {
		p = *old
		if c.kind == "cancel_schedule" {
			p.Status = "cancelled"
			p.TurnID = ""
		} else {
			p.Status = "ready"
			p.DueAt = now
			p.Error = ""
			p.TurnID = ""
		}
	}
	p.Revision++
	return a.append(proto.Emit(proto.PromptScheduled, p))
}

func (a *Actor) dispatchScheduled(now int64) error {
	if a.scheduleReady == nil {
		a.scheduleReady = &sync.Map{}
	}
	schedules := append([]proto.ScheduledPrompt(nil), a.state.Scheduled...)
	sort.SliceStable(schedules, func(i, j int) bool { return schedules[i].DueAt < schedules[j].DueAt })
	for _, p := range schedules {
		if (p.Status != "pending" && p.Status != "ready") || p.DueAt > now {
			continue
		}
		_, pickedUp := a.scheduleReady.Load(a.ID + ":" + p.ID)
		if p.Status == "pending" || !pickedUp {
			p.Revision++
			grace, missed := scheduleGrace, "The host did not pick up this message within one hour."
			if p.Kind == proto.ScheduleLimit {
				grace, missed = limitGrace, "The host did not pick up this continuation within a day of the limit resetting."
			}
			if now-p.DueAt > grace {
				p.Status = "missed"
				p.Error = missed
			} else {
				p.Status = "ready"
			}
			if err := a.append(proto.Emit(proto.PromptScheduled, p)); err != nil {
				return err
			}
			if p.Status == "missed" {
				continue
			}
			a.scheduleReady.Store(a.ID+":"+p.ID, true)
		}

		// Resume in the actor, without racing another activation or human command.
		if a.sess == nil {
			reply := make(chan cmdResult, 1)
			a.handle(command{kind: cmdActivate, resume: true, reply: reply})
			if result := <-reply; result.err != nil {
				if errors.Is(result.err, errShutdown) {
					// Still ready: the next server picks it up.
					return result.err
				}
				return a.failSchedule(p, result.err)
			}
		}
		// A queue goes ahead of a schedule, except what is held. A prompt a
		// human holds waits for someone who may not come for hours. What a
		// usage limit holds waits for the next turn to start, and the
		// continuation is the turn it waits for. A human's schedule goes past
		// it only while none is armed — with the reset unknown it is the way
		// round the limit; with one armed it waits, queue or not, since
		// starting first would call the continuation off.
		behindContinuation := a.state.QueueHeld() && p.Kind != proto.ScheduleLimit && a.limitArmed()
		queued := slices.ContainsFunc(a.state.Queued, func(q projection.QueuedPrompt) bool { return !q.Held && !a.state.HeldByLimit(q) })
		if a.turnActive != "" || len(a.state.Pending) > 0 || a.state.Questions() > 0 || queued || behindContinuation {
			continue
		}
		a.mu.Lock()
		recovering := a.recovery != nil
		a.mu.Unlock()
		if recovering {
			continue
		}
		images := a.resolveImages(p.Images)
		for _, img := range images {
			if img.Path == "" {
				return a.failSchedule(p, errors.New("a scheduled attachment is missing"))
			}
		}
		// Restore this instruction's saved settings before sending. They become the
		// thread's active settings, visibly, just like a manual settings change.
		// A continuation carries on with the thread as it now is: a model
		// picked while waiting out the limit is not reverted under the human.
		if p.Kind != proto.ScheduleLimit {
			if err := a.scheduleSettings(p); err != nil {
				return a.failSchedule(p, err)
			}
		}
		// A usage-limit continuation is the thread carrying on with work a
		// limit cut, not a person's schedule firing.
		origin := proto.OriginScheduled
		if p.Kind == proto.ScheduleLimit {
			origin = proto.OriginRecovery
		}
		_, err := a.startTurn(context.Background(), p.Prompt, images, nil, p.ID, origin, "", nil)
		if err != nil {
			// A durable turn already records a provider failure. Never resend it.
			for _, current := range a.state.Scheduled {
				if current.ID == p.ID && current.TurnID != "" {
					return err
				}
			}
			return a.failSchedule(p, err)
		}
		return nil
	}
	return nil
}
func (a *Actor) failSchedule(p proto.ScheduledPrompt, err error) error {
	p.Status = "failed"
	p.Error = err.Error()
	p.Revision++
	return a.append(proto.Emit(proto.PromptScheduled, p))
}
func (a *Actor) scheduleSettings(p proto.ScheduledPrompt) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if p.Model != a.state.Model {
		s, ok := a.sess.(adapter.ModelSwitcher)
		if !ok {
			return errors.New("provider cannot restore the scheduled model")
		}
		if err := s.SetModel(ctx, p.Model); err != nil {
			return err
		}
		if err := a.append(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{ReplaceSettings: true, Model: p.Model, Mode: a.state.Mode})); err != nil {
			return err
		}
	}
	if p.Mode != a.state.Mode {
		s, ok := a.sess.(adapter.ModeSwitcher)
		if !ok {
			return errors.New("provider cannot restore scheduled permissions")
		}
		if err := s.SetMode(ctx, p.Mode); err != nil {
			return err
		}
		if err := a.append(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{ReplaceSettings: true, Model: a.state.Model, Mode: p.Mode})); err != nil {
			return err
		}
	}
	if p.Effort != a.state.Effort {
		s, ok := a.sess.(adapter.EffortSwitcher)
		if !ok {
			return errors.New("provider cannot restore scheduled effort")
		}
		if err := s.SetEffort(ctx, p.Effort); err != nil {
			return err
		}
		if err := a.append(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{Effort: &p.Effort})); err != nil {
			return err
		}
	}
	if p.ServiceTier != a.state.ServiceTier {
		s, ok := a.sess.(adapter.ServiceTierSwitcher)
		if !ok {
			return errors.New("provider cannot restore the scheduled service tier")
		}
		if err := s.SetServiceTier(ctx, p.ServiceTier); err != nil {
			return err
		}
		if err := a.append(proto.Emit(proto.ThreadConfigChanged, proto.ThreadConfigChangedPayload{ServiceTier: &p.ServiceTier})); err != nil {
			return err
		}
	}
	return nil
}

// StartScheduler is called once after providers and attachments are configured.
// The indexed lookup is cheap; no transcript needs to be attached or replayed
// until its schedule is due. Slow providers do not delay other threads.
func (m *Manager) StartScheduler() {
	ctx, cancel := context.WithCancel(context.Background())
	m.schedulerCancel = cancel
	m.schedulerWG.Add(1)
	go func() {
		defer m.schedulerWG.Done()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		var workers sync.WaitGroup
		defer workers.Wait()
		var active sync.Map
		for {
			ids, err := m.store.DueScheduleThreads(ctx, time.Now().UnixMilli())
			if err != nil && ctx.Err() == nil {
				m.logf("schedule lookup: %v", err)
			}
			for _, id := range ids {
				if _, loaded := active.LoadOrStore(id, true); loaded {
					continue
				}
				workers.Add(1)
				go func(id string) {
					defer workers.Done()
					defer active.Delete(id)
					a, err := m.View(ctx, id)
					if err == nil {
						err = a.scheduleTick(ctx, time.Now().UnixMilli())
					}
					if err != nil && ctx.Err() == nil {
						m.logf("scheduled prompt on %s: %v", id, fmt.Errorf("dispatch: %w", err))
					}
				}(id)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}
