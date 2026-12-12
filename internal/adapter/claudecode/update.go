package claudecode

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/asiraky/omniplex/internal/adapter"
)

var (
	_ adapter.Updater    = (*Adapter)(nil)
	_ adapter.Executable = (*Adapter)(nil)
)

// Update runs `claude update`. A native install downloads the new version
// beside the old one and repoints ~/.local/bin/claude at it, so the version
// after is read from a fresh lookup: the path found before still names the
// old file. Running sessions keep the binary they started with. It runs under
// the same environment as the threads, so a server started from inside Claude
// Code does not hand the updater that session's variables, except that an
// install inside a config dir is updated there (see updateOverlay).
func (a *Adapter) Update(ctx context.Context, env map[string]string) (adapter.UpdateResult, error) {
	bin, ok := a.findClaude()
	if !ok {
		return adapter.UpdateResult{}, errors.New("Claude Code is not installed on this machine")
	}
	cmdEnv := claudeEnv(os.Environ(), a.updateOverlay(bin, env))
	version := func(ctx context.Context) string {
		path, ok := a.findClaude()
		if !ok {
			return ""
		}
		return runBrieflyEnv(ctx, cmdEnv, path, "--version")
	}
	return adapter.RunUpdate(ctx, cmdEnv, "claude", bin, []string{"update"}, version)
}

// updateOverlay is the instance's overlay with CLAUDE_CONFIG_DIR pointed at the
// config dir an npm-local install lives in. Claude Code recognises that install
// only as <config dir>/local. Under an account's config dir it takes itself for
// a global one, installs a second copy with `npm install -g`, reports success,
// and leaves the copy that sessions run where it was. Every other install is
// found without the config dir and keeps the overlay as it is.
func (a *Adapter) updateOverlay(bin string, env map[string]string) map[string]string {
	configDir := localInstallConfigDir(bin)
	if configDir == "" {
		return env
	}
	out := make(map[string]string, len(env)+1)
	maps.Copy(out, env)
	if a.isDefaultConfigDir(configDir) {
		// Naming the default dir is not the same as leaving it unset: it moves
		// .claude.json from beside the dir to inside it.
		delete(out, "CLAUDE_CONFIG_DIR")
	} else {
		out["CLAUDE_CONFIG_DIR"] = configDir
	}
	return out
}

func (a *Adapter) isDefaultConfigDir(dir string) bool {
	userHome, err := os.UserHomeDir()
	if err != nil {
		return false
	}
	def, err := filepath.EvalSymlinks(a.DefaultHome(userHome))
	return err == nil && def == dir
}

// localInstallConfigDir is the config dir whose local/ holds bin, or empty when bin
// is not an npm-local install. bin is either the `claude` wrapper script in
// local/ or the package's own binary under local/node_modules.
func localInstallConfigDir(bin string) string {
	resolved, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return ""
	}
	const pkg = "node_modules/@anthropic-ai/claude-code"
	local, _, inPackage := strings.Cut(resolved, "/"+pkg+"/")
	if !inPackage {
		local = filepath.Dir(resolved)
	}
	if filepath.Base(local) != "local" || !isExecutable(filepath.Join(local, "claude")) {
		return ""
	}
	if info, err := os.Stat(filepath.Join(local, pkg)); err != nil || !info.IsDir() {
		return ""
	}
	return filepath.Dir(local)
}
