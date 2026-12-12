package codexapp

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An npm, Homebrew or bun install is not inside any CODEX_HOME.
func TestUpdateRunsCodexUpdateUnderTheInstanceEnv(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "version")
	if err := os.WriteFile(state, []byte("0.162.1"), 0o644); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "codex")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = --version ]; then echo \"codex-cli $(cat '" + state + "')\"; exit 0; fi\n" +
		"if [ \"$1\" = update ]; then printf '%s' \"$CODEX_HOME\" > '" + dir + "/home'; printf 0.163.0 > '" + state + "'; fi\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	got, err := New(bin).Update(context.Background(), map[string]string{"CODEX_HOME": "/accounts/two"})
	if err != nil {
		t.Fatal(err)
	}
	if got.From != "0.162.1" || got.To != "0.163.0" {
		t.Errorf("result = %+v; want 0.162.1 -> 0.163.0", got)
	}
	if seen, _ := os.ReadFile(filepath.Join(dir, "home")); string(seen) != "/accounts/two" {
		t.Errorf("update ran with CODEX_HOME=%q; want the instance's", seen)
	}
}

func TestUpdateWithoutCodex(t *testing.T) {
	if _, err := New(filepath.Join(t.TempDir(), "codex")).Update(context.Background(), nil); err == nil {
		t.Error("updating a missing CLI reported success")
	}
}

// standaloneInstall lays out what Codex's installer leaves in home, and links
// `codex` to it in binDir. The fake codex refuses to update outside the home it
// is installed in, as the real one does, and otherwise records the install dir
// it was given and repoints `current` at a new release.
func standaloneInstall(t *testing.T, home, binDir string) (bin string) {
	t.Helper()
	root := filepath.Join(home, "packages", "standalone")
	for _, version := range []string{"0.169.0", "0.177.3"} {
		dir := filepath.Join(root, "releases", version, "bin")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		script := "#!/bin/sh\n" +
			"if [ \"$1\" = --version ]; then echo 'codex-cli " + version + "'; exit 0; fi\n" +
			"if [ \"$CODEX_HOME\" != '" + home + "' ]; then echo 'Could not detect the Codex installation method' >&2; exit 1; fi\n" +
			"printf '%s' \"$CODEX_INSTALL_DIR\" > '" + home + "/install-dir'\n" +
			"ln -sfn '" + root + "/releases/0.177.3' '" + root + "/current'\n"
		if err := os.WriteFile(filepath.Join(dir, "codex"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	link(t, filepath.Join(root, "releases", "0.169.0"), filepath.Join(root, "current"))
	bin = filepath.Join(binDir, "codex")
	link(t, filepath.Join(root, "current", "bin", "codex"), bin)
	return bin
}

func link(t *testing.T, target, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

func TestUpdateRunsInTheHomeAStandaloneInstallLivesIn(t *testing.T) {
	// The fake compares paths as strings, so the temp dir must be canonical.
	canonicalTemp := func(t *testing.T) string {
		t.Helper()
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		return dir
	}
	update := func(t *testing.T, bin, home, account string) (installDir string) {
		t.Helper()
		var env map[string]string
		if account != "" {
			env = map[string]string{"CODEX_HOME": account}
		}
		got, err := New(bin).Update(context.Background(), env)
		if err != nil {
			t.Fatal(err)
		}
		if got.From != "0.169.0" || got.To != "0.177.3" {
			t.Errorf("result = %+v; want 0.169.0 -> 0.177.3", got)
		}
		if account != "" && env["CODEX_HOME"] != account {
			t.Errorf("the account's overlay was changed to %v", env)
		}
		dir, err := os.ReadFile(filepath.Join(home, "install-dir"))
		if err != nil {
			t.Fatal(err)
		}
		return string(dir)
	}

	t.Run("from an account with its own home", func(t *testing.T) {
		dir := canonicalTemp(t)
		home, binDir := filepath.Join(dir, "codex-home"), filepath.Join(dir, "bin")
		bin := standaloneInstall(t, home, binDir)
		if got := update(t, bin, home, filepath.Join(dir, "account")); got != binDir {
			t.Errorf("CODEX_INSTALL_DIR = %q; want %q, where the install's link is", got, binDir)
		}
	})

	t.Run("from an account with no overlay", func(t *testing.T) {
		dir := canonicalTemp(t)
		home := filepath.Join(dir, "codex-home")
		update(t, standaloneInstall(t, home, filepath.Join(dir, "bin")), home, "")
	})

	t.Run("through a link to the installer's link", func(t *testing.T) {
		dir := canonicalTemp(t)
		home, binDir := filepath.Join(dir, "codex-home"), filepath.Join(dir, "bin")
		standaloneInstall(t, home, binDir)
		outer := filepath.Join(dir, "usr", "codex")
		link(t, "../bin/codex", outer)
		if got := update(t, outer, home, filepath.Join(dir, "account")); got != binDir {
			t.Errorf("CODEX_INSTALL_DIR = %q; want %q, not the user's own link", got, binDir)
		}
	})

	t.Run("in a home inside another install's releases", func(t *testing.T) {
		dir := canonicalTemp(t)
		home := filepath.Join(dir, "packages", "standalone", "releases", "inner")
		update(t, standaloneInstall(t, home, filepath.Join(dir, "bin")), home, filepath.Join(dir, "account"))
	})

	// The installer always writes a link named `codex`, so one by another name
	// says nothing about who owns the `codex` beside it.
	t.Run("through a link by another name", func(t *testing.T) {
		dir := canonicalTemp(t)
		t.Setenv("HOME", dir)
		t.Setenv("CODEX_INSTALL_DIR", "")
		home := filepath.Join(dir, "codex-home")
		standaloneInstall(t, home, filepath.Join(dir, "bin"))
		alt := filepath.Join(dir, "alt", "codex-alt")
		link(t, filepath.Join(home, "packages", "standalone", "current", "bin", "codex"), alt)
		if got := update(t, alt, home, filepath.Join(dir, "account")); got != "" {
			t.Errorf("CODEX_INSTALL_DIR = %q; want the installer's default", got)
		}
	})

	t.Run("through a link the server cannot rewrite", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root can write anywhere")
		}
		dir := canonicalTemp(t)
		t.Setenv("HOME", dir)
		t.Setenv("CODEX_INSTALL_DIR", "")
		home, binDir := filepath.Join(dir, "codex-home"), filepath.Join(dir, "bin")
		bin := standaloneInstall(t, home, binDir)
		if err := os.Chmod(binDir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(binDir, 0o755) })
		if got := update(t, bin, home, filepath.Join(dir, "account")); got != "" {
			t.Errorf("CODEX_INSTALL_DIR = %q; the installer would fail to write there", got)
		}
	})
}

// With no link of its own to rewrite, the installer rewrites ~/.local/bin/codex.
func TestUpdateWillNotReplaceAnotherInstallsLink(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("CODEX_INSTALL_DIR", "")
	home := filepath.Join(dir, "codex-home")
	standaloneInstall(t, home, filepath.Join(dir, "bin"))
	current := filepath.Join(home, "packages", "standalone", "current", "bin", "codex")
	other := standaloneInstall(t, filepath.Join(dir, "other-home"), filepath.Join(dir, ".local", "bin"))

	_, err := New(current).Update(context.Background(), nil)
	if err == nil || !strings.Contains(err.Error(), other) {
		t.Errorf("error = %v; want one naming %s", err, other)
	}
	if _, err := os.Stat(filepath.Join(home, "install-dir")); err == nil {
		t.Error("the update ran")
	}
}

// A release reached by a relative path has no link of its own, so the default
// one has to be this install's.
func TestUpdateFindsTheHomeFromARelativePath(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(home, "links")
	t.Setenv("CODEX_INSTALL_DIR", linkDir)
	standaloneInstall(t, home, linkDir)
	t.Chdir(home)
	if _, err := New("./packages/standalone/releases/0.169.0/bin/codex").Update(context.Background(), map[string]string{"CODEX_HOME": filepath.Join(home, "account")}); err != nil {
		t.Error(err)
	}
}
