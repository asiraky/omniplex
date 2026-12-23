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

// scheduleGrace is how late a firing may still go out: one that came due
// while the server was down fires on start if it is no later than this, and
// is missed otherwise.
const scheduleGrace = int64(time.Hour / time.Millisecond)

// ScheduleHorizon is how far ahead a one-off may be set.
const ScheduleHorizon = 30 * 24 * time.Hour

// Schedule creates a schedule, or edits one (Revision > 0), and returns it as
// stored, with DueAt its next firing. See handleSchedule for what a caller
// may set.
func (a *Actor) Schedule(ctx context.Context, p proto.ScheduledPrompt) (proto.ScheduledPrompt, error) {
	v, err := a.call(ctx, command{kind: "schedule_prompt", schedule: &p})
	if err != nil {
		return proto.ScheduledPrompt{}, err
	}
	stored, _ := v.(proto.ScheduledPrompt)
	return stored, nil
}
func (a *Actor) ScheduleAction(ctx context.Context, action, id string, revision int) error {
	if action != "cancel_schedule" && action != "send_schedule" {
		return errors.New("unknown schedule action")
	}
	_, err := a.call(ctx, command{kind: action, schedule: &proto.ScheduledPrompt{ID: id, Revision: revision}})
	return err
}
func (a *Actor) scheduleTick(ctx context.Context, now int64) error {
	_, err := a.tickSchedules(ctx, now)
	return err
}

// tickSchedules fires what is due at now. Target-new firings come back
// recorded but not started: the manager starts them outside the actor.
func (a *Actor) tickSchedules(ctx context.Context, now int64) ([]scheduleFiring, error) {
	v, err := a.call(ctx, command{kind: "schedule_tick", now: now})
	firings, _ := v.([]scheduleFiring)
	return firings, err
}

// ScheduleRunUpdate records what happened to a target-new firing, or forgets
// closed runs.
type ScheduleRunUpdate struct {
	ID      string   // schedule id
	RunID   string   // set when a run started: appended to Runs, becomes LastThreadID
	Outcome string   // "" (no change) | "started" | "skipped" | "failed"
	Error   string   // with Outcome "failed"
	Gone    []string // run ids to drop from Runs
}

func (a *Actor) UpdateScheduleRun(ctx context.Context, u ScheduleRunUpdate) error {
	_, err := a.call(ctx, command{kind: "schedule_run", scheduleRun: &u})
	return err
}

// ScheduleRunner starts target-new runs. The server implements it.
type ScheduleRunner interface {
	// Working reports whether a run is still working (so this firing is skipped).
	Working(ctx context.Context, runID string) bool
	// StartRun starts one firing's run as a delegated child of parentID
	// (titled, settings resolved and capped at the parent's) and returns its
	// thread id.
	StartRun(ctx context.Context, parentID string, p proto.ScheduledPrompt, firedAt int64) (string, error)
	// PruneRuns closes the oldest finished runs beyond the keep limit (never
	// working, waiting or pinned ones) and returns the ids that are no longer
	// open (closed now or already gone).
	PruneRuns(ctx context.Context, parentID string, runs []string) []string
}

// SetScheduleRunner sets what starts target-new runs. Without one, such
// firings fail.
func (m *Manager) SetScheduleRunner(r ScheduleRunner) {
	m.runnerMu.Lock()
	m.scheduleRunner = r
	m.runnerMu.Unlock()
}

func (m *Manager) runner() ScheduleRunner {
	m.runnerMu.Lock()
	defer m.runnerMu.Unlock()
	return m.scheduleRunner
}

// scheduleFiring is a target-new firing the actor has recorded, for the
// manager to start.
type scheduleFiring struct {
	schedule proto.ScheduledPrompt // as recorded: LastThreadID is the previous run
	firedAt  int64                 // the due time it fired for
}

func (a *Actor) handleSchedule(c command) (any, error) {
	now := c.now
	if now == 0 {
		now = time.Now().UnixMilli()
	}
	if a.state.Closed {
		return nil, ErrClosed
	}
	switch c.kind {
	case "schedule_tick":
		return a.dispatchScheduled(now)
	case "schedule_run":
		return nil, a.recordScheduleRun(*c.scheduleRun)
	}
	p := *c.schedule
	old := a.scheduled(p.ID)
	if p.ID == "" {
		return nil, errors.New("schedule id is required")
	}
	if c.kind == "schedule_prompt" && p.Revision == 0 && old != nil {
		return *old, nil
	} // retried creation
	if old != nil && (old.Revision != p.Revision || old.Status == "sent" || old.Status == "cancelled") {
		return nil, errors.New("schedule changed or already sent; refresh and try again")
	}
	if old == nil && (p.Revision != 0 || c.kind != "schedule_prompt") {
		return nil, errors.New("schedule no longer exists")
	}
	if c.kind == "schedule_prompt" {
		if strings.TrimSpace(p.Prompt) == "" && len(p.Images) == 0 {
			return nil, errors.New("write a message first")
		}
		if _, err := LoadZone(p.TimeZone); err != nil {
			return nil, err
		}
		p.Title = strings.TrimSpace(p.Title)
		p.Cron = strings.Join(strings.Fields(p.Cron), " ")
		if old == nil {
			switch p.Target {
			case "", proto.ScheduleTargetThis, proto.ScheduleTargetNew:
			default:
				return nil, errors.New(`target must be "this" or "new"`)
			}
			if p.Run != nil && p.Target != proto.ScheduleTargetNew {
				return nil, errors.New("harness, model and the other run options need target new")
			}
			// Kind is the server's to set: what is made through here is
			// never a usage-limit continuation. The record of firings
			// starts empty.
			p.Model, p.Mode, p.Effort, p.ServiceTier, p.Kind = a.state.Model, a.state.Mode, a.state.Effort, a.state.ServiceTier, ""
			p.LastFiredAt, p.LastOutcome, p.LastThreadID, p.Runs = 0, "", "", nil
		} else {
			// An edit changes what is sent and when, never where it goes,
			// who made it, the settings it runs with, or its record.
			if old.Cron != "" && p.Cron == "" {
				return nil, errors.New("a repeating schedule needs a cron expression")
			}
			if old.Cron == "" && p.Cron != "" {
				return nil, errors.New("a one-off schedule cannot be made repeating; cancel it and make a new one")
			}
			p.Model, p.Mode, p.Effort, p.ServiceTier, p.Kind = old.Model, old.Mode, old.Effort, old.ServiceTier, old.Kind
			p.Target, p.Run, p.By = old.Target, old.Run, old.By
			p.LastFiredAt, p.LastOutcome, p.LastThreadID, p.Runs = old.LastFiredAt, old.LastOutcome, old.LastThreadID, old.Runs
		}
		if p.Cron != "" {
			next, err := NextCron(p.Cron, p.TimeZone, time.UnixMilli(now))
			if err != nil {
				return nil, err
			}
			p.DueAt = next.UnixMilli()
			// The last firing's record stays with it.
			if old != nil {
				p.Error, p.TurnID = old.Error, old.TurnID
			}
		} else {
			if p.DueAt <= now || p.DueAt-now > ScheduleHorizon.Milliseconds() {
				return nil, errors.New("choose a time in the next 30 days")
			}
			p.Error = ""
			p.TurnID = ""
		}
		p.Status = "pending"
	} else {
		p = *old
		if c.kind == "cancel_schedule" {
			p.Status = "cancelled"
			if p.Cron == "" {
				p.TurnID = ""
			}
		} else {
			p.Status = "ready"
			p.DueAt = now
			if p.Cron == "" {
				p.Error = ""
				p.TurnID = ""
			}
		}
	}
	p.Revision++
	if err := a.append(proto.Emit(proto.PromptScheduled, p)); err != nil {
		return nil, err
	}
	if stored := a.scheduled(p.ID); stored != nil {
		return *stored, nil
	}
	return p, nil
}

// scheduled is a copy of the schedule with this id, or nil.
func (a *Actor) scheduled(id string) *proto.ScheduledPrompt {
	for i := range a.state.Scheduled {
		if a.state.Scheduled[i].ID == id {
			p := a.state.Scheduled[i]
			return &p
		}
	}
	return nil
}

func (a *Actor) recordScheduleRun(u ScheduleRunUpdate) error {
	old := a.scheduled(u.ID)
	if old == nil {
		return errors.New("schedule no longer exists")
	}
	p := *old
	changed := false
	if u.RunID != "" {
		p.Runs = append(slices.Clip(p.Runs), u.RunID)
		p.LastThreadID = u.RunID
		changed = true
	}
	switch u.Outcome {
	case "":
	case "started", "skipped":
		p.LastOutcome, p.Error = u.Outcome, ""
		changed = true
	case "failed":
		p.LastOutcome, p.Error = u.Outcome, u.Error
		// A one-off had its one chance.
		if p.Cron == "" {
			p.Status = "failed"
		}
		changed = true
	default:
		return fmt.Errorf("unknown schedule outcome %q", u.Outcome)
	}
	if len(u.Gone) > 0 {
		kept := slices.DeleteFunc(slices.Clone(p.Runs), func(id string) bool { return slices.Contains(u.Gone, id) })
		if len(kept) != len(p.Runs) {
			p.Runs = kept
			changed = true
		}
	}
	if !changed {
		return nil
	}
	p.Revision++
	return a.append(proto.Emit(proto.PromptScheduled, p))
}

// missedScheduleText is the line the thread gets for a firing it missed.
func missedScheduleText(p proto.ScheduledPrompt) string {
	when := time.UnixMilli(p.DueAt)
	if loc, err := LoadZone(p.TimeZone); err == nil {
		when = when.In(loc)
	}
	what := "a scheduled message"
	if name := ScheduleName(p); name != "" {
		what = `scheduled "` + name + `"`
	}
	// The server may have been down, or the firing waited behind a busy
	// thread and then a restart: either way, it did not go out in time.
	return fmt.Sprintf("Missed %s due %s — it could not be sent within an hour of its time.", what, when.Format("Mon 2 Jan 15:04 MST"))
}

// ScheduleName is the title, or the start of the prompt's first line.
func ScheduleName(p proto.ScheduledPrompt) string {
	if p.Title != "" {
		return p.Title
	}
	line, _, _ := strings.Cut(strings.TrimSpace(p.Prompt), "\n")
	line = strings.TrimSpace(line)
	if r := []rune(line); len(r) > 40 {
		line = strings.TrimSpace(string(r[:40])) + "…"
	}
	return line
}

// advance moves a repeating schedule to its next firing after now.
func advance(p *proto.ScheduledPrompt, now int64) error {
	next, err := NextCron(p.Cron, p.TimeZone, time.UnixMilli(now))
	if err != nil {
		return err
	}
	p.DueAt = next.UnixMilli()
	p.Status = "pending"
	return nil
}

func (a *Actor) dispatchScheduled(now int64) ([]scheduleFiring, error) {
	if a.scheduleReady == nil {
		a.scheduleReady = &sync.Map{}
	}
	var fired []scheduleFiring
	schedules := append([]proto.ScheduledPrompt(nil), a.state.Scheduled...)
	sort.SliceStable(schedules, func(i, j int) bool { return schedules[i].DueAt < schedules[j].DueAt })
	for _, p := range schedules {
		if (p.Status != "pending" && p.Status != "ready") || p.DueAt > now {
			continue
		}
		key := a.ID + ":" + p.ID
		_, pickedUp := a.scheduleReady.Load(key)
		if p.Status == "pending" || !pickedUp {
			grace := scheduleGrace
			if p.Kind == proto.ScheduleLimit {
				grace = limitGrace
			}
			if now-p.DueAt > grace {
				// A repeating schedule fires once for its latest occurrence
				// still within the grace; the ones before it are skipped.
				latest, ok := latestOccurrence(p, now, grace)
				if !ok {
					if err := a.missSchedule(p, now); err != nil {
						return fired, err
					}
					continue
				}
				p.DueAt = latest
			}
		}
		// A new thread's run never needs this thread's harness, nor waits
		// for it to be free.
		if p.Target == proto.ScheduleTargetNew {
			f, err := a.recordFiring(p, now)
			if err != nil {
				return fired, err
			}
			if f != nil {
				fired = append(fired, *f)
			}
			continue
		}
		if p.Status == "pending" || !pickedUp {
			p.Revision++
			p.Status = "ready"
			if err := a.append(proto.Emit(proto.PromptScheduled, p)); err != nil {
				return fired, err
			}
			a.scheduleReady.Store(key, true)
		}

		// Resume in the actor, without racing another activation or human command.
		if a.sess == nil {
			reply := make(chan cmdResult, 1)
			a.handle(command{kind: cmdActivate, resume: true, reply: reply})
			if result := <-reply; result.err != nil {
				if errors.Is(result.err, errShutdown) {
					// Still ready: the next server picks it up.
					return fired, result.err
				}
				return fired, a.failSchedule(p, now, result.err)
			}
		}
		// A queue goes ahead of a schedule, except what is held. A prompt a
		// human holds waits for someone who may not come for hours. What a
		// usage limit holds waits for the next turn to start, and the
		// continuation is the turn it waits for. A human's schedule goes past
		// it only while none is armed — with the reset unknown it is the way
		// round the limit; with one armed it waits, queue or not, since
		// starting first would call the continuation off.
		//
		// A repeating schedule waiting here stays ready while its next
		// firings come and go: they are skipped, not stacked, and the next
		// is counted from when this one goes out.
		behindContinuation := a.state.QueueHeld() && p.Kind != proto.ScheduleLimit && a.limitArmed()
		queued := slices.ContainsFunc(a.state.Queued, func(q projection.QueuedPrompt) bool { return !q.Held && !a.state.HeldByLimit(q) })
		if a.running() || len(a.state.Pending) > 0 || a.state.Questions() > 0 || queued || behindContinuation {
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
				return fired, a.failSchedule(p, now, errors.New("a scheduled attachment is missing"))
			}
		}
		// Restore this instruction's saved settings before sending. They become the
		// thread's active settings, visibly, just like a manual settings change.
		// A continuation carries on with the thread as it now is: a model
		// picked while waiting out the limit is not reverted under the human.
		// So does an agent's schedule: restoring would let an agent undo a
		// permission the user narrowed after it scheduled.
		if p.Kind != proto.ScheduleLimit && p.By != proto.ScheduleByAgent {
			if err := a.scheduleSettings(p); err != nil {
				return fired, a.failSchedule(p, now, err)
			}
		}
		// A repeating schedule moves on to its next firing before this one
		// starts, so the turn's start leaves it pending. The turn's failure
		// is still recorded on it, through TurnID.
		if p.Cron != "" {
			firedAt := p.DueAt
			if err := advance(&p, now); err != nil {
				return fired, a.failSchedule(p, now, err)
			}
			p.Revision++
			p.LastFiredAt, p.LastOutcome, p.Error, p.TurnID = firedAt, "sent", "", ""
			if err := a.append(proto.Emit(proto.PromptScheduled, p)); err != nil {
				return fired, err
			}
			a.scheduleReady.Delete(key)
		}
		// A usage-limit continuation is the thread carrying on with work a
		// limit cut, not a person's schedule firing.
		origin := proto.OriginScheduled
		if p.Kind == proto.ScheduleLimit {
			origin = proto.OriginRecovery
		}
		_, err := a.startTurn(context.Background(), p.Prompt, images, nil, p.ID, origin, "", nil)
		if errors.As(err, new(*putBackError)) {
			// In the queue, which starts it once the harness is done.
			return fired, nil
		}
		if err != nil {
			// A durable turn already records a provider failure. Never resend it.
			if current := a.scheduled(p.ID); current != nil && current.TurnID != "" {
				return fired, err
			}
			if current := a.scheduled(p.ID); current != nil {
				p = *current
			}
			return fired, a.failSchedule(p, now, err)
		}
		return fired, nil
	}
	return fired, nil
}

// missSchedule records a firing more than the grace late: the server was
// down when it came due, or it waited behind a busy thread across a restart.
// A one-off is missed; a repeating schedule, none of whose occurrences is
// within the grace, moves on to its next firing after now. Either way the thread is told, once (see the
// projection's PromptScheduled).
func (a *Actor) missSchedule(p proto.ScheduledPrompt, now int64) error {
	p.Revision++
	p.LastFiredAt, p.LastOutcome, p.TurnID = p.DueAt, "missed", ""
	if p.Kind == proto.ScheduleLimit {
		p.Error = "The host did not pick up this continuation within a day of the limit resetting."
	} else {
		p.Error = missedScheduleText(p)
	}
	if p.Cron == "" {
		p.Status = "missed"
	} else if err := advance(&p, now); err != nil {
		p.Status, p.Error = "failed", err.Error()
	}
	a.scheduleReady.Delete(a.ID + ":" + p.ID)
	return a.append(proto.Emit(proto.PromptScheduled, p))
}

// recordFiring records a target-new firing before its run starts: a one-off
// is sent, a repeating schedule moves on to its next firing. Its outcome is
// recorded once the run has started (UpdateScheduleRun). A repeating schedule
// with no next firing ends failed, and nothing is started (nil firing).
func (a *Actor) recordFiring(p proto.ScheduledPrompt, now int64) (*scheduleFiring, error) {
	f := p
	f.Revision++
	f.LastFiredAt, f.LastOutcome, f.Error, f.TurnID = p.DueAt, "", "", ""
	if p.Cron == "" {
		f.Status = "sent"
	} else if err := advance(&f, now); err != nil {
		return nil, a.failSchedule(p, now, err)
	}
	if err := a.append(proto.Emit(proto.PromptScheduled, f)); err != nil {
		return nil, err
	}
	return &scheduleFiring{schedule: f, firedAt: p.DueAt}, nil
}

// latestOccurrence is a repeating schedule's last occurrence at or before
// now, if it is no more than grace before now. The walk starts at the grace's
// edge, however long the server was down, so it covers at most an hour of
// occurrences.
func latestOccurrence(p proto.ScheduledPrompt, now, grace int64) (int64, bool) {
	if p.Cron == "" {
		return 0, false
	}
	var latest int64
	after := time.UnixMilli(now - grace - 1)
	for {
		next, err := NextCron(p.Cron, p.TimeZone, after)
		if err != nil || next.UnixMilli() > now {
			break
		}
		latest, after = next.UnixMilli(), next
	}
	return latest, latest != 0
}

// failSchedule records a firing that could not go out. A one-off fails; a
// repeating schedule records it and carries on from its next firing.
func (a *Actor) failSchedule(p proto.ScheduledPrompt, now int64, err error) error {
	p.Revision++
	p.Error = err.Error()
	p.LastOutcome = "failed"
	if p.Cron == "" {
		p.Status = "failed"
	} else {
		if p.DueAt <= now {
			p.LastFiredAt = p.DueAt
		}
		if aerr := advance(&p, now); aerr != nil {
			p.Status, p.Error = "failed", aerr.Error()
		}
	}
	a.scheduleReady.Delete(a.ID + ":" + p.ID)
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
					if err := m.FireSchedules(ctx, id, time.Now().UnixMilli()); err != nil && ctx.Err() == nil {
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

// FireSchedules is one scheduler pass over a thread at now: what is due fires,
// and a target-new firing's run is started (or skipped) and recorded before it
// returns.
func (m *Manager) FireSchedules(ctx context.Context, threadID string, now int64) error {
	a, err := m.View(ctx, threadID)
	if err != nil {
		return err
	}
	fired, err := a.tickSchedules(ctx, now)
	errs := []error{err}
	for _, f := range fired {
		errs = append(errs, m.startScheduledRun(ctx, a, f))
	}
	return errors.Join(errs...)
}

// startScheduledRun starts a target-new firing's run, outside the actor:
// starting a thread takes a while, and the parent's actor stays free for its
// own turns meanwhile. A firing whose previous run is still working is
// skipped. Then finished runs beyond the keep limit are closed.
func (m *Manager) startScheduledRun(ctx context.Context, a *Actor, f scheduleFiring) error {
	p := f.schedule
	r := m.runner()
	u := ScheduleRunUpdate{ID: p.ID}
	runs := slices.Clone(p.Runs)
	switch {
	case r == nil:
		u.Outcome, u.Error = "failed", "this server cannot start scheduled threads"
	case p.LastThreadID != "" && r.Working(ctx, p.LastThreadID):
		u.Outcome = "skipped"
	default:
		id, err := r.StartRun(ctx, a.ID, p, f.firedAt)
		if err != nil {
			u.Outcome, u.Error = "failed", err.Error()
		} else {
			u.RunID, u.Outcome = id, "started"
			runs = append(runs, id)
		}
	}
	if err := a.UpdateScheduleRun(ctx, u); err != nil {
		return err
	}
	if r == nil || len(runs) == 0 {
		return nil
	}
	gone := r.PruneRuns(ctx, a.ID, runs)
	if len(gone) == 0 {
		return nil
	}
	return a.UpdateScheduleRun(ctx, ScheduleRunUpdate{ID: p.ID, Gone: gone})
}
