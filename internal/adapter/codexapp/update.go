package codexapp

import (
	"context"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/asiraky/omniplex/internal/adapter"
)

var (
	_ adapter.Updater    = (*Adapter)(nil)
	_ adapter.Executable = (*Adapter)(nil)
)

// Executable is the Codex CLI a session would start, found on the PATH as a
// session finds it.
func (a *Adapter) Executable() (string, bool) {
	path, err := exec.LookPath(a.Bin)
	return path, err == nil
}

// Update runs `codex update` under the instance's environment, except that a
// standalone install is updated in the home it lives in (see updateOverlay).
// That install keeps each release in its own directory and repoints the link
// on the PATH, so the version after is read from a fresh lookup.
func (a *Adapter) Update(ctx context.Context, env map[string]string) (adapter.UpdateResult, error) {
	bin, ok := a.Executable()
	if !ok {
		return adapter.UpdateResult{}, errors.New("the Codex CLI was not found on this machine")
	}
	cmdEnv := codexEnv(updateOverlay(bin, env))
	version := func(ctx context.Context) string {
		path, ok := a.Executable()
		if !ok {
			return ""
		}
		return versionOutput(ctx, path, cmdEnv)
	}
	return adapter.RunUpdate(ctx, cmdEnv, "codex", bin, []string{"update"}, version)
}

// installDirEnv is where Codex's installer puts the `codex` link, ~/.local/bin
// when unset.
const installDirEnv = "CODEX_INSTALL_DIR"

// updateOverlay is the instance's overlay with CODEX_HOME pointed at the home
// the standalone install bin belongs to. Codex keeps that install inside a
// CODEX_HOME and recognises it only there, while an account's CODEX_HOME holds
// its login and not the CLI. The installer also rewrites the `codex` link on
// every run, so it is told which link bin came through: left to its default it
// would take over ~/.local/bin/codex from whatever install owns that.
//
// Any other install (npm, Homebrew, bun) does not look at CODEX_HOME to update,
// and keeps the overlay as it is.
func updateOverlay(bin string, env map[string]string) map[string]string {
	resolved, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return env
	}
	home, _, ok := strings.Cut(resolved, "/packages/standalone/releases/")
	if !ok {
		return env
	}
	out := make(map[string]string, len(env)+2)
	maps.Copy(out, env)
	out[codexHomeEnv] = home
	// A link someone made as root in /usr/local/bin follows the install without
	// being rewritten, and telling the installer to rewrite it would fail the
	// update.
	if dir := installDir(bin); dir != "" && unix.Access(dir, unix.W_OK) == nil {
		out[installDirEnv] = dir
	}
	return out
}

// installDir is the directory of the link the installer made, the one that
// points into the install's `current` release. bin may reach it through links
// of the user's own. Empty when bin does not go through one.
func installDir(bin string) string {
	// The caller has resolved bin, so the links end; the bound is only so that
	// one changing underneath cannot make this spin.
	for range 40 {
		target, err := os.Readlink(bin)
		if err != nil {
			return ""
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(bin), target)
		}
		if strings.Contains(target, "/packages/standalone/current/") {
			return filepath.Dir(bin)
		}
		bin = target
	}
	return ""
}

// versionOutput is what `codex --version` prints, or nothing if it did not
// run within a probe's deadline.
func versionOutput(ctx context.Context, path string, env []string) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return string(out)
}
