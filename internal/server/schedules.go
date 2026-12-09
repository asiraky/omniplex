package server

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
)

// Agent schedules: the schedule, schedule_list and schedule_cancel tools,
// and the runner that starts a target-new schedule's runs. A schedule is the
// thread's own durable scheduled prompt (internal/thread/schedules.go); the
// tools only reach the calling thread's schedules.

const (
	// keepRuns is how many finished runs a target-new schedule keeps open;
	// older finished ones are closed as thread_close would.
	keepRuns = 10
	// listedFor is how long a schedule that will not fire again stays in
	// schedule_list after it last fired.
	listedFor = 24 * time.Hour
	// pruneTimeout bounds closing old runs: a worktree's teardown can be slow.
	pruneTimeout = 2 * time.Minute
)

// whenLayout is a firing time as an agent or a person reads it.
const whenLayout = "Mon 2 Jan 2006 15:04 MST"

type scheduleArgs struct {
	Prompt   string `json:"prompt"`
	At       string `json:"at"`
	Cron     string `json:"cron"`
	TimeZone string `json:"time_zone"`
	Target   string `json:"target"`
	Title    string `json:"title"`

	Harness   string `json:"harness"`
	Model     string `json:"model"`
	Effort    string `json:"effort"`
	Mode      string `json:"mode"`
	Workspace string `json:"workspace"`
	Branch    string `json:"branch"`
	Base      string `json:"base"`
}

// localLayouts are the times without an offset `at` takes, read in the zone.
var localLayouts = []string{"2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02 15:04:05", "2006-01-02 15:04"}

// parseAt reads `at`: RFC3339, or a local time read in loc. A local time
// the clock skips in loc (a spring-forward gap) is refused, not moved.
func parseAt(at string, loc *time.Location) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339, at); err == nil {
		return t, nil
	}
	for _, l := range localLayouts {
		t, err := time.ParseInLocation(l, at, loc)
		if err != nil {
			continue
		}
		// The wall clock as asked, against the one the instant shows there.
		if asked, _ := time.Parse(l, at); t.Format(l) != asked.Format(l) {
			return time.Time{}, badArgs("at %q does not exist in %s: the clock skips it when daylight saving starts; give another time, or RFC3339 with an offset", at, loc)
		}
		return t, nil
	}
	return time.Time{}, badArgs("at %q is not a time: give RFC3339 such as 2026-12-05T02:00:00+11:00, or a local time such as 2026-12-05T02:00 read in time_zone", at)
}

func loadZone(zone string) (*time.Location, error) {
	if zone == "" {
		return nil, badArgs("time_zone is required: an IANA zone such as Australia/Melbourne or UTC")
	}
	loc, err := thread.LoadZone(zone)
	if err != nil {
		return nil, badArgs("time_zone %q is not an IANA zone; use one such as Australia/Melbourne, Europe/London or UTC", zone)
	}
	return loc, nil
}

// when is a firing time in its zone, with the RFC3339 form beside it.
func when(ms int64, loc *time.Location) string {
	t := time.UnixMilli(ms).In(loc)
	return fmt.Sprintf("%s (%s)", t.Format(whenLayout), t.Format(time.RFC3339))
}

func zoneOf(p proto.ScheduledPrompt) *time.Location {
	if loc, err := thread.LoadZone(p.TimeZone); err == nil {
		return loc
	}
	return time.UTC
}

func (s *Server) scheduleTool(ctx context.Context, t toolThread, body []byte) (string, error) {
	var a scheduleArgs
	if err := decodeArgs(body, &a); err != nil {
		return "", err
	}
	a.Prompt = strings.TrimSpace(a.Prompt)
	a.At, a.Cron, a.Title = strings.TrimSpace(a.At), strings.TrimSpace(a.Cron), strings.TrimSpace(a.Title)
	if a.Prompt == "" {
		return "", badArgs("prompt is required: what to send when it fires, with everything needed to act on it then")
	}
	if (a.At == "") == (a.Cron == "") {
		return "", badArgs("give exactly one of at (a single time) or cron (a 5-field expression, repeating)")
	}
	loc, err := loadZone(a.TimeZone)
	if err != nil {
		return "", err
	}
	p := proto.ScheduledPrompt{ID: newID(), Prompt: a.Prompt, TimeZone: a.TimeZone, Title: a.Title, Cron: a.Cron, By: proto.ScheduleByAgent}
	if a.At != "" {
		at, err := parseAt(a.At, loc)
		if err != nil {
			return "", err
		}
		now := time.Now()
		if !at.After(now) {
			return "", badArgs("at %s is in the past; give a time from now on", at.In(loc).Format(whenLayout))
		}
		if at.Sub(now) > thread.ScheduleHorizon {
			return "", badArgs("at %s is more than 30 days ahead; a one-off can be at most 30 days out", at.In(loc).Format(whenLayout))
		}
		p.DueAt = at.UnixMilli()
	} else if err := thread.ParseCron(a.Cron); err != nil {
		return "", badArgs("cron %q: %v", a.Cron, err)
	}

	run := proto.ScheduleRun{Harness: a.Harness, Model: a.Model, Effort: a.Effort, Mode: a.Mode, Workspace: a.Workspace, Branch: strings.TrimSpace(a.Branch), Base: strings.TrimSpace(a.Base)}
	switch a.Target {
	case "", proto.ScheduleTargetThis:
		if run != (proto.ScheduleRun{}) {
			return "", badArgs("harness, model, effort, mode, workspace, branch and base only apply to target new: target this sends the prompt into this thread as it is")
		}
		p.Target = proto.ScheduleTargetThis
	case proto.ScheduleTargetNew:
		if a.Cron != "" && run.Branch != "" {
			// Every run would want the same branch, which only one worktree
			// can have checked out at a time.
			return "", badArgs("branch would put every run of a repeating schedule on the same branch; leave it out so each run gets its own new branch, or use base")
		}
		parent, err := s.store.Thread(ctx, t.id)
		if err != nil {
			return "", err
		}
		// Checked now, as delegate_task would, so an ask that can never
		// start (or would have more say than this thread) is refused here
		// rather than at 2am. Each firing checks again against the thread
		// as it then is.
		ask := runAsk(run, a.Prompt, a.Title)
		if _, err := s.planChild(ctx, parent, &ask); err != nil {
			return "", err
		}
		p.Target, p.Run = proto.ScheduleTargetNew, &run
	default:
		return "", badArgs("target is this or new, not %q", a.Target)
	}

	actor, err := s.mgr.View(ctx, t.id)
	if err != nil {
		return "", err
	}
	stored, err := actor.Schedule(ctx, p)
	if err != nil {
		if errors.Is(err, thread.ErrClosed) {
			return "", err
		}
		return "", badArgs("%v", err)
	}
	s.mgr.NotifyThread(t.id)

	var b strings.Builder
	fmt.Fprintf(&b, "Scheduled %s", stored.ID)
	if stored.Title != "" {
		fmt.Fprintf(&b, " %q", stored.Title)
	}
	if stored.Cron != "" {
		fmt.Fprintf(&b, ", repeating on %q in %s", stored.Cron, stored.TimeZone)
	} else {
		fmt.Fprintf(&b, ", once")
	}
	if stored.Target == proto.ScheduleTargetNew {
		b.WriteString(", each firing starting a new delegated thread that wakes you with its result")
	} else {
		b.WriteString(", sent into this thread")
	}
	fmt.Fprintf(&b, ". Next firing: %s. It survives restarts; cancel it with schedule_cancel.", when(stored.DueAt, loc))
	return b.String(), nil
}

// runAsk is the delegate_task ask a run is started with.
func runAsk(r proto.ScheduleRun, prompt, title string) delegateArgs {
	return delegateArgs{Prompt: prompt, Title: title, Harness: r.Harness, Model: r.Model, Effort: r.Effort, Mode: r.Mode, Workspace: r.Workspace, Branch: r.Branch, Base: r.Base}
}

// active is a schedule that will fire again.
func active(p proto.ScheduledPrompt) bool { return p.Status == "pending" || p.Status == "ready" }

// listed reports whether schedule_list shows p: an agent's or a person's
// schedule (not a usage-limit continuation) that will fire again or fired in
// the last day.
func listed(p proto.ScheduledPrompt, now time.Time) bool {
	if p.Kind == proto.ScheduleLimit {
		return false
	}
	if active(p) {
		return true
	}
	last := max(p.DueAt, p.LastFiredAt)
	return now.Sub(time.UnixMilli(last)) <= listedFor
}

func (s *Server) threadSchedules(ctx context.Context, id string) (*thread.Actor, []proto.ScheduledPrompt, error) {
	actor, err := s.mgr.View(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	st, err := actor.WireState(ctx, 1)
	if err != nil {
		return nil, nil, err
	}
	return actor, st.Scheduled, nil
}

func (s *Server) scheduleList(ctx context.Context, t toolThread) (string, error) {
	_, all, err := s.threadSchedules(ctx, t.id)
	if err != nil {
		return "", err
	}
	now := time.Now()
	var b strings.Builder
	for _, p := range all {
		if !listed(p, now) {
			continue
		}
		loc := zoneOf(p)
		fmt.Fprintf(&b, "- %s", p.ID)
		if p.Title != "" {
			fmt.Fprintf(&b, " %q", p.Title)
		}
		if p.Target == proto.ScheduleTargetNew {
			b.WriteString(": target new thread")
		} else {
			b.WriteString(": target this thread")
		}
		if p.Cron != "" {
			fmt.Fprintf(&b, ", cron %q in %s", p.Cron, p.TimeZone)
		} else {
			fmt.Fprintf(&b, ", at %s in %s", time.UnixMilli(p.DueAt).In(loc).Format(time.RFC3339), p.TimeZone)
		}
		if p.By == proto.ScheduleByAgent {
			b.WriteString(", made by an agent")
		} else {
			b.WriteString(", made by the user")
		}
		fmt.Fprintf(&b, ", %s.", p.Status)
		if active(p) {
			fmt.Fprintf(&b, " Next firing: %s.", when(p.DueAt, loc))
		}
		lastAt, lastOutcome := p.LastFiredAt, p.LastOutcome
		if lastAt == 0 && p.Cron == "" && (p.Status == "sent" || p.Status == "failed") {
			// A one-off sent into this thread records only its status: it
			// fired at its due time.
			lastAt, lastOutcome = p.DueAt, p.Status
		}
		if lastAt != 0 {
			fmt.Fprintf(&b, " Last firing: %s, %s", when(lastAt, loc), cmp.Or(lastOutcome, "fired"))
			if p.LastThreadID != "" {
				fmt.Fprintf(&b, ", run %s", p.LastThreadID)
			}
			b.WriteString(".")
		}
		if p.Error != "" {
			fmt.Fprintf(&b, " Error: %s.", strings.TrimSuffix(p.Error, "."))
		}
		b.WriteString("\n")
	}
	if b.Len() == 0 {
		return "This thread has no schedules.", nil
	}
	return strings.TrimSuffix(b.String(), "\n"), nil
}

type scheduleCancelArgs struct {
	ID string `json:"id"`
}

func (s *Server) scheduleCancel(ctx context.Context, t toolThread, body []byte) (string, error) {
	var a scheduleCancelArgs
	if err := decodeArgs(body, &a); err != nil {
		return "", err
	}
	if a.ID == "" {
		return "", badArgs("id is required: a schedule id from schedule or schedule_list")
	}
	// A revision can move under the cancel when it fires; read again then.
	for range 3 {
		actor, all, err := s.threadSchedules(ctx, t.id)
		if err != nil {
			return "", err
		}
		i := slices.IndexFunc(all, func(p proto.ScheduledPrompt) bool { return p.ID == a.ID && p.Kind != proto.ScheduleLimit })
		if i < 0 {
			return "", &toolError{code: http.StatusNotFound, msg: "this thread has no schedule " + a.ID + "; schedule_list shows its schedules"}
		}
		p := all[i]
		if !active(p) {
			return fmt.Sprintf("Schedule %s will not fire again: it is %s.", p.ID, p.Status), nil
		}
		err = actor.ScheduleAction(ctx, "cancel_schedule", p.ID, p.Revision)
		if err == nil {
			s.mgr.NotifyThread(t.id)
			return fmt.Sprintf("Cancelled schedule %s: it will not fire again.", p.ID), nil
		}
		if errors.Is(err, thread.ErrClosed) {
			return "", err
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
	}
	return "", badArgs("schedule %s kept changing while it was being cancelled; try again", a.ID)
}

// ---- runs: the thread package's ScheduleRunner ----

// scheduleRunner starts and prunes the runs of target-new schedules.
type scheduleRunner struct{ s *Server }

var _ thread.ScheduleRunner = scheduleRunner{}

// runTitle is "<title> · <date>", the date the firing's in the schedule's
// zone. A schedule with no title is named by its prompt's start.
func runTitle(p proto.ScheduledPrompt, firedAt int64) string {
	return thread.ScheduleName(p) + " · " + time.UnixMilli(firedAt).In(zoneOf(p)).Format("Mon 2 Jan 15:04")
}

// Working reports a run not yet finished: at work, waiting on someone, yet
// to start, or still collecting what it delegated. A run that is gone is not.
func (r scheduleRunner) Working(ctx context.Context, runID string) bool {
	if runID == "" {
		return false
	}
	meta, err := r.s.store.Thread(ctx, runID)
	if err != nil || meta.Deleting {
		return false
	}
	l, err := r.s.lookAt(ctx, meta)
	if err != nil {
		return true // cannot tell: the doubt goes to the run in hand
	}
	_, done := finished(l.att, l.d, l.hold)
	return !done || r.s.orch.busy(runID)
}

// StartRun starts one firing's run as a delegated child of parentID, its
// ask resolved and capped against the parent as it is now, and owes its
// result to the parent so the parent is woken with it as by delegate_task.
func (r scheduleRunner) StartRun(ctx context.Context, parentID string, p proto.ScheduledPrompt, firedAt int64) (string, error) {
	s := r.s
	parent, err := s.store.Thread(ctx, parentID)
	if err != nil {
		return "", err
	}
	if parent.Phase == "closed" || parent.Deleting {
		return "", thread.ErrClosed
	}
	var run proto.ScheduleRun
	if p.Run != nil {
		run = *p.Run
	}
	actor, _, err := s.spawnChild(ctx, parent, runAsk(run, p.Prompt, runTitle(p, firedAt)))
	if err != nil {
		var te *toolError
		if errors.As(err, &te) {
			return "", errors.New(te.msg)
		}
		return "", err
	}
	if _, err := actor.Prompt(ctx, p.Prompt, nil, proto.OriginScheduled); err != nil {
		// A run that never got its prompt would sit idle and count as one
		// kept: it goes, and the firing fails.
		if meta, merr := s.store.Thread(ctx, actor.ID); merr == nil {
			cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), pruneTimeout)
			if _, cerr := s.closeTree(cctx, meta); cerr != nil {
				s.logf("close scheduled run %s that could not start: %v", actor.ID, cerr)
			}
			cancel()
		}
		return "", fmt.Errorf("the run's prompt could not be sent: %w", err)
	}
	s.orch.owe(actor.ID, parent.ID, 0)
	s.mgr.NotifyThread(actor.ID)
	return actor.ID, nil
}

// PruneRuns keeps the newest keepRuns finished runs and closes the older
// finished ones. A run at work, waiting on the user, pinned, still
// collecting what it delegated, or whose result has not reached the parent
// yet is never closed. It returns the runs no longer open: closed now, or
// closed or deleted before.
func (r scheduleRunner) PruneRuns(ctx context.Context, parentID string, runs []string) []string {
	s := r.s
	var gone, done []string // done: finished and closable, oldest first
	for _, id := range runs {
		switch _, st := s.runState(ctx, id); st {
		case runGone:
			gone = append(gone, id)
		case runClosable:
			done = append(done, id)
		}
	}
	old := done[:max(0, len(done)-keepRuns)]
	if len(old) > 0 && pruneChosen != nil {
		pruneChosen(old)
	}
	for _, id := range old {
		// Looked at again just before it goes: since the pass above it may
		// have been pinned, sent more work, or begun waiting on someone.
		meta, st := s.runState(ctx, id)
		if st == runGone {
			gone = append(gone, id)
		}
		if st != runClosable {
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, pruneTimeout)
		_, err := s.closeTree(cctx, meta)
		cancel()
		if err != nil {
			s.logf("close old scheduled run %s: %v", id, err)
			continue
		}
		gone = append(gone, id)
	}
	return gone
}

// pruneChosen, when set (by tests), is called with the runs PruneRuns chose
// to close, before it closes them.
var pruneChosen func(ids []string)

// Where a scheduled run stands for pruning.
const (
	runKept     = iota // open, and not to be closed now
	runGone            // closed, deleted or being deleted
	runClosable        // finished, its result delivered, and not pinned
)

// runState is where a run stands for pruning, as it is now. A run at work,
// waiting on the user, pinned, still collecting what it delegated, or whose
// result has not reached the parent yet is kept.
func (s *Server) runState(ctx context.Context, id string) (store.ThreadMeta, int) {
	meta, err := s.store.Thread(ctx, id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			return meta, runGone
		}
		return meta, runKept
	}
	if meta.Deleting || meta.Phase == "closed" {
		return meta, runGone
	}
	if meta.Pinned || s.orch.owes(id) {
		return meta, runKept
	}
	l, err := s.lookAt(ctx, meta)
	if err != nil {
		return meta, runKept
	}
	if l.att == projection.AttentionClosed {
		return meta, runGone
	}
	// finished is false for a run at work or waiting on the user; result
	// is false too while it collects what it delegated.
	if _, ok := s.result(l); ok {
		return meta, runClosable
	}
	return meta, runKept
}

// pruneAfter closes a parent's old scheduled runs once one of them has
// finished and its result is on the way to the parent, so a schedule keeps
// keepRuns finished runs without waiting for its next firing.
func (s *Server) pruneAfter(ctx context.Context, parentID, child string) {
	actor, all, err := s.threadSchedules(ctx, parentID)
	if err != nil {
		return
	}
	for _, p := range all {
		if p.Target != proto.ScheduleTargetNew || !slices.Contains(p.Runs, child) {
			continue
		}
		gone := scheduleRunner{s}.PruneRuns(ctx, parentID, p.Runs)
		if len(gone) == 0 {
			continue
		}
		if err := actor.UpdateScheduleRun(ctx, thread.ScheduleRunUpdate{ID: p.ID, Gone: gone}); err != nil && !errors.Is(err, thread.ErrClosed) {
			s.logf("forget closed runs of schedule %s: %v", p.ID, err)
		}
		s.mgr.NotifyThread(parentID)
	}
}

// owes reports a result still owed to child's parent: a run whose result
// has not gone out yet is not closed under it.
func (o *orchestrator) owes(child string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	_, ok := o.owed[child]
	return ok
}
