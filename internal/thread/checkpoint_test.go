package thread

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

func gitOut(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %s: %v", strings.Join(args, " "), err)
	}
	return strings.TrimSpace(string(out))
}

func fileByPath(t *testing.T, files []ChangedFile, path string) ChangedFile {
	t.Helper()
	for _, f := range files {
		if f.Path == path {
			return f
		}
	}
	t.Fatalf("no %q in %v", path, files)
	return ChangedFile{}
}

// A turn's diff has to cover everything the turn did, whether or not the
// harness ever staged or committed it.
func TestDiffCheckpointsCoversEveryKindOfChange(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	write(t, worktree, "keep.txt", "one\ntwo\n")
	write(t, worktree, "gone.txt", "bye\n")
	write(t, worktree, "old-name.txt", "same\n")
	gitRun(t, worktree, "add", ".")
	gitRun(t, worktree, "commit", "-m", "before the turn")

	before, err := captureCheckpoint(ctx, worktree, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}

	// What a turn might do: edit without staging, create a file git has never
	// seen, delete, rename, and commit something.
	write(t, worktree, "keep.txt", "one\ntwo\nthree\n")
	write(t, worktree, "brand-new.txt", "a\nb\n")
	gitRun(t, worktree, "rm", "-q", "gone.txt")
	gitRun(t, worktree, "mv", "old-name.txt", "new-name.txt")
	write(t, worktree, "committed.txt", "c\n")
	gitRun(t, worktree, "add", "committed.txt")
	gitRun(t, worktree, "commit", "-m", "during the turn")

	after, err := captureCheckpoint(ctx, worktree, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}

	changes, err := diffCheckpoints(ctx, worktree, before, after)
	if err != nil {
		t.Fatal(err)
	}

	if got := fileByPath(t, changes.Files, "keep.txt"); got.Status != "modified" || got.Additions != 1 {
		t.Errorf("unstaged edit: got %+v, want modified +1", got)
	}
	if got := fileByPath(t, changes.Files, "brand-new.txt"); got.Status != "added" || got.Additions != 2 {
		t.Errorf("untracked file: got %+v, want added +2", got)
	}
	if got := fileByPath(t, changes.Files, "gone.txt"); got.Status != "deleted" {
		t.Errorf("delete: got %+v, want deleted", got)
	}
	if got := fileByPath(t, changes.Files, "new-name.txt"); got.Status != "renamed" || got.OldPath != "old-name.txt" {
		t.Errorf("rename: got %+v, want renamed from old-name.txt", got)
	}
	if got := fileByPath(t, changes.Files, "committed.txt"); got.Status != "added" {
		t.Errorf("committed file: got %+v, want added", got)
	}
	if changes.Additions == 0 || changes.Deletions == 0 {
		t.Errorf("totals should count both sides: %+v", changes)
	}
}

// A snapshot is the server's bookkeeping. It must leave no trace in anything
// the person looks at: not their index, not their branch, not their status.
func TestCaptureCheckpointLeavesTheWorkingStateAlone(t *testing.T) {
	ctx := context.Background()
	_, worktree, branch := gitRepo(t)
	write(t, worktree, "staged.txt", "s\n")
	write(t, worktree, "unstaged.txt", "u\n")
	gitRun(t, worktree, "add", "staged.txt")

	statusBefore := gitOut(t, worktree, "status", "--porcelain")
	headBefore := gitOut(t, worktree, "rev-parse", "HEAD")

	if _, err := captureCheckpoint(ctx, worktree, "s1", "t1", "base"); err != nil {
		t.Fatal(err)
	}

	if got := gitOut(t, worktree, "status", "--porcelain"); got != statusBefore {
		t.Errorf("status changed:\nbefore %q\nafter  %q", statusBefore, got)
	}
	if got := gitOut(t, worktree, "rev-parse", "HEAD"); got != headBefore {
		t.Error("HEAD moved")
	}
	if got := gitOut(t, worktree, "rev-parse", "--abbrev-ref", "HEAD"); got != branch {
		t.Errorf("branch is %q, want %q", got, branch)
	}
	// The snapshot must not show up as a branch or in the log.
	if got := gitOut(t, worktree, "branch", "--list"); strings.Contains(got, "checkpoint") {
		t.Errorf("checkpoint is visible as a branch: %q", got)
	}
}

// A repository with no commits still holds work, and a first turn in one must
// not fail just because there is no HEAD to read the index from.
func TestCaptureCheckpointOnRepoWithNoCommits(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	gitRun(t, dir, "init", "-b", "main")
	write(t, dir, "first.txt", "hello\n")

	before, err := captureCheckpoint(ctx, dir, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	write(t, dir, "second.txt", "world\n")
	after, err := captureCheckpoint(ctx, dir, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}

	changes, err := diffCheckpoints(ctx, dir, before, after)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes.Files) != 1 || changes.Files[0].Path != "second.txt" {
		t.Fatalf("got %+v, want only second.txt", changes.Files)
	}
}

// Ignored files are not the turn's work, and a checkout carrying a node_modules
// would otherwise make every snapshot enormous.
func TestCaptureCheckpointSkipsIgnoredFiles(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	write(t, worktree, ".gitignore", "junk/\n")
	gitRun(t, worktree, "add", ".gitignore")
	gitRun(t, worktree, "commit", "-m", "ignore junk")

	before, err := captureCheckpoint(ctx, worktree, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	write(t, worktree, "junk/big.bin", "noise\n")
	write(t, worktree, "real.txt", "work\n")
	after, err := captureCheckpoint(ctx, worktree, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}

	changes, err := diffCheckpoints(ctx, worktree, before, after)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes.Files) != 1 || changes.Files[0].Path != "real.txt" {
		t.Fatalf("got %+v, want only real.txt", changes.Files)
	}
}

// A turn that changed nothing gets no card, and the empty list has to be an
// empty list rather than a nil the wire renders as null.
func TestDiffCheckpointsWithNoChanges(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	before, err := captureCheckpoint(ctx, worktree, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	after, err := captureCheckpoint(ctx, worktree, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}
	changes, err := diffCheckpoints(ctx, worktree, before, after)
	if err != nil {
		t.Fatal(err)
	}
	if changes.Files == nil {
		t.Fatal("Files is nil; the wire needs an empty list")
	}
	if len(changes.Files) != 0 {
		t.Fatalf("got %+v, want nothing", changes.Files)
	}
}

func TestDropCheckpointsRemovesOnlyThisThread(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	for _, snap := range [][3]string{
		{"keep-me", "t1", "base"},
		{"drop-me", "t1", "base"},
		{"drop-me", "t2", "end"},
	} {
		if _, err := captureCheckpoint(ctx, worktree, snap[0], snap[1], snap[2]); err != nil {
			t.Fatal(err)
		}
	}
	kept, dropped := checkpointIndexPath(ctx, worktree, "keep-me"), checkpointIndexPath(ctx, worktree, "drop-me")

	if err := dropCheckpoints(ctx, worktree, "drop-me"); err != nil {
		t.Fatal(err)
	}

	remaining := gitOut(t, worktree, "for-each-ref", "--format=%(refname)", checkpointRefPrefix+"/")
	if strings.Contains(remaining, "drop-me") {
		t.Errorf("drop-me survived: %q", remaining)
	}
	if !strings.Contains(remaining, "keep-me") {
		t.Errorf("keep-me was taken with it: %q", remaining)
	}
	// The scratch index is kept between snapshots, so a thread that is done
	// with them must not leave it behind.
	if _, err := os.Stat(dropped); err == nil {
		t.Errorf("drop-me's scratch index survived at %s", dropped)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Errorf("keep-me's scratch index was taken with it: %v", err)
	}
}

// The whole seam, end to end: a thread in a real checkout, a turn that writes
// files, and a card on the turn that says what it changed.
func TestTurnDiffLandsOnTheTurnItMeasured(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)

	st, err := store.Open(filepath.Join(t.TempDir(), "turndiff.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(mgr.Shutdown)
	actor, err := mgr.Create(ctx, "fake", "", worktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	res, err := actor.Prompt(ctx, "do some work", nil, proto.OriginHuman)
	turnID := res.TurnID
	if err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts

	// What the harness does to the checkout, done directly: the point of
	// snapshots is that they see changes no tool call reported.
	write(t, worktree, "written.txt", "one\ntwo\n")
	write(t, worktree, "README", "replaced\n")

	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: turnID, StopReason: proto.StopEndTurn,
	}))

	var diff *proto.TurnDiffPayload
	waitFor(t, func() bool {
		state, err := actor.State(ctx)
		if err != nil {
			return false
		}
		for _, turn := range state.Turns {
			if turn.ID == turnID && turn.Diff != nil {
				diff = turn.Diff
				return true
			}
		}
		return false
	})

	if diff.Error != "" {
		t.Fatalf("measuring the turn failed: %s", diff.Error)
	}
	if len(diff.Files) != 2 {
		t.Fatalf("got %+v, want written.txt and README", diff.Files)
	}
	if got := fileByPath(t, diff.Files, "written.txt"); got.Status != "added" || got.Additions != 2 {
		t.Errorf("new file: got %+v, want added +2", got)
	}
	if got := fileByPath(t, diff.Files, "README"); got.Status != "modified" {
		t.Errorf("edited file: got %+v, want modified", got)
	}
	if diff.Additions != 3 || diff.Deletions != 1 {
		t.Errorf("totals = +%d/-%d, want +3/-1", diff.Additions, diff.Deletions)
	}

	// The card is rendered from the state a presenter is sent, so the diff has
	// to survive the wire, not just the projection.
	state, err := actor.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wire), `"diff":{"turnId"`) {
		t.Errorf("no turn diff on the wire: %s", wire)
	}
	if !strings.Contains(string(wire), `"path":"written.txt"`) {
		t.Errorf("the file list did not survive the wire: %s", wire)
	}
}

// Each turn is measured against a baseline of its own, taken when it starts.
// Anything changed between turns — by a person, an editor, a build — belongs to
// nobody, and must not be billed to the turn that happens to come next.
func TestTurnDiffIgnoresChangesMadeBetweenTurns(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)

	st, err := store.Open(filepath.Join(t.TempDir(), "between.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	fa := &fakeAdapter{}
	mgr := newManager(st, func(string, ...any) {}, fa)
	t.Cleanup(mgr.Shutdown)
	actor, err := mgr.Create(ctx, "fake", "", worktree, "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return actor.Head() >= 1 })

	runTurn := func(prompt string, work func()) string {
		t.Helper()
		res, err := actor.Prompt(ctx, prompt, nil, proto.OriginHuman)
		turnID := res.TurnID
		if err != nil {
			t.Fatal(err)
		}
		<-fa.thread().prompts
		work()
		fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
			TurnID: turnID, StopReason: proto.StopEndTurn,
		}))
		waitFor(t, func() bool {
			state, _ := actor.State(ctx)
			for _, turn := range state.Turns {
				if turn.ID == turnID && turn.Done {
					return true
				}
			}
			return false
		})
		return turnID
	}

	first := runTurn("first", func() { write(t, worktree, "agent-one.txt", "a\n") })
	waitFor(t, func() bool { return turnDiffOf(t, actor, first) != nil })

	// A person edits the checkout while nothing is running.
	write(t, worktree, "typed-by-hand.txt", "mine\n")

	second := runTurn("second", func() { write(t, worktree, "agent-two.txt", "b\n") })
	waitFor(t, func() bool { return turnDiffOf(t, actor, second) != nil })

	diff := turnDiffOf(t, actor, second)
	for _, f := range diff.Files {
		if f.Path == "typed-by-hand.txt" {
			t.Errorf("the second turn was blamed for an edit made between turns: %+v", diff.Files)
		}
	}
	if len(diff.Files) != 1 || diff.Files[0].Path != "agent-two.txt" {
		t.Fatalf("got %+v, want only agent-two.txt", diff.Files)
	}
}

func turnDiffOf(t *testing.T, actor *Actor, turnID string) *proto.TurnDiffPayload {
	t.Helper()
	state, err := actor.State(context.Background())
	if err != nil {
		return nil
	}
	for _, turn := range state.Turns {
		if turn.ID == turnID {
			return turn.Diff
		}
	}
	return nil
}

// Snapshots are refs in the repository the worktree belongs to, so they outlive
// the worktree. Cleanup has to take them with it.
func TestPurgeCheckpointsClearsAThreadsRefs(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	if _, err := captureCheckpoint(ctx, worktree, "gone", "t1", "base"); err != nil {
		t.Fatal(err)
	}

	purgeCheckpoints(ctx, worktree, "gone", func(string, ...any) {})

	if got := gitOut(t, worktree, "for-each-ref", "--format=%(refname)", checkpointRefPrefix+"/"); got != "" {
		t.Errorf("refs survived the purge: %q", got)
	}
}

// A thread that is not in a repository still runs; it just has no cards.
func TestNoCheckpointsOutsideARepository(t *testing.T) {
	ctx := context.Background()
	actor, fa, _ := newTestActor(t) // cwd is a bare temp dir
	if actor.checkpoints != nil {
		t.Fatal("checkpointing started outside a repository")
	}

	res, err := actor.Prompt(ctx, "work", nil, proto.OriginHuman)
	turnID := res.TurnID
	if err != nil {
		t.Fatal(err)
	}
	<-fa.thread().prompts
	fa.thread().emit(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{
		TurnID: turnID, StopReason: proto.StopEndTurn,
	}))

	waitFor(t, func() bool {
		state, _ := actor.State(ctx)
		for _, turn := range state.Turns {
			if turn.ID == turnID && turn.Done {
				return true
			}
		}
		return false
	})
	state, _ := actor.State(ctx)
	for _, turn := range state.Turns {
		if turn.Diff != nil {
			t.Fatalf("got a card without a repository: %+v", turn.Diff)
		}
	}
}

// treeOf is the tree a checkpoint commit snapshots.
func treeOf(t *testing.T, dir, commit string) string {
	t.Helper()
	return gitOut(t, dir, "rev-parse", commit+"^{tree}")
}

// Seeding from the person's index is a shortcut, never a different answer:
// whatever state the worktree is in, the seeded snapshot is the one a scratch
// index built from HEAD alone would have produced.
func TestSeededCheckpointMatchesOneBuiltFromHead(t *testing.T) {
	ctx := context.Background()
	past := time.Now().Add(-time.Hour)

	cases := map[string]func(t *testing.T, worktree string){
		"every kind of change": func(t *testing.T, worktree string) {
			write(t, worktree, "edited.txt", "edited\n")
			write(t, worktree, "staged.txt", "staged\n")
			gitRun(t, worktree, "add", "staged.txt")
			write(t, worktree, "staged.txt", "staged, then edited again\n")
			if err := os.Remove(filepath.Join(worktree, "deleted.txt")); err != nil {
				t.Fatal(err)
			}
			gitRun(t, worktree, "rm", "-q", "removed.txt")
			write(t, worktree, "untracked.txt", "new\n")
			write(t, worktree, "added.txt", "new and staged\n")
			gitRun(t, worktree, "add", "added.txt")
			write(t, worktree, "intent.txt", "intent to add\n")
			gitRun(t, worktree, "add", "-N", "intent.txt")
			write(t, worktree, ".gitignore", "*.log\n")
			write(t, worktree, "forced.log", "ignored but staged\n")
			gitRun(t, worktree, "add", "-f", "forced.log")
		},
		// An edit that leaves size and mtime as the index recorded them, in
		// the same second the index was written: only git's racy-clean check
		// stands between it and a stale snapshot.
		"racily clean edit": func(t *testing.T, worktree string) {
			edited := filepath.Join(worktree, "edited.txt")
			gitRun(t, worktree, "config", "core.trustctime", "false")
			if err := os.Chtimes(edited, past, past); err != nil {
				t.Fatal(err)
			}
			gitRun(t, worktree, "add", "edited.txt")
			write(t, worktree, "edited.txt", "ORIGINAL\n")
			index := gitOut(t, worktree, "rev-parse", "--path-format=absolute", "--git-path", "index")
			for _, p := range []string{edited, index} {
				if err := os.Chtimes(p, past, past); err != nil {
					t.Fatal(err)
				}
			}
		},
		"assume-unchanged edit": func(t *testing.T, worktree string) {
			gitRun(t, worktree, "update-index", "--assume-unchanged", "edited.txt")
			write(t, worktree, "edited.txt", "edited behind git's back\n")
		},
		"skip-worktree file gone from disk": func(t *testing.T, worktree string) {
			gitRun(t, worktree, "update-index", "--skip-worktree", "deleted.txt")
			if err := os.Remove(filepath.Join(worktree, "deleted.txt")); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			_, worktree, _ := gitRepo(t)
			for _, f := range []string{"edited.txt", "staged.txt", "deleted.txt", "removed.txt", "kept.txt"} {
				write(t, worktree, f, "original\n")
			}
			gitRun(t, worktree, "add", ".")
			gitRun(t, worktree, "commit", "-m", "before the turn")
			change(t, worktree)

			fresh, err := writeCheckpoint(ctx, worktree, checkpointRef("s1", "t1", "fresh"), "", false)
			if err != nil {
				t.Fatal(err)
			}
			seeded, err := writeCheckpoint(ctx, worktree, checkpointRef("s1", "t1", "seeded"), "", true)
			if err != nil {
				t.Fatal(err)
			}
			if got, want := treeOf(t, worktree, seeded.oid), treeOf(t, worktree, fresh.oid); got != want {
				t.Errorf("seeded tree differs from fresh:\nseeded %s\nfresh  %s",
					gitOut(t, worktree, "ls-tree", "-r", seeded.oid), gitOut(t, worktree, "ls-tree", "-r", fresh.oid))
			}
		})
	}
}

// The point of seeding: on a capture, git reads only the files that changed.
// A clean filter that logs each file it is handed counts the reads.
func TestSeededCheckpointHashesOnlyWhatChanged(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	reads := filepath.Join(t.TempDir(), "reads")
	gitRun(t, worktree, "config", "filter.probe.clean", "printf '%s\\n' %f >> '"+reads+"'; cat")
	write(t, worktree, ".gitattributes", "*.txt filter=probe\n")
	past := time.Now().Add(-time.Hour)
	for _, f := range []string{"stable.txt", "changed.txt"} {
		write(t, worktree, f, "original\n")
		// Older than the index git is about to write, so its stat data is
		// trusted rather than racily clean.
		if err := os.Chtimes(filepath.Join(worktree, f), past, past); err != nil {
			t.Fatal(err)
		}
	}
	gitRun(t, worktree, "add", ".")
	gitRun(t, worktree, "commit", "-m", "before the turn")
	write(t, worktree, "changed.txt", "changed\n")

	readsOf := func(seed bool) []string {
		t.Helper()
		if err := os.WriteFile(reads, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := writeCheckpoint(ctx, worktree, checkpointRef("s1", "t1", "end"), "", seed); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(reads)
		if err != nil {
			t.Fatal(err)
		}
		// git may read a changed file more than once in one add; which files
		// it read is the measure, not how often.
		files := strings.Fields(string(got))
		slices.Sort(files)
		return slices.Compact(files)
	}

	if got := readsOf(true); !slices.Equal(got, []string{"changed.txt"}) {
		t.Errorf("seeded capture read %v, want only changed.txt", got)
	}
	// Without the seed every file is read; if this ever stops holding, the
	// probe has stopped measuring anything.
	if got := readsOf(false); !slices.Contains(got, "stable.txt") {
		t.Errorf("fresh capture read %v, want stable.txt among them", got)
	}
}

// A kept scratch index is a shortcut, never a different answer: whatever
// happens to the checkout between two snapshots, the next one from the index
// the last one left is the snapshot a fresh index would have produced.
func TestKeptIndexMatchesAFreshOneAcrossSnapshots(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	write(t, worktree, "tracked.txt", "original\n")
	gitRun(t, worktree, "add", ".")
	gitRun(t, worktree, "commit", "-m", "start")

	steps := []struct {
		name   string
		change func()
	}{
		{"untracked files appear", func() {
			write(t, worktree, "notes.txt", "notes\n")
			write(t, worktree, "dist/bundle.js", "built\n")
		}},
		// The index still holds dist/ from the last snapshot; a fresh one
		// would never pick it up now that it is ignored.
		{"a captured directory becomes ignored", func() {
			write(t, worktree, ".gitignore", "dist/\n")
		}},
		{"an untracked file is edited and another deleted", func() {
			write(t, worktree, "notes.txt", "more notes\n")
			if err := os.Remove(filepath.Join(worktree, "tracked.txt")); err != nil {
				t.Fatal(err)
			}
		}},
		// HEAD gains an ignored file the index has never seen: add -A would
		// leave it out unless the index is put back in step with HEAD.
		{"an ignored file is force-committed", func() {
			write(t, worktree, "dist/keep.js", "kept\n")
			gitRun(t, worktree, "add", "-f", "dist/keep.js")
			gitRun(t, worktree, "commit", "-m", "force a build file in")
		}},
		{"a captured untracked file is committed", func() {
			gitRun(t, worktree, "add", "notes.txt")
			gitRun(t, worktree, "commit", "-m", "keep the notes")
		}},
	}
	for i, step := range steps {
		step.change()
		kept, err := captureCheckpoint(ctx, worktree, "s1", fmt.Sprintf("t%d", i), "end")
		if err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		fresh, err := writeCheckpoint(ctx, worktree, checkpointRef("s1", fmt.Sprintf("t%d", i), "fresh"), "", false)
		if err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if got, want := treeOf(t, worktree, kept.oid), treeOf(t, worktree, fresh.oid); got != want {
			t.Errorf("%s: kept-index tree differs from fresh:\nkept  %s\nfresh %s", step.name,
				gitOut(t, worktree, "ls-tree", "-r", kept.oid), gitOut(t, worktree, "ls-tree", "-r", fresh.oid))
		}
	}
}

// The point of keeping the index: an untracked file an earlier snapshot read
// is not read again until it changes. The person's index has no stat data for
// it, so without the kept one every snapshot reads every untracked file.
func TestKeptIndexRereadsOnlyChangedUntrackedFiles(t *testing.T) {
	ctx := context.Background()
	_, worktree, _ := gitRepo(t)
	reads := filepath.Join(t.TempDir(), "reads")
	gitRun(t, worktree, "config", "filter.probe.clean", "printf '%s\\n' %f >> '"+reads+"'; cat")
	write(t, worktree, ".gitattributes", "*.txt filter=probe\n")
	gitRun(t, worktree, "add", ".")
	gitRun(t, worktree, "commit", "-m", "start")
	past := time.Now().Add(-time.Hour)
	for _, f := range []string{"stable.txt", "changed.txt"} {
		write(t, worktree, f, "original\n")
		if err := os.Chtimes(filepath.Join(worktree, f), past, past); err != nil {
			t.Fatal(err)
		}
	}

	readsOf := func(turn string) []string {
		t.Helper()
		if err := os.WriteFile(reads, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := captureCheckpoint(ctx, worktree, "s1", turn, "end"); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(reads)
		if err != nil {
			t.Fatal(err)
		}
		files := strings.Fields(string(got))
		slices.Sort(files)
		return slices.Compact(files)
	}

	if got := readsOf("t1"); !slices.Contains(got, "stable.txt") {
		t.Fatalf("first capture read %v, want stable.txt among them", got)
	}
	write(t, worktree, "changed.txt", "changed\n")
	if got := readsOf("t2"); !slices.Equal(got, []string{"changed.txt"}) {
		t.Errorf("second capture read %v, want only changed.txt", got)
	}
}

// writeSized makes a file of size bytes without writing them: a sparse file
// stats at its full size, which is all the cap looks at.
func writeSized(t *testing.T, dir, name string, size int64) {
	t.Helper()
	write(t, dir, name, "")
	if err := os.Truncate(filepath.Join(dir, name), size); err != nil {
		t.Fatal(err)
	}
}

// An untracked file over the cap is never read into a snapshot, and the card
// names it only when the turn created or changed it.
func TestOversizedUntrackedFilesAreSkippedAndReported(t *testing.T) {
	ctx := context.Background()
	_, wt, _ := gitRepo(t)
	big := int64(maxSnapshotFileSize + 1)
	writeSized(t, wt, "tracked.bin", big)
	write(t, wt, "grows.log", "small\n")
	gitRun(t, wt, "add", "tracked.bin")
	gitRun(t, wt, "commit", "-m", "a big file the person chose to track")
	writeSized(t, wt, "recordings/old.webm", big)

	base, err := captureCheckpoint(ctx, wt, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	// The turn: a new recording, a log that grows past the cap, and a big
	// tracked file edited. The old recording is left alone.
	writeSized(t, wt, "recordings/new.webm", big+5)
	writeSized(t, wt, "grows.log", big+7)
	writeSized(t, wt, "tracked.bin", big+9)
	end, err := captureCheckpoint(ctx, wt, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}

	tree := gitOut(t, wt, "ls-tree", "-r", "--name-only", end.oid)
	for _, left := range []string{"recordings/old.webm", "recordings/new.webm", "grows.log"} {
		if strings.Contains(tree, left) {
			t.Errorf("%s is in the snapshot:\n%s", left, tree)
		}
	}
	if !strings.Contains(tree, "tracked.bin") {
		t.Errorf("the tracked big file was left out:\n%s", tree)
	}

	changes, err := diffCheckpoints(ctx, wt, base, end)
	if err != nil {
		t.Fatal(err)
	}
	want := []SkippedFile{{Path: "grows.log", Size: big + 7}, {Path: "recordings/new.webm", Size: big + 5}}
	if !slices.Equal(changes.Skipped, want) {
		t.Errorf("skipped = %v, want %v", changes.Skipped, want)
	}
	// The log is gone from the later snapshot, but not from the checkout.
	paths := make([]string, 0, len(changes.Files))
	for _, f := range changes.Files {
		paths = append(paths, f.Path+":"+f.Status)
	}
	if !slices.Equal(paths, []string{"tracked.bin:modified"}) {
		t.Errorf("files = %v, want only tracked.bin modified", paths)
	}
}

// A kept index git will no longer read costs one slow snapshot, not the
// turn's card.
func TestUnreadableKeptIndexStartsAgain(t *testing.T) {
	ctx := context.Background()
	_, wt, _ := gitRepo(t)
	write(t, wt, "notes.txt", "notes\n")
	first, err := captureCheckpoint(ctx, wt, "s1", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	index := checkpointIndexPath(ctx, wt, "s1")
	if err := os.WriteFile(index, []byte("not an index"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(index+".lock", nil, 0o644); err != nil {
		t.Fatal(err)
	}

	again, err := captureCheckpoint(ctx, wt, "s1", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}
	if treeOf(t, wt, again.oid) != treeOf(t, wt, first.oid) {
		t.Errorf("snapshot after starting again differs from the first")
	}
}

// A file a snapshot left out for its size was there all the same: the turn's
// diff does not call it deleted, and rewinding the turn does not delete it.
func TestFilesTooBigForASnapshotAreNeitherShownDeletedNorRewoundAway(t *testing.T) {
	ctx := context.Background()
	_, wt, _ := gitRepo(t)
	big := int64(maxSnapshotFileSize + 1)
	write(t, wt, "grows.log", "small\n")
	writeSized(t, wt, "shrinks.webm", big)
	if _, err := captureCheckpoint(ctx, wt, "th", "t1", "base"); err != nil {
		t.Fatal(err)
	}
	writeSized(t, wt, "grows.log", big)
	write(t, wt, "shrinks.webm", "trimmed\n")
	if _, err := captureCheckpoint(ctx, wt, "th", "t1", "end"); err != nil {
		t.Fatal(err)
	}

	changes, err := changesForScope(ctx, turnScope(ctx, diffScope{root: wt}, "th", "t1"))
	if err != nil {
		t.Fatal(err)
	}
	if changes.Warning != "" {
		t.Fatalf("unexpected warning: %s", changes.Warning)
	}
	for _, f := range changes.Files {
		if f.Path == "grows.log" {
			t.Errorf("grows.log listed as %s", f.Status)
		}
	}

	if err := restoreCheckpoint(ctx, wt, "th", "t1"); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"grows.log": "small\n", "shrinks.webm": "trimmed\n"} {
		if got, err := os.ReadFile(filepath.Join(wt, name)); err != nil || string(got) != want {
			t.Errorf("%s = %q, %v; want %q", name, got, err, want)
		}
	}
}

// Staging a file is choosing to keep it in Git, so the cap does not apply.
func TestStagedBigFilesAreTaken(t *testing.T) {
	ctx := context.Background()
	_, wt, _ := gitRepo(t)
	writeSized(t, wt, "model.bin", maxSnapshotFileSize+1)
	gitRun(t, wt, "add", "model.bin")

	cp, err := captureCheckpoint(ctx, wt, "th", "t1", "base")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(gitOut(t, wt, "ls-tree", "-r", "--name-only", cp.oid), "model.bin") || len(cp.skipped) != 0 {
		t.Errorf("staged model.bin was skipped: %v", cp.skipped)
	}
}

// A sparse checkout's index marks the files it left off disk, and add -A never
// looks at those again. A kept index would hold on to the blob HEAD had when
// it was built.
func TestKeptIndexInASparseCheckoutFollowsHead(t *testing.T) {
	ctx := context.Background()
	_, wt, _ := gitRepo(t)
	write(t, wt, "in/a.txt", "a\n")
	write(t, wt, "out/b.txt", "b\n")
	gitRun(t, wt, "add", ".")
	gitRun(t, wt, "commit", "-m", "start")
	gitRun(t, wt, "sparse-checkout", "set", "in")
	if _, err := captureCheckpoint(ctx, wt, "th", "t0", "end"); err != nil {
		t.Fatal(err)
	}

	// HEAD moves on a file the checkout does not have on disk.
	newer := filepath.Join(t.TempDir(), "b.txt")
	if err := os.WriteFile(newer, []byte("b, changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	blob := strings.TrimSpace(gitOut(t, wt, "hash-object", "-w", newer))
	gitRun(t, wt, "update-index", "--cacheinfo", "100644,"+blob+",out/b.txt")
	gitRun(t, wt, "commit", "-m", "change out/b.txt")

	kept, err := captureCheckpoint(ctx, wt, "th", "t1", "end")
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := writeCheckpoint(ctx, wt, checkpointRef("th", "t1", "fresh"), "", false)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := treeOf(t, wt, kept.oid), treeOf(t, wt, fresh.oid); got != want {
		t.Errorf("kept-index tree differs from fresh:\nkept  %s\nfresh %s",
			gitOut(t, wt, "ls-tree", "-r", kept.oid), gitOut(t, wt, "ls-tree", "-r", fresh.oid))
	}
}
