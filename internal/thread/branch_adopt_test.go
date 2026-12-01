package thread

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// managedOn provisions a managed thread on branch, based on main, in a project
// whose folder runs the given provision hook (none when empty), and returns
// the worktree it landed in.
func managedOn(t *testing.T, root, hook, branch string) (cwd, output string) {
	t.Helper()
	st, p := testProject(t, root)
	if hook != "" {
		p.Folders[0].Provision = hook
		if err := putProject(context.Background(), st, p); err != nil {
			t.Fatal(err)
		}
	}
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	t.Cleanup(mgr.Shutdown)
	a, err := mgr.CreateProject(context.Background(), CreateProjectOptions{ProjectID: p.ID, Workspace: "managed", Branch: branch, BaseRef: "main"})
	if err != nil {
		t.Fatal(err)
	}
	meta := ready(t, st, a.ID)
	state, err := a.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return meta.Cwd, state.Workspace.Output
}

// The issue's "delegating again with an existing branch reuses it": a branch
// pushed by an earlier worktree and gone locally is checked out from origin,
// not started afresh from the base, and the card says where it came from.
func TestManagedWorktreeChecksOutARequestedBranchThatIsOnlyOnTheRemote(t *testing.T) {
	root, _, _ := gitRepo(t)
	_, want := remoteOnlyBase(t, root)

	cwd, output := managedOn(t, root, "", "staging")
	if got := git(t, cwd, "rev-parse", "HEAD"); got != want {
		t.Fatalf("worktree HEAD %s, want the remote branch %s", got, want)
	}
	if upstream := git(t, cwd, "rev-parse", "--abbrev-ref", "HEAD@{upstream}"); upstream != "origin/staging" {
		t.Fatalf("branch tracks %q, want origin/staging", upstream)
	}
	if !strings.Contains(output, `note: branch "staging" was fetched from "origin"`) {
		t.Fatalf("the remote branch was not reported on the workspace card: %q", output)
	}
}

// A compatibility hook leaves the worktree to omniplex, which must take the
// same remote branch rather than create one from the base.
func TestCompatibilityHookWorktreeChecksOutARequestedBranchThatIsOnlyOnTheRemote(t *testing.T) {
	root, _, _ := gitRepo(t)
	_, want := remoteOnlyBase(t, root)
	if err := os.WriteFile(filepath.Join(root, "worktree-setup.sh"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	cwd, _ := managedOn(t, root, "worktree-setup.sh", "staging")
	if got := git(t, cwd, "rev-parse", "HEAD"); got != want {
		t.Fatalf("worktree HEAD %s, want the remote branch %s", got, want)
	}
	if got := git(t, cwd, "rev-parse", "--abbrev-ref", "HEAD"); got != "staging" {
		t.Fatalf("worktree is on %q, want staging", got)
	}
}

// A contract hook makes the worktree itself, checking out refs/heads/<branch>
// when it exists. By the time it runs the remote branch must be that local
// branch, at the remote's commit.
func TestContractHookFindsARequestedRemoteBranchAsALocalBranch(t *testing.T) {
	root, _, _ := gitRepo(t)
	_, want := remoteOnlyBase(t, root)
	seen := filepath.Join(t.TempDir(), "seen")
	script := "#!/bin/sh\ngit rev-parse --verify --quiet refs/heads/staging > '" + seen + "'\nprintf '{\"cwd\":\"%s\"}' \"$OMNIPLEX_PROJECT_ROOT\" > \"$OMNIPLEX_RESULT_FILE\"\n"
	if err := os.WriteFile(filepath.Join(root, "provision.sh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	managedOn(t, root, "provision.sh", "staging")
	b, err := os.ReadFile(seen)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(b)); got != want {
		t.Fatalf("hook saw refs/heads/staging at %q, want the remote's commit %s", got, want)
	}
}

// A local branch is the user's, ahead or behind: it is checked out where it
// stands, and the remote is not consulted to move it.
func TestManagedWorktreeChecksOutAnExistingLocalBranchAsItStands(t *testing.T) {
	root, _, _ := gitRepo(t)
	withOrigin(t, root, true)
	git(t, root, "checkout", "-b", "issue/5-local")
	commit := func(name string) string {
		if err := os.WriteFile(filepath.Join(root, name), []byte("x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		git(t, root, "add", name)
		git(t, root, "commit", "-m", name)
		return git(t, root, "rev-parse", "HEAD")
	}
	local := commit("A")
	git(t, root, "push", "origin", "issue/5-local")
	commit("B")
	git(t, root, "push", "origin", "issue/5-local")
	git(t, root, "reset", "--hard", local)
	git(t, root, "checkout", "main")

	cwd, output := managedOn(t, root, "", "issue/5-local")
	if got := git(t, cwd, "rev-parse", "HEAD"); got != local {
		t.Fatalf("worktree HEAD %s, want the local branch as it stood, %s", got, local)
	}
	if strings.Contains(output, "checking it out") {
		t.Fatalf("a local branch was treated as remote-only: %q", output)
	}
}
