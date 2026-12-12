package codexapp

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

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
	overlay, err := updateOverlay(bin, env)
	if err != nil {
		return adapter.UpdateResult{}, err
	}
	cmdEnv := codexEnv(overlay)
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

// The standalone install's layout inside its CODEX_HOME: every release in its
// own directory, and a `current` link to the one in use.
const (
	standaloneReleases = "/packages/standalone/releases/"
	standaloneCurrent  = "/packages/standalone/current/"
)

// updateOverlay is the instance's overlay with CODEX_HOME pointed at the home
// the standalone install bin belongs to. Codex keeps that install inside a
// CODEX_HOME and recognises it only there, while an account's CODEX_HOME holds
// its login and not the CLI.
//
// The installer also rewrites a `codex` link on every run, so it is told to
// rewrite the one bin came through. When there is none it can write, it falls
// back to its default, as `codex update` in a terminal would; if the `codex`
// there belongs to another install, the update is refused, not run over it.
//
// Any other install (npm, Homebrew, bun) does not look at CODEX_HOME to update,
// and keeps the overlay as it is.
func updateOverlay(bin string, env map[string]string) (map[string]string, error) {
	home := standaloneHome(bin)
	if home == "" {
		return env, nil
	}
	out := make(map[string]string, len(env)+2)
	maps.Copy(out, env)
	out[codexHomeEnv] = home
	if dir := installerLinkDir(bin); dir != "" && writable(dir) {
		out[installDirEnv] = dir
		return out, nil
	}
	dir, err := defaultInstallDir(env)
	if err != nil {
		return nil, err
	}
	link := filepath.Join(dir, "codex")
	if _, err := os.Lstat(link); err == nil && standaloneHome(link) != home {
		return nil, fmt.Errorf("updating the Codex CLI in %s would replace %s, which is a different install; "+
			"start Codex through a `codex` link to it in a folder this server can write to", home, link)
	}
	return out, nil
}

// standaloneHome is the CODEX_HOME whose standalone install bin leads to, or
// empty when it leads anywhere else.
func standaloneHome(bin string) string {
	bin, err := filepath.Abs(bin)
	if err != nil {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return ""
	}
	// The last match: a home may itself sit inside another one's releases.
	i := strings.LastIndex(resolved, standaloneReleases)
	if i < 0 {
		return ""
	}
	return resolved[:i]
}

// installerLinkDir is the directory of the link the installer made: the one
// named `codex` that points into the install's `current` release. bin may reach
// it through links of the user's own. Empty when bin does not go through one.
func installerLinkDir(bin string) string {
	bin, err := filepath.Abs(bin)
	if err != nil {
		return ""
	}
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
		if filepath.Base(bin) == "codex" && strings.Contains(target, standaloneCurrent) {
			return filepath.Dir(bin)
		}
		bin = target
	}
	return ""
}

// defaultInstallDir is where the installer puts its link when not told.
func defaultInstallDir(env map[string]string) (string, error) {
	if dir := env[installDirEnv]; dir != "" {
		return dir, nil
	}
	if dir := os.Getenv(installDirEnv); dir != "" {
		return dir, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("could not tell where Codex's installer would put its link: %w", err)
	}
	return filepath.Join(home, ".local", "bin"), nil
}

// writable says whether the installer could replace a link in dir. It makes a
// file there, which is what the installer does, under a name the installer
// clears up itself.
func writable(dir string) bool {
	f, err := os.CreateTemp(dir, ".codex.*")
	if err != nil {
		return false
	}
	_ = f.Close()
	return os.Remove(f.Name()) == nil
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
