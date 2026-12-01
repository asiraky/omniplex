package thread

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
)

// checkpointer keeps the snapshots that bracket each turn, and turns a finished
// turn into the file list a card renders.
//
// Every turn is measured between two snapshots of its own: one taken before the
// harness is told anything, one taken after it stops. Chaining them instead —
// reusing each turn's closing snapshot as the next turn's baseline — would be
// one snapshot cheaper, but it makes every gap a lie. A snapshot that fails, is
// dropped, or never happens leaves the next turn measured from further back than
// it should be, reporting work somebody else did; and anything a person edits
// between turns is billed to the agent. A card that is missing is a card nobody
// reads. A card that is wrong is one somebody believes.
//
// Snapshots all happen on one goroutine, in the order the jobs arrive, which is
// what lets the baseline pass from job to job without a lock.
type checkpointer struct {
	threadID string
	root     string
	emit     func(proto.Emission)
	logf     func(string, ...any)

	jobs chan checkpointJob
	// ctx is cancelled by stop, which kills any Git process still running.
	ctx      context.Context
	cancel   context.CancelFunc
	finished chan struct{}
	once     sync.Once
}

// checkpointJob is one unit of work for the snapshot goroutine.
type checkpointJob struct {
	// kind is baseline, turn or restore.
	kind   string
	turnID string
	// ack is closed once the job has been handled, so a caller can wait for the
	// baseline to exist before letting the harness touch the checkout.
	ack chan struct{}
	// done hears how a restore went. Only a restore has one.
	done chan error
}

const (
	jobBaseline = "baseline"
	jobTurn     = "turn"
	jobRestore  = "restore"
)

// A snapshot of a large checkout is slow, but it is not unbounded.
const checkpointTimeout = 2 * time.Minute

// Turns arrive one at a time and contribute two jobs each, so this only has to
// absorb a burst. A queue that grows without limit would be a leak.
const checkpointQueue = 16

// How long to wait for the snapshot goroutine to notice it has been stopped.
// Cancelling kills the Git process, so this is a backstop, not the usual path.
const checkpointStopGrace = 5 * time.Second

// newCheckpointer starts the snapshot goroutine for a thread, or answers nil
// when the thread has no Git checkout to snapshot — which is not a failure,
// only a thread whose turns will carry no cards.
func newCheckpointer(cwd, threadID string, emit func(proto.Emission), logf func(string, ...any)) *checkpointer {
	probe, cancelProbe := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelProbe()

	root := repoRoot(probe, cwd)
	if root == "" {
		return nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	c := &checkpointer{
		threadID: threadID,
		root:     root,
		emit:     emit,
		logf:     logf,
		jobs:     make(chan checkpointJob, checkpointQueue),
		ctx:      ctx,
		cancel:   cancel,
		finished: make(chan struct{}),
	}
	go c.run()
	return c
}

// baseline takes the snapshot a turn will be measured against, and waits for it.
//
// The wait is the point. A baseline taken while the harness is already writing
// has the turn's own early edits inside it, and those edits then go missing from
// the card — the turn looks like it did less than it did. So the prompt does not
// go out until the picture of the checkout beforehand exists.
//
// It answers whether the baseline is usable. When it is not, the turn gets no
// card at all: measuring against a baseline of unknown age would produce a list
// that looks authoritative and is not.
func (c *checkpointer) baseline(ctx context.Context, turnID string) bool {
	if c == nil || turnID == "" {
		return false
	}
	ack := make(chan struct{})
	if !c.submit(checkpointJob{kind: jobBaseline, turnID: turnID, ack: ack}) {
		return false
	}
	select {
	case <-ack:
		return true
	case <-ctx.Done():
		// The turn goes ahead regardless: a prompt that never reaches the
		// harness costs far more than a missing card.
		c.logf("baseline for %s did not settle in time; this turn gets no file list", c.threadID)
		return false
	case <-c.ctx.Done():
		return false
	}
}

// turnEnded snapshots the checkout and reports what the turn changed. It is only
// called for a turn whose baseline settled.
func (c *checkpointer) turnEnded(turnID string) {
	if c == nil || turnID == "" {
		return
	}
	c.submit(checkpointJob{kind: jobTurn, turnID: turnID})
}

// submit drops the job rather than blocking the actor loop. A missing card is a
// far smaller problem than a thread that stops answering. It reports whether
// the job was taken, so a caller waiting on an ack does not wait for one that
// will never come.
func (c *checkpointer) submit(job checkpointJob) bool {
	select {
	case c.jobs <- job:
		return true
	case <-c.ctx.Done():
		return false
	default:
		c.logf("checkpoint queue full on %s; skipping a turn's file list", c.threadID)
		return false
	}
}

// restore puts the checkout back to turnID's starting snapshot (see
// restoreCheckpoint), and waits for it. It runs on the snapshot goroutine, in
// line with the rest: the closing snapshot of the turn that just ended may
// still be waiting there, and taken after the restore it would measure the
// restore as that turn's work. Unlike a snapshot it is never dropped for a
// full queue, since someone asked for it and is waiting on the answer; nor
// does the caller give up on it once it is queued, since a restore cut off
// halfway would leave the checkout matching neither picture. Only stop, or
// the snapshot timeout, ends one early.
func (c *checkpointer) restore(ctx context.Context, turnID string) error {
	if c == nil {
		return errNoCheckpoints
	}
	done := make(chan error, 1)
	select {
	case c.jobs <- checkpointJob{kind: jobRestore, turnID: turnID, done: done}:
	case <-ctx.Done():
		return ctx.Err()
	case <-c.ctx.Done():
		return errCheckpointsStopped
	}
	select {
	case err := <-done:
		return err
	case <-c.finished:
		// Stopped with the job still queued, or killed mid-restore.
		select {
		case err := <-done:
			return err
		default:
			return errCheckpointsStopped
		}
	}
}

// errNoCheckpoints is a restore on a thread with no checkout to snapshot.
var errNoCheckpoints = errors.New("this thread's folder is not a Git checkout, so there are no snapshots to restore")

// errCheckpointsStopped is a restore cut short by the thread closing.
var errCheckpointsStopped = errors.New("the thread closed before its files were restored")

// stop ends the snapshot goroutine and waits for it, killing any Git process it
// has running. Waiting is what makes drop safe: a capture still in flight would
// otherwise write back a ref that drop has already deleted.
func (c *checkpointer) stop() {
	if c == nil {
		return
	}
	c.once.Do(func() {
		c.cancel()
		select {
		case <-c.finished:
		case <-time.After(checkpointStopGrace):
			c.logf("checkpoint worker for %s did not stop in time", c.threadID)
		}
	})
}

// drop removes every snapshot this thread took. It must be called after stop,
// so that nothing is still writing refs.
func (c *checkpointer) drop() {
	if c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := dropCheckpoints(ctx, c.root, c.threadID); err != nil {
		c.logf("dropping checkpoints for %s: %v", c.threadID, err)
	}
}

func (c *checkpointer) run() {
	defer close(c.finished)

	// base is the snapshot the turn now in flight will be measured against, and
	// belongs to this goroutine alone. It is cleared as soon as it has been
	// spent, so it can never be used for a turn it was not taken for.
	var base checkpoint

	for {
		select {
		case <-c.ctx.Done():
			return
		case job := <-c.jobs:
			if job.kind == jobRestore {
				// A restore is not a snapshot of a turn, so the
				// standing baseline passes over it untouched.
				job.done <- c.restoreNow(job.turnID)
				continue
			}
			base = c.handle(job, base)
			if job.ack != nil {
				close(job.ack)
			}
		}
	}
}

// handle takes one snapshot, and answers with the baseline that is now standing.
func (c *checkpointer) handle(job checkpointJob, base checkpoint) checkpoint {
	ctx, cancel := context.WithTimeout(c.ctx, checkpointTimeout)
	defer cancel()

	snap, err := captureCheckpoint(ctx, c.root, c.threadID, job.turnID, edgeFor(job.kind))
	if err != nil {
		// Cancellation is a shutdown, not a fault worth telling a reader about.
		if c.ctx.Err() == nil {
			c.logf("checkpoint for %s: %v", c.threadID, err)
			if job.kind == jobTurn {
				c.report(job.turnID, TurnChanges{}, err)
			}
		}
		return checkpoint{}
	}

	if job.kind == jobBaseline {
		return snap
	}

	// No baseline: this turn cannot be measured, and guessing at one is how a
	// card comes to describe somebody else's work.
	if base.oid == "" {
		return checkpoint{}
	}

	changes, err := diffCheckpoints(ctx, c.root, base, snap)
	switch {
	case c.ctx.Err() != nil:
		// Shutting down; reporting now would race the log closing behind us.
	case err != nil:
		c.logf("turn diff for %s: %v", c.threadID, err)
		c.report(job.turnID, TurnChanges{}, err)
	case len(changes.Files) > 0 || len(changes.Skipped) > 0:
		c.report(job.turnID, changes, nil)
		// A turn that changed nothing gets no card: "0 files changed" is noise
		// on every turn that was only a question.
	}
	return checkpoint{}
}

// restoreNow is a restore job, bounded like a snapshot and killed only by stop.
func (c *checkpointer) restoreNow(turnID string) error {
	ctx, cancel := context.WithTimeout(c.ctx, checkpointTimeout)
	defer cancel()
	return restoreCheckpoint(ctx, c.root, c.threadID, turnID)
}

// edgeFor names which end of a turn a snapshot is.
func edgeFor(kind string) string {
	if kind == jobBaseline {
		return "base"
	}
	return "end"
}

// report puts the turn's file list in the log, where it survives a restart and
// replays to every presenter that attaches later.
func (c *checkpointer) report(turnID string, changes TurnChanges, err error) {
	payload := proto.TurnDiffPayload{
		TurnID:    turnID,
		Files:     changes.Files,
		Additions: changes.Additions,
		Deletions: changes.Deletions,
		Truncated: changes.Truncated,
		Skipped:   changes.Skipped,
	}
	if payload.Files == nil {
		payload.Files = []proto.ChangedFile{}
	}
	if err != nil {
		// The card says what went wrong rather than pretending the turn changed
		// nothing: an empty list and a failed snapshot look identical otherwise.
		payload.Error = err.Error()
	}
	c.emit(proto.Emit(proto.TurnDiff, payload))
}
