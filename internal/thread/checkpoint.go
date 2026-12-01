package thread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
)

// What one turn changed is a different question from what the thread changed,
// and Git cannot answer it after the fact: by the time a turn ends, the only
// record of where it started is gone. So each turn is bracketed by a snapshot.
//
// A snapshot is a real commit written to a hidden ref, built through a
// throwaway index so the person's own staged work is never touched. Two of them
// bound a turn, and the diff between them is what that turn did — formatters,
// codemods and stray `sed` included, because it asks the worktree rather than
// the event log.

// checkpointRefPrefix keeps snapshots out of `git branch`, `git log` and every
// other place a person looks, while still being ordinary refs that `git diff`
// and `git restore` understand.
const checkpointRefPrefix = "refs/omniplex/checkpoints"

// A turn diff is bounded like any other: a diff nobody can read is not worth
// the memory to hold it.
const maxTurnDiffFiles = 500

// TurnChanges is what one turn did, as the file list a card can render.
type TurnChanges struct {
	Files     []ChangedFile `json:"files"`
	Additions int           `json:"additions"`
	Deletions int           `json:"deletions"`
	Truncated bool          `json:"truncated,omitempty"`
	// Skipped are the oversized untracked files the turn created or changed.
	Skipped []SkippedFile `json:"skipped,omitempty"`
}

// SkippedFile is an untracked file a snapshot left out for its size.
type SkippedFile = proto.SkippedFile

// checkpointRef names the snapshot bounding one end of a turn. The turn id is
// already unique, so no counter has to be kept in step with the log.
func checkpointRef(threadID, turnID, edge string) string {
	return fmt.Sprintf("%s/%s/%s/%s", checkpointRefPrefix, threadID, turnID, edge)
}

// scratchIndexConfig keeps a scratch index that started as a copy of the
// person's from reaching back into it. A split index would write and expire
// the sharedindex files the real one still points at, and an fsmonitor token
// vouches for the index it was written into, not for a copy of it.
var scratchIndexConfig = []string{
	"-c", "core.splitIndex=false",
	"-c", "splitIndex.sharedIndexExpire=never",
	"-c", "core.fsmonitor=false",
}

// maxSnapshotFileSize is the largest untracked file a snapshot takes in. A
// file Git does not track has no stat data in the person's index, so the first
// snapshot that sees it hashes it whole, and every snapshot after that commits
// another copy of it to the object store. Screen recordings and datasets
// sitting untracked in a checkout cost seconds a turn and gigabytes of .git,
// to put a file nobody can read as a diff on a card. Tracked files are taken
// whatever their size: the person already chose to keep those in Git.
const maxSnapshotFileSize = 10 << 20

// checkpoint is one snapshot: the commit it wrote, and the untracked files it
// left out for their size.
type checkpoint struct {
	oid string
	// skipped is every untracked file over maxSnapshotFileSize, with what its
	// stat data said, so two snapshots can tell whether the turn between them
	// touched one without either of them having read it.
	skipped map[string]oversized
}

// oversized is the stat data of a file a snapshot left out.
type oversized struct {
	size    int64
	modTime time.Time
}

// captureCheckpoint writes the worktree — tracked, staged, unstaged and
// untracked alike, bar untracked files over maxSnapshotFileSize — to a commit
// at the thread's ref for one edge of a turn.
//
// It goes through the thread's own scratch index, which is kept between
// snapshots. The person's index only has stat data for the files they track;
// the scratch index also has it for every untracked file an earlier snapshot
// took, so Git rehashes only what changed since then instead of every untracked
// file in the checkout, every time.
func captureCheckpoint(ctx context.Context, root, threadID, turnID, edge string) (checkpoint, error) {
	ref := checkpointRef(threadID, turnID, edge)
	// A sparse checkout keeps no index: add -A leaves alone every path
	// outside the sparse patterns, so a kept one would go on holding the blob
	// HEAD had for such a path when the index was built, whatever HEAD has
	// since.
	index := ""
	if sparse, _ := runGit(ctx, root, "config", "--bool", "core.sparseCheckout"); strings.TrimSpace(string(sparse)) != "true" {
		index = checkpointIndexPath(ctx, root, threadID)
	}
	cp, err := writeCheckpoint(ctx, root, ref, index, true)
	if err != nil && index != "" && ctx.Err() == nil {
		// A kept index that git will not read — a stale lock from a server
		// killed mid-write, an entry whose blob a gc has since pruned — is
		// not worth failing a turn over. Starting it again costs one slow
		// snapshot.
		_ = os.Remove(index)
		cp, err = writeCheckpoint(ctx, root, ref, index, true)
	}
	return cp, err
}

// checkpointIndexPath is where a thread keeps its scratch index between
// snapshots: inside the git directory of the checkout it snapshots, so it goes
// with a removed worktree, and named for the thread, so no two threads share
// one. It answers "" when there is nowhere safe to keep one, and every
// snapshot then starts afresh.
func checkpointIndexPath(ctx context.Context, root, threadID string) string {
	if threadID == "" || threadID != filepath.Base(threadID) || threadID == "." || threadID == ".." {
		return ""
	}
	out, err := runGit(ctx, root, "rev-parse", "--path-format=absolute", "--git-path", "omniplex/checkpoint-index/"+threadID)
	if err != nil {
		return ""
	}
	path := strings.TrimSpace(string(out))
	if os.MkdirAll(filepath.Dir(path), 0o755) != nil {
		return ""
	}
	return path
}

// writeCheckpoint is captureCheckpoint with the scratch index named and its
// seeding made optional, so a seeded snapshot can be held up against one built
// from nothing. An empty indexPath is a throwaway index; a named one is kept
// and, when it already exists, reused as it stands.
//
// It runs through GIT_INDEX_FILE so that `git add -A` stages into a scratch
// index instead of the person's own. Staging into the real index would make a
// snapshot visible as staged work, which is a side effect no one asked for.
func writeCheckpoint(ctx context.Context, root, ref, indexPath string, seed bool) (checkpoint, error) {
	if indexPath == "" {
		index, err := os.CreateTemp("", "omniplex-checkpoint-index-*")
		if err != nil {
			return checkpoint{}, err
		}
		// git wants to create the index itself; an existing empty file is not
		// a valid index, so only the name is borrowed.
		indexPath = index.Name()
		_ = index.Close()
		_ = os.Remove(indexPath)
		defer os.Remove(indexPath)
	}
	// Only this thread's snapshot goroutine writes its index, so a lock left
	// behind is from a process that died holding it.
	_ = os.Remove(indexPath + ".lock")

	env := append(gitEnv(),
		"GIT_INDEX_FILE="+indexPath,
		// A snapshot is the server's own bookkeeping. Borrowing the person's
		// identity for it would put their name on commits they never made,
		// and a repository with no configured user would fail outright.
		"GIT_AUTHOR_NAME=omniplex",
		"GIT_AUTHOR_EMAIL=omniplex@localhost",
		"GIT_COMMITTER_NAME=omniplex",
		"GIT_COMMITTER_EMAIL=omniplex@localhost",
	)
	scratch := func(args ...string) ([]byte, error) {
		return runGitEnv(ctx, root, env, slices.Concat(scratchIndexConfig, args)...)
	}
	scratchIn := func(stdin []byte, args ...string) error {
		cmd := gitCmd(ctx, root, slices.Concat(scratchIndexConfig, args)...)
		cmd.Env = env
		cmd.Stdin = bytes.NewReader(stdin)
		if msg, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(msg)))
		}
		return nil
	}

	// A repository with no commits yet has nothing to seed the index from, and
	// that is not an error: everything in it is simply new.
	_, headErr := runGit(ctx, root, "rev-parse", "--verify", "HEAD")
	hasHead := headErr == nil
	if _, err := os.Stat(indexPath); err != nil && hasHead {
		if !seed || !seedScratchIndex(ctx, root, indexPath, scratch) {
			// Whatever a failed seed left behind is not a starting point.
			_ = os.Remove(indexPath)
			if _, err := scratch("read-tree", "HEAD"); err != nil {
				return checkpoint{}, err
			}
		}
	}

	untracked, err := alignWithHead(ctx, root, hasHead, scratch, scratchIn)
	if err != nil {
		return checkpoint{}, err
	}
	others, err := scratch("ls-files", "-z", "--others", "--exclude-standard")
	if err != nil {
		return checkpoint{}, err
	}
	untracked = append(untracked, splitNUL(string(others))...)

	skipped, err := oversizedUntracked(ctx, root, untracked)
	if err != nil {
		return checkpoint{}, err
	}
	// The oversized are kept out of the index rather than added and then
	// dropped, which would hash them all the same. One an earlier snapshot
	// took while it was small leaves the index here.
	pathspec := []byte(".\x00")
	names := slices.Sorted(maps.Keys(skipped))
	for _, rel := range names {
		pathspec = append(append(append(pathspec, ":(exclude,literal)"...), rel...), 0)
	}
	if err := forceRemove(scratchIn, names); err != nil {
		return checkpoint{}, err
	}
	if err := scratchIn(pathspec, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"); err != nil {
		return checkpoint{}, err
	}
	tree, err := scratch("write-tree")
	if err != nil {
		return checkpoint{}, err
	}
	message := "omniplex checkpoint " + ref
	if len(names) > 0 {
		message += "\n"
		for _, rel := range names {
			message += "\n" + skippedLine + strconv.Quote(rel)
		}
	}
	commit, err := runGitEnv(ctx, root, env, "commit-tree", strings.TrimSpace(string(tree)), "-m", message)
	if err != nil {
		return checkpoint{}, err
	}
	oid := strings.TrimSpace(string(commit))
	if _, err := runGitEnv(ctx, root, env, "update-ref", ref, oid); err != nil {
		return checkpoint{}, err
	}
	return checkpoint{oid: oid, skipped: skipped}, nil
}

// alignWithHead makes a kept scratch index stand where one freshly read from
// HEAD would, without losing the stat data that is the reason for keeping it,
// and answers with the entries it holds that HEAD does not: the untracked
// files earlier snapshots took.
//
// After `git add -A` the two can only disagree about ignored files, which add
// leaves as it finds them: kept if they are in the index, left out if not. So
// every entry HEAD has and the index lacks goes back in, as HEAD has it — a
// commit since the last snapshot can bring one — and every entry only the
// index has goes if the ignore rules now cover it, as when a turn creates a
// build directory and then adds it to .gitignore. Everything else, add -A
// settles as it would for any index.
func alignWithHead(ctx context.Context, root string, hasHead bool,
	scratch func(...string) ([]byte, error), scratchIn func([]byte, ...string) error) ([]string, error) {
	var extra []string
	if !hasHead {
		cached, err := scratch("ls-files", "-z", "--cached")
		if err != nil {
			return nil, err
		}
		extra = splitNUL(string(cached))
	} else {
		raw, err := scratch("diff-index", "--cached", "--raw", "-z", "--no-renames", "HEAD")
		if err != nil {
			return nil, err
		}
		// Each record is ":srcmode dstmode srcoid dstoid status", then the
		// path. The source side is HEAD's.
		var restore []byte
		fields := splitNUL(string(raw))
		for i := 0; i+1 < len(fields); i += 2 {
			meta := strings.Fields(strings.TrimPrefix(fields[i], ":"))
			if len(meta) != 5 {
				return nil, fmt.Errorf("unexpected diff-index record %q", fields[i])
			}
			switch meta[4] {
			case "D":
				restore = fmt.Appendf(restore, "%s %s\t%s\x00", meta[0], meta[2], fields[i+1])
			case "A":
				extra = append(extra, fields[i+1])
			}
		}
		if len(restore) > 0 {
			if err := scratchIn(restore, "update-index", "-z", "--index-info"); err != nil {
				return nil, err
			}
		}
	}

	ignored, err := ignoredPaths(ctx, root, extra)
	if err != nil {
		return nil, err
	}
	if len(ignored) == 0 {
		return extra, nil
	}
	if err := forceRemove(scratchIn, ignored); err != nil {
		return nil, err
	}
	gone := make(map[string]bool, len(ignored))
	for _, rel := range ignored {
		gone[rel] = true
	}
	return slices.DeleteFunc(extra, func(rel string) bool { return gone[rel] }), nil
}

// forceRemove takes paths out of the scratch index, whether or not they are
// still on disk.
func forceRemove(scratchIn func([]byte, ...string) error, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	return scratchIn([]byte(strings.Join(paths, "\x00")+"\x00"), "update-index", "-z", "--force-remove", "--stdin")
}

// oversizedUntracked is every regular file among untracked that is over
// maxSnapshotFileSize, with its stat data. A file the person has staged is
// not untracked to them, whatever the scratch index says, and is taken
// whatever its size, as a tracked one is.
func oversizedUntracked(ctx context.Context, root string, untracked []string) (map[string]oversized, error) {
	out := map[string]oversized{}
	for _, rel := range untracked {
		info, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil || !info.Mode().IsRegular() || info.Size() <= maxSnapshotFileSize {
			continue
		}
		out[rel] = oversized{size: info.Size(), modTime: info.ModTime()}
	}
	if len(out) == 0 {
		return out, nil
	}
	args := []string{"ls-files", "-z", "--cached", "--"}
	for rel := range out {
		args = append(args, ":(literal)"+rel)
	}
	staged, err := runGit(ctx, root, args...)
	if err != nil {
		return nil, err
	}
	for _, rel := range splitNUL(string(staged)) {
		delete(out, rel)
	}
	return out, nil
}

// skippedLine starts each line of a snapshot's commit message that names a
// file it left out for its size, quoted as Go would quote it.
const skippedLine = "skipped for size: "

// skippedIn is the set of files the snapshot at rev left out for their size,
// read back from its commit message. Without it, a file the snapshot left out
// is indistinguishable from one that was not there.
func skippedIn(ctx context.Context, root, rev string) (map[string]bool, error) {
	raw, err := runGit(ctx, root, "cat-file", "commit", rev)
	if err != nil {
		return nil, err
	}
	_, message, _ := strings.Cut(string(raw), "\n\n")
	out := map[string]bool{}
	for line := range strings.Lines(message) {
		quoted, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), skippedLine)
		if !ok {
			continue
		}
		if rel, err := strconv.Unquote(quoted); err == nil {
			out[rel] = true
		}
	}
	return out, nil
}

// ignoredPaths is the subset of paths the checkout's ignore rules cover,
// whether or not an index holds them.
func ignoredPaths(ctx context.Context, root string, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	cmd := gitCmd(ctx, root, "check-ignore", "--no-index", "-z", "--stdin")
	cmd.Env = gitEnv()
	cmd.Stdin = strings.NewReader(strings.Join(paths, "\x00") + "\x00")
	out, err := cmd.Output()
	var ee *exec.ExitError
	switch {
	case errors.As(err, &ee) && ee.ExitCode() == 1:
		return nil, nil
	case errors.As(err, &ee):
		return nil, fmt.Errorf("git check-ignore: %w: %s", err, strings.TrimSpace(string(ee.Stderr)))
	case err != nil:
		return nil, err
	}
	return splitNUL(string(out)), nil
}

// seedScratchIndex starts the scratch index as a copy of the worktree's own.
// An index read from a tree carries no stat data, so `git add -A` would have
// to hash every file in the checkout to learn that almost none of them
// changed; the person's index already knows, and with it git only rehashes
// what has been touched since. It answers false when the copy cannot be
// trusted to give the same snapshot, and the caller builds from HEAD instead.
func seedScratchIndex(ctx context.Context, root, indexPath string, scratch func(...string) ([]byte, error)) bool {
	out, err := runGit(ctx, root, "rev-parse", "--path-format=absolute", "--git-path", "index")
	if err != nil {
		return false
	}
	own := strings.TrimSpace(string(out))
	info, err := os.Stat(own)
	if err != nil {
		return false
	}
	if err := copyFile(own, indexPath); err != nil {
		return false
	}
	// Git trusts an entry's stat data only when the file is older than the
	// index it sits in; anything as new is "racily clean" and gets hashed. A
	// copy is newer than the original, which would vouch for files edited in
	// the same second the person's index was written. Wearing the original's
	// timestamp, rounded down, keeps every entry it doubted doubtful.
	stamp := info.ModTime().Truncate(time.Second)
	if os.Chtimes(indexPath, stamp, stamp) != nil {
		return false
	}
	// The person's staged work is theirs, not the turn's: every snapshot
	// starts from HEAD exactly as an unseeded one would. A single-tree reset
	// keeps the stat data of each entry that already matches HEAD.
	if _, err := scratch("read-tree", "--reset", "HEAD"); err != nil {
		return false
	}
	// The reset rewrote the file at the current time.
	if os.Chtimes(indexPath, stamp, stamp) != nil {
		return false
	}
	return !hasFlaggedEntries(ctx, scratch)
}

// hasFlaggedEntries reports whether any entry is marked assume-unchanged or
// skip-worktree. Git takes either flag as a promise not to look at the file,
// so `add -A` would miss an edit to one and keep one a sparse checkout left
// off disk, where a snapshot from HEAD records both. Those checkouts give up
// the speed rather than the snapshot.
func hasFlaggedEntries(ctx context.Context, scratch func(...string) ([]byte, error)) bool {
	out, err := scratch("ls-files", "-v", "-z")
	if err != nil {
		return true
	}
	// Each record is a one-letter tag, a space and a path. A plain cached
	// entry is "H"; skip-worktree is "S", and assume-unchanged lowers either.
	for record := range bytes.SplitSeq(out, []byte{0}) {
		if len(record) > 0 && record[0] != 'H' {
			return true
		}
	}
	return false
}

func copyFile(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.Create(to)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}

// diffCheckpoints is the file list between two snapshots. Both sides are real
// commits, so a rename is a rename and an untracked file that the turn created
// is simply an addition — none of the special cases the working tree needs.
//
// The untracked files the later snapshot left out for their size are not in
// it, which reads as a deletion; they are reported as skipped instead, when
// their stat data says the turn touched them.
func diffCheckpoints(ctx context.Context, root string, from, to checkpoint) (TurnChanges, error) {
	out := TurnChanges{Files: []ChangedFile{}}

	nameStatus, err := runGit(ctx, root, "diff", "-M", "--name-status", "-z", from.oid, to.oid)
	if err != nil {
		return TurnChanges{}, err
	}
	numstat, err := runGit(ctx, root, "diff", "-M", "--numstat", "-z", from.oid, to.oid)
	if err != nil {
		return TurnChanges{}, err
	}

	files := slices.DeleteFunc(parseNameStatus(string(nameStatus)), func(f ChangedFile) bool {
		_, left := to.skipped[f.Path]
		return left && f.Status == "deleted"
	})
	for rel, now := range to.skipped {
		if then, ok := from.skipped[rel]; ok && then.size == now.size && then.modTime.Equal(now.modTime) {
			continue
		}
		out.Skipped = append(out.Skipped, SkippedFile{Path: rel, Size: now.size})
	}
	slices.SortFunc(out.Skipped, func(a, b SkippedFile) int { return strings.Compare(a.Path, b.Path) })
	if len(out.Skipped) > maxTurnDiffFiles {
		out.Skipped = out.Skipped[:maxTurnDiffFiles]
	}
	counts := parseNumstat(string(numstat))
	for i := range files {
		if c, ok := counts[files[i].Path]; ok {
			files[i].Additions, files[i].Deletions, files[i].Binary = c.additions, c.deletions, c.binary
		}
	}

	// Totals are summed over everything before the list is cut, so a truncated
	// card still reports honest numbers.
	for _, f := range files {
		out.Additions += f.Additions
		out.Deletions += f.Deletions
	}
	if len(files) > maxTurnDiffFiles {
		files = files[:maxTurnDiffFiles]
		out.Truncated = true
	}
	if files != nil {
		out.Files = files
	}
	return out, nil
}

// dropCheckpoints deletes every snapshot belonging to a thread, and the
// scratch index it kept between them. Refs are cheap but they are not free,
// and a thread that has been closed will never be diffed again.
func dropCheckpoints(ctx context.Context, root, threadID string) error {
	if index := checkpointIndexPath(ctx, root, threadID); index != "" {
		_ = os.Remove(index)
	}
	prefix := fmt.Sprintf("%s/%s/", checkpointRefPrefix, threadID)
	listed, err := runGit(ctx, root, "for-each-ref", "--format=%(refname)", prefix)
	if err != nil {
		return err
	}
	var failed error
	for _, ref := range strings.Fields(string(listed)) {
		if _, err := runGit(ctx, root, "update-ref", "-d", ref); err != nil && failed == nil {
			failed = err
		}
	}
	return failed
}

// purgeCheckpoints removes a thread's snapshots when there is no checkpointer
// to do it — a workspace being cleaned up, or a thread closed while nothing
// was running. It has to happen while the checkout still exists: the refs live
// in the repository the worktree belongs to, and they outlive the worktree.
func purgeCheckpoints(ctx context.Context, cwd, threadID string, logf func(string, ...any)) {
	root := repoRoot(ctx, cwd)
	if root == "" {
		return
	}
	if err := dropCheckpoints(ctx, root, threadID); err != nil {
		logf("dropping checkpoints for %s: %v", threadID, err)
	}
}

// repoRoot is the top of the checkout a thread works in, or "" when it is not
// a repository at all — which is not a failure, only a thread that will have
// no turn cards.
func repoRoot(ctx context.Context, cwd string) string {
	if cwd == "" {
		return ""
	}
	top, err := runGit(ctx, cwd, "rev-parse", "--show-toplevel")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(top))
}

func runGitEnv(ctx context.Context, dir string, env []string, args ...string) ([]byte, error) {
	cmd := gitCmd(ctx, dir, args...)
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return nil, fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(ee.Stderr)))
		}
		return nil, err
	}
	return out, nil
}

// errNoBaseCheckpoint is a restore asked of a turn whose starting snapshot was
// never taken: one from before snapshots, one whose baseline did not settle in
// time, or one a composer action started without one.
var errNoBaseCheckpoint = errors.New("there is no snapshot of the files from when this turn started, so they cannot be restored")

// checkpointExists reports whether ref names a snapshot commit.
func checkpointExists(ctx context.Context, root, ref string) bool {
	_, err := runGit(ctx, root, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	return err == nil
}

// restoreCheckpoint puts the checkout back the way it was when turnID
// started: every file in that turn's base snapshot gets its content and mode
// back, and every file the snapshot did not have is deleted, unless the
// snapshot's own ignore rules cover it: ignored files were never captured, so
// they are left alone, and so is a file the snapshot left out for its size,
// which a restore cannot bring back either. The checkout as it stood is
// saved first under the turn's pre-rewind ref, which is what makes a restore
// done by mistake recoverable with git.
//
// Only the files that differ are written, so an untouched file keeps its
// mtime and a build does not see the whole tree as new. Like writeCheckpoint
// it goes through a scratch index, and the person's own index, staged work
// and HEAD are left exactly as they were: afterwards their staged changes
// still say what they said, measured against files that may have moved.
func restoreCheckpoint(ctx context.Context, root, threadID, turnID string) error {
	base := checkpointRef(threadID, turnID, "base")
	if !checkpointExists(ctx, root, base) {
		return errNoBaseCheckpoint
	}
	pre, err := captureCheckpoint(ctx, root, threadID, turnID, "pre-rewind")
	if err != nil {
		return fmt.Errorf("saving the files as they are before restoring them: %w", err)
	}
	// Plumbing, not `git diff`: no external diff driver or textconv the
	// person configured gets a say in which files are written.
	out, err := runGit(ctx, root, "diff-tree", "-r", "-z", "--no-renames", "--name-status", pre.oid, base)
	if err != nil {
		return err
	}
	var gone, write []string
	fields := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		if fields[i] == "D" {
			gone = append(gone, fields[i+1])
		} else {
			write = append(write, fields[i+1])
		}
	}

	index, err := os.CreateTemp("", "omniplex-restore-index-*")
	if err != nil {
		return err
	}
	indexPath := index.Name()
	_ = index.Close()
	_ = os.Remove(indexPath)
	defer os.Remove(indexPath)
	env := append(gitEnv(), "GIT_INDEX_FILE="+indexPath)
	if _, err := runGitEnv(ctx, root, env, slices.Concat(scratchIndexConfig, []string{"read-tree", base})...); err != nil {
		return err
	}

	// A file the base does not have is only the turn's if the base could
	// have had it. One the base's ignore rules cover was left out of the
	// snapshot, not absent from the checkout, and stays where it is.
	if gone, err = dropIgnoredByBase(ctx, root, env, gone); err != nil {
		return fmt.Errorf("checking which files the snapshot ignored: %w", err)
	}
	// Nor is one the base left out for its size: it was there, only too big
	// to take.
	baseSkipped, err := skippedIn(ctx, root, base)
	if err != nil {
		return err
	}
	gone = slices.DeleteFunc(gone, func(rel string) bool { return baseSkipped[rel] })

	// Deletions first: a file that was a directory then, or a directory
	// that was a file, has to be out of the way before the other is written.
	for _, rel := range gone {
		if err := removeCheckoutFile(root, rel); err != nil {
			return err
		}
	}
	if len(write) == 0 {
		return nil
	}

	cmd := gitCmd(ctx, root, slices.Concat(scratchIndexConfig, []string{"checkout-index", "-f", "-z", "--stdin"})...)
	cmd.Env = env
	cmd.Stdin = strings.NewReader(strings.Join(write, "\x00") + "\x00")
	if msg, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git checkout-index: %w: %s", err, strings.TrimSpace(string(msg)))
	}
	return nil
}

// dropIgnoredByBase leaves out of paths every one the base snapshot's own
// ignore rules cover. Ignore rules are files in the tree, so they can change
// between two snapshots: a `.env` ignored when the base was taken is missing
// from it, and once a turn stops ignoring it, it is in the later snapshot and
// would look like a file the turn created.
//
// The rules are asked of the base, not of the checkout as it stands: its
// ignore files are written into a throwaway work tree, and check-ignore runs
// there against the repository's own git directory, so info/exclude and
// core.excludesFile still count. env carries the scratch index already
// holding the base.
func dropIgnoredByBase(ctx context.Context, root string, env, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return paths, nil
	}
	gitDir, err := runGit(ctx, root, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return nil, err
	}
	rules, err := runGitEnv(ctx, root, env, "ls-files", "-z", "--", ".gitignore", "*/.gitignore")
	if err != nil {
		return nil, err
	}
	tree, err := os.MkdirTemp("", "omniplex-restore-ignores-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tree)
	if len(rules) > 0 {
		cmd := gitCmd(ctx, root, slices.Concat(scratchIndexConfig,
			[]string{"checkout-index", "-f", "-z", "--stdin", "--prefix=" + tree + string(filepath.Separator)})...)
		cmd.Env = env
		cmd.Stdin = bytes.NewReader(rules)
		if msg, err := cmd.CombinedOutput(); err != nil {
			return nil, fmt.Errorf("git checkout-index: %w: %s", err, strings.TrimSpace(string(msg)))
		}
	}

	cmd := gitCmd(ctx, tree, "check-ignore", "--no-index", "-z", "--stdin")
	cmd.Env = append(slices.Clone(env),
		"GIT_DIR="+strings.TrimSpace(string(gitDir)),
		"GIT_WORK_TREE="+tree,
	)
	cmd.Stdin = strings.NewReader(strings.Join(paths, "\x00") + "\x00")
	out, err := cmd.Output()
	var ee *exec.ExitError
	switch {
	case errors.As(err, &ee) && ee.ExitCode() == 1:
		// Nothing is ignored.
		return paths, nil
	case errors.As(err, &ee):
		return nil, fmt.Errorf("git check-ignore: %w: %s", err, strings.TrimSpace(string(ee.Stderr)))
	case err != nil:
		return nil, err
	}
	ignored := make(map[string]bool)
	for _, rel := range strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00") {
		ignored[rel] = true
	}
	return slices.DeleteFunc(paths, func(rel string) bool { return ignored[rel] }), nil
}

// removeCheckoutFile deletes one file a restore takes away, and then every
// directory it leaves empty, up to but never including root. A path that is
// already gone is not an error.
func removeCheckoutFile(root, rel string) error {
	full := filepath.Join(root, filepath.FromSlash(rel))
	if !within(full, root) {
		return fmt.Errorf("refusing to delete %q: it is outside the checkout", rel)
	}
	if err := os.Remove(full); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	for dir := filepath.Dir(full); within(dir, root); dir = filepath.Dir(dir) {
		// Fails on a directory with anything left in it, ignored files
		// included, which is where the walk stops.
		if os.Remove(dir) != nil {
			break
		}
	}
	return nil
}
