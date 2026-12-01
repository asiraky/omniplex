package thread

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/store"
)

func cleanupCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func cleanupFixture(t *testing.T, root string) (*store.Store, *Manager, string) {
	t.Helper()
	st, p := testProject(t, root)
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	t.Cleanup(mgr.Shutdown)
	return st, mgr, p.ID
}

// The issue's thread_close on a managed child: the worktree goes, the branch
// it was on stays, and the caller is told the checkout was removed.
func TestCleanupWaitRemovesAManagedWorktreeAndKeepsTheBranch(t *testing.T) {
	root, _, _ := gitRepo(t)
	st, mgr, pid := cleanupFixture(t, root)
	meta := ready(t, st, managedThread(t, mgr, pid, "issue/3-close", "main"))

	got, err := mgr.CleanupWait(cleanupCtx(t), meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Removed || got.KeptFor != "" {
		t.Fatalf("teardown = %+v, want removed", got)
	}
	if _, err := os.Stat(meta.Cwd); !os.IsNotExist(err) {
		t.Fatalf("worktree %s is still there: %v", meta.Cwd, err)
	}
	if !hasLocalBranch(context.Background(), root, "issue/3-close") {
		t.Fatal("the branch went with the worktree")
	}
	if after, _ := st.Thread(context.Background(), meta.ID); after.Phase != "closed" {
		t.Fatalf("phase = %q, want closed", after.Phase)
	}
}

// A failed teardown is an error the caller can recognise, and the thread is
// left where a retry can pick it up.
func TestCleanupWaitReportsAFailedDeprovision(t *testing.T) {
	root, _, _ := gitRepo(t)
	if err := os.WriteFile(filepath.Join(root, "deprovision.sh"), []byte("#!/bin/sh\necho nope >&2\nexit 3\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	st, p := testProject(t, root)
	p.Folders[0].Deprovision = "deprovision.sh"
	if err := putProject(context.Background(), st, p); err != nil {
		t.Fatal(err)
	}
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	t.Cleanup(mgr.Shutdown)
	meta := ready(t, st, managedThread(t, mgr, p.ID, "issue/4-fails", "main"))

	got, err := mgr.CleanupWait(cleanupCtx(t), meta.ID)
	if !errors.Is(err, ErrCleanupFailed) {
		t.Fatalf("err = %v, want ErrCleanupFailed", err)
	}
	if got.Removed {
		t.Fatalf("teardown = %+v, want nothing removed", got)
	}
	if after, _ := st.Thread(context.Background(), meta.ID); after.Phase != "cleanup_failed" {
		t.Fatalf("phase = %q, want cleanup_failed", after.Phase)
	}
}

// A local thread runs in the user's own checkout: closing it stops it and
// touches nothing on disk.
func TestCleanupWaitLeavesALocalCheckoutAlone(t *testing.T) {
	root, _, _ := gitRepo(t)
	st, mgr, pid := cleanupFixture(t, root)
	a, err := mgr.CreateProject(context.Background(), CreateProjectOptions{ProjectID: pid, Workspace: "local"})
	if err != nil {
		t.Fatal(err)
	}
	ready(t, st, a.ID)

	got, err := mgr.CleanupWait(cleanupCtx(t), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Removed {
		t.Fatalf("teardown = %+v, want nothing removed", got)
	}
	if _, err := os.Stat(filepath.Join(root, "README")); err != nil {
		t.Fatalf("the local checkout was touched: %v", err)
	}
}

// Close a child, delegate again on the same branch, close that one too: the
// second worktree lands where the first was, and the first child — closed,
// its workspace released — must not keep it.
func TestAReleasedThreadDoesNotHoldTheNextWorktreeAtItsPath(t *testing.T) {
	root, _, _ := gitRepo(t)
	st, mgr, pid := cleanupFixture(t, root)
	first := ready(t, st, managedThread(t, mgr, pid, "issue/6-again", "main"))
	if _, err := mgr.CleanupWait(cleanupCtx(t), first.ID); err != nil {
		t.Fatal(err)
	}
	second := ready(t, st, managedThread(t, mgr, pid, "issue/6-again", "main"))
	if second.Cwd != first.Cwd {
		t.Fatalf("second worktree at %s, want the first's path %s", second.Cwd, first.Cwd)
	}

	got, err := mgr.CleanupWait(cleanupCtx(t), second.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Removed || got.KeptFor != "" {
		t.Fatalf("teardown = %+v, want removed", got)
	}
	if _, err := os.Stat(second.Cwd); !os.IsNotExist(err) {
		t.Fatalf("worktree %s is still there: %v", second.Cwd, err)
	}
}

// A thread that was only closed still names a checkout it may be resumed
// in, so it keeps it.
func TestAClosedButUnreleasedThreadStillHoldsItsWorktree(t *testing.T) {
	root, _, _ := gitRepo(t)
	st, mgr, pid := cleanupFixture(t, root)
	first := ready(t, st, managedThread(t, mgr, pid, "issue/8-shared", "main"))
	if err := mgr.Close(context.Background(), first.ID, "test"); err != nil {
		t.Fatal(err)
	}
	second := ready(t, st, managedThread(t, mgr, pid, "issue/8-shared", "main"))
	if second.Cwd != first.Cwd {
		t.Fatalf("second worktree at %s, want the first's path %s", second.Cwd, first.Cwd)
	}

	got, err := mgr.CleanupWait(cleanupCtx(t), second.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Removed || got.KeptFor == "" {
		t.Fatalf("teardown = %+v, want kept for the closed thread", got)
	}
	if _, err := os.Stat(second.Cwd); err != nil {
		t.Fatalf("the closed thread's worktree went: %v", err)
	}
}

// A thread whose provision failed never left the folder root, so its cleanup
// removes nothing and succeeds, where it used to try to remove the root,
// refuse, and leave the thread uncloseable.
func TestCleanupWaitAfterAFailedProvisionLeavesTheFolderAlone(t *testing.T) {
	root, _, _ := gitRepo(t)
	if err := os.WriteFile(filepath.Join(root, "provision.sh"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	st, p := testProject(t, root)
	p.Folders[0].Provision = "provision.sh"
	if err := putProject(context.Background(), st, p); err != nil {
		t.Fatal(err)
	}
	mgr := newManager(st, func(string, ...any) {}, &fakeAdapter{})
	t.Cleanup(mgr.Shutdown)
	id := managedThread(t, mgr, p.ID, "issue/5-never", "main")
	waitFor(t, func() bool {
		m, err := st.Thread(context.Background(), id)
		return err == nil && m.Phase == "provision_failed"
	})

	got, err := mgr.CleanupWait(cleanupCtx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	if got.Removed {
		t.Fatalf("teardown = %+v, want nothing removed", got)
	}
	if _, err := os.Stat(filepath.Join(root, ".git")); err != nil {
		t.Fatalf("the folder's checkout went: %v", err)
	}
	if after, _ := st.Thread(context.Background(), id); after.Phase != "closed" {
		t.Fatalf("phase = %q, want closed", after.Phase)
	}
}
