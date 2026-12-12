package claudecode

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestUpdateRunsClaudeUpdateUnderTheInstanceEnv(t *testing.T) {
	t.Setenv("CLAUDE_CODE_SESSION_ID", "parent-session")
	dir := t.TempDir()
	state := filepath.Join(dir, "version")
	if err := os.WriteFile(state, []byte("2.1.300"), 0o644); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "claude")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = --version ]; then echo \"$(cat '" + state + "') (Claude Code)\"; exit 0; fi\n" +
		"if [ \"$1\" = update ]; then printf '%s' \"$CLAUDE_CONFIG_DIR\" > '" + dir + "/config'; printf '%s' \"$CLAUDE_CODE_SESSION_ID\" > '" + dir + "/session'; printf 2.1.301 > '" + state + "'; fi\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	got, err := (&Adapter{ClaudePath: bin}).Update(context.Background(), map[string]string{"CLAUDE_CONFIG_DIR": "/accounts/two"})
	if err != nil {
		t.Fatal(err)
	}
	if got.From != "2.1.300" || got.To != "2.1.301" {
		t.Errorf("result = %+v; want 2.1.300 -> 2.1.301", got)
	}
	if seen, _ := os.ReadFile(filepath.Join(dir, "config")); string(seen) != "/accounts/two" {
		t.Errorf("update ran with CLAUDE_CONFIG_DIR=%q; want the instance's", seen)
	}
	if seen, _ := os.ReadFile(filepath.Join(dir, "session")); string(seen) != "" {
		t.Errorf("update inherited CLAUDE_CODE_SESSION_ID=%q from the server's environment", seen)
	}
}

func TestUpdateWithoutClaude(t *testing.T) {
	a := &Adapter{ClaudePath: filepath.Join(t.TempDir(), "missing")}
	if _, err := a.Update(context.Background(), nil); err == nil {
		t.Error("updating a missing install reported success")
	}
}

// npmLocalInstall lays out Claude Code's npm-local install in configDir, and
// returns its wrapper script and its package binary. The binary prints its
// version, and on update records the CLAUDE_CONFIG_DIR it was given.
func npmLocalInstall(t *testing.T, configDir string) (wrapper, binary string) {
	t.Helper()
	local := filepath.Join(configDir, "local")
	binary = filepath.Join(local, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
	if err := os.MkdirAll(filepath.Dir(binary), 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = --version ]; then echo '2.1.340 (Claude Code)'; exit 0; fi\n" +
		"printf '%s' \"${CLAUDE_CONFIG_DIR-unset}\" > '" + configDir + "/seen'\n"
	if err := os.WriteFile(binary, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	wrapper = filepath.Join(local, "claude")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nexec '"+binary+"' \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return wrapper, binary
}

func TestUpdateNamesASymlinkedDefaultConfigDirByItsRealPath(t *testing.T) {
	userHome, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", userHome)
	realDir := filepath.Join(userHome, "dotfiles", "claude")
	npmLocalInstall(t, realDir)
	if err := os.Symlink(realDir, filepath.Join(userHome, ".claude")); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"CLAUDE_CONFIG_DIR": filepath.Join(userHome, "account")}
	if _, err := (&Adapter{ClaudePath: filepath.Join(userHome, ".claude", "local", "claude")}).Update(context.Background(), env); err != nil {
		t.Fatal(err)
	}
	if seen, _ := os.ReadFile(filepath.Join(realDir, "seen")); string(seen) != realDir {
		t.Errorf("update ran with CLAUDE_CONFIG_DIR=%q; want %q", seen, realDir)
	}
}

func TestUpdateRunsInTheConfigDirAnNpmLocalInstallLivesIn(t *testing.T) {
	userHome, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", userHome)
	defaultDir, otherDir := filepath.Join(userHome, ".claude"), filepath.Join(userHome, "other")
	defaultWrapper, defaultBinary := npmLocalInstall(t, defaultDir)
	otherWrapper, _ := npmLocalInstall(t, otherDir)

	for _, tc := range []struct{ name, bin, configDir, want string }{
		{"the default dir, by its wrapper", defaultWrapper, defaultDir, "unset"},
		{"the default dir, by its package binary", defaultBinary, defaultDir, "unset"},
		{"another dir", otherWrapper, otherDir, otherDir},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{"CLAUDE_CONFIG_DIR": filepath.Join(userHome, "account")}
			if _, err := (&Adapter{ClaudePath: tc.bin}).Update(context.Background(), env); err != nil {
				t.Fatal(err)
			}
			seen, err := os.ReadFile(filepath.Join(tc.configDir, "seen"))
			if err != nil {
				t.Fatal(err)
			}
			if string(seen) != tc.want {
				t.Errorf("update ran with CLAUDE_CONFIG_DIR=%q; want %q", seen, tc.want)
			}
		})
	}
}

// A global npm install under a prefix called local is not in a config dir.
func TestLocalInstallConfigDirIgnoresAGlobalInstall(t *testing.T) {
	prefix := filepath.Join(t.TempDir(), "local")
	bin := filepath.Join(prefix, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if dir := localInstallConfigDir(bin); dir != "" {
		t.Errorf("localInstallConfigDir(%q) = %q; want none", bin, dir)
	}
}
