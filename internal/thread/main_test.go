package thread

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestMain gives the package a throwaway home folder. A project with no home
// gets one made in <home>/Omniplex on first use, and the user config is read
// from <home>/.omniplex, so without this every run left p1-N and compat-N
// folders in the real projects folder and read the real settings.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "omniplex-thread-test-home-")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := os.Setenv("HOME", home); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := os.Unsetenv("OMNIPLEX_CONFIG"); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	// Every test folder is made under the system temp folder, and on a box
	// other people and tests share, something sometimes leaves a .git right in
	// it. Above a test's plain folder that makes it a repository: the folder
	// reads as git and a thread meant to work in it gets a copy instead. Git
	// and project.IsGit both stop short of a ceiling, so nothing above the
	// temp folder can reach a test.
	if err := os.Setenv("GIT_CEILING_DIRECTORIES", ceilings()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	code := m.Run()
	os.RemoveAll(home)
	os.Exit(code)
}

// ceilings is GIT_CEILING_DIRECTORIES with the temp folder added.
func ceilings() string {
	list := append(filepath.SplitList(os.Getenv("GIT_CEILING_DIRECTORIES")), os.TempDir())
	return strings.Join(list, string(filepath.ListSeparator))
}
