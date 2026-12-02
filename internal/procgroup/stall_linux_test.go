package procgroup

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fakeCgroup stands in for a cgroup's stall time and cap counter.
type fakeCgroup struct {
	t    *testing.T
	dir  string
	full time.Duration
	hits int
}

func newFakeCgroup(t *testing.T, dir string) *fakeCgroup {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	c := &fakeCgroup{t: t, dir: dir}
	c.advance(0, 0)
	return c
}

func (c *fakeCgroup) advance(full time.Duration, hits int) {
	c.t.Helper()
	c.full += full
	c.hits += hits
	for name, body := range map[string]string{
		"memory.pressure": fmt.Sprintf("some avg10=99.00 avg60=0.00 avg300=0.00 total=999999999\n"+
			"full avg10=0.00 avg60=0.00 avg300=0.00 total=%d\n", c.full.Microseconds()),
		"memory.events.local": fmt.Sprintf("low 0\nhigh 0\nmax %d\noom 0\n", c.hits),
	} {
		if err := os.WriteFile(filepath.Join(c.dir, name), []byte(body), 0o644); err != nil {
			c.t.Fatal(err)
		}
	}
}

// watchFake is a watch over a fake pool holding two trees. kills records the
// cgroups each kill was let loose on.
func watchFake(t *testing.T) (w *stallWatch, pool, a, b *fakeCgroup, kills *[][]string) {
	t.Helper()
	dir := t.TempDir()
	pool = newFakeCgroup(t, dir)
	a = newFakeCgroup(t, filepath.Join(dir, "a"))
	b = newFakeCgroup(t, filepath.Join(dir, "b"))
	w = newStallWatch(dir, func(string, ...any) {})
	kills = &[][]string{}
	w.kill = func(dirs []string, skip int) (int, uint64, error) {
		*kills = append(*kills, dirs)
		return 100 + len(*kills), 1, nil
	}
	return w, pool, a, b, kills
}

func TestStallWatchKillsOnlyAfterALastingStall(t *testing.T) {
	const tick = 5 * time.Second
	for _, c := range []struct {
		name  string
		ticks []time.Duration // stall time in each tick
		want  []int           // kills after each tick
	}{
		{"one bad tick", []time.Duration{4 * time.Second, 0, 4 * time.Second, 0}, []int{0, 0, 0, 0}},
		{"lasting", []time.Duration{4 * time.Second, 4 * time.Second}, []int{0, 1}},
		{"busy but moving", []time.Duration{time.Second, time.Second, time.Second}, []int{0, 0, 0}},
		{"not relieved by the first kill", []time.Duration{4 * time.Second, 4 * time.Second, 4 * time.Second}, []int{0, 1, 2}},
		{"calm after a kill starts over", []time.Duration{4 * time.Second, 4 * time.Second, 0, 4 * time.Second, 4 * time.Second}, []int{0, 1, 1, 1, 2}},
	} {
		t.Run(c.name, func(t *testing.T) {
			w, pool, _, _, kills := watchFake(t)
			for i, stall := range c.ticks {
				pool.advance(stall, 1)
				w.tick(tick)
				if len(*kills) != c.want[i] {
					t.Fatalf("%d kills after tick %d, want %d", len(*kills), i+1, c.want[i])
				}
			}
		})
	}
}

// The kill must fall where the cap is: anywhere in the pool when the pool is
// full, inside the one tree when only that tree is, and nowhere when no cap
// was hit, since then the pressure comes from outside.
func TestStallWatchKillsWhereTheCapIs(t *testing.T) {
	for _, c := range []struct {
		name          string
		pool, a, b    int
		wantA, wantB  bool
		wantWholePool bool
	}{
		{name: "pool", pool: 1, a: 1, wantWholePool: true},
		{name: "one tree", a: 1, wantA: true},
		{name: "both trees", a: 1, b: 1, wantA: true, wantB: true},
		{name: "no cap"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w, pool, a, b, kills := watchFake(t)
			for range stallTicks {
				pool.advance(5*time.Second, c.pool)
				a.advance(0, c.a)
				b.advance(0, c.b)
				w.tick(5 * time.Second)
			}
			var want []string
			if c.wantWholePool {
				want = append(want, pool.dir)
			}
			if c.wantA {
				want = append(want, a.dir)
			}
			if c.wantB {
				want = append(want, b.dir)
			}
			var got []string
			if len(*kills) > 0 {
				got = (*kills)[0]
			}
			if len(*kills) > 1 || !reflect.DeepEqual(got, want) {
				t.Fatalf("kills = %v, want one in %v", *kills, want)
			}
		})
	}
}

// Stalls and cap hits from before the watch began are history.
func TestStallWatchIgnoresWhatCameBefore(t *testing.T) {
	_, pool, _, _, _ := watchFake(t)
	pool.advance(time.Hour, 1000)
	w := newStallWatch(pool.dir, func(string, ...any) {})
	w.kill = func([]string, int) (int, uint64, error) { t.Fatal("killed for an old stall"); return 0, 0, nil }
	for range stallTicks + 1 {
		w.tick(5 * time.Second)
	}
}

// A kill that fails is tried again on the next stalled tick.
func TestStallWatchRetriesAFailedKill(t *testing.T) {
	w, pool, _, _, _ := watchFake(t)
	tries := 0
	w.kill = func([]string, int) (int, uint64, error) { tries++; return 0, 0, errors.New("no") }
	for range stallTicks + 1 {
		pool.advance(5*time.Second, 1)
		w.tick(5 * time.Second)
	}
	if tries != 2 {
		t.Fatalf("tried to kill %d times, want 2", tries)
	}
}

// needCgroups skips a test where the machine does not let it make cgroups.
func needCgroups(t *testing.T) {
	t.Helper()
	g, ok := attachCgroup(exec.Command("true"), "probe")
	if !ok {
		t.Skip("cgroup v2 not writable here")
	}
	_ = os.Remove(g.(*cgroupGroup).dir)
}

// The kernel would take the small process here: like one of Chrome's helpers,
// it has volunteered to be killed first. The one holding the memory must go.
func TestKillLargestGoesByMemoryNotOOMScore(t *testing.T) {
	needCgroups(t)
	small, smallDir := startHog(t, 20)
	big, bigDir := startHog(t, 120)
	adj := filepath.Join("/proc", strconv.Itoa(small.Process.Pid), "oom_score_adj")
	if err := os.WriteFile(adj, []byte("1000"), 0); err != nil {
		t.Fatal(err)
	}
	dirs := []string{smallDir, bigDir}

	pid, size, err := killLargest(dirs, 0)
	if err != nil || pid != big.Process.Pid || size < 120<<20 {
		t.Fatalf("killed %d holding %d (%v), want %d holding 120 MiB", pid, size, err, big.Process.Pid)
	}
	var exit *exec.ExitError
	if err := big.Wait(); !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("big ended with %v, want SIGKILL", err)
	}
	if !alive(small.Process.Pid) {
		t.Fatal("the small process was killed too")
	}

	// Passed over as the last victim, still exiting: nothing else to kill.
	if pid, _, err := killLargest(dirs, small.Process.Pid); err == nil {
		t.Fatalf("killed %d, want no one left", pid)
	}
}

// Attach hides a tree from oomd only once LimitMemory has hidden the server.
func TestAttachHidesTreesFromOomd(t *testing.T) {
	marked := func(hide bool) bool {
		hideTrees.Store(hide)
		t.Cleanup(func() { hideTrees.Store(false) })
		cmd, _ := startTree(t, func(c *exec.Cmd) Group {
			g, ok := attachCgroup(c, "oomd")
			if !ok {
				t.Skip("cgroup v2 not writable here")
			}
			return g
		})
		raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "cgroup"))
		if err != nil {
			t.Fatal(err)
		}
		_, path, _ := strings.Cut(strings.TrimSpace(string(raw)), "0::")
		_, err = syscall.Getxattr(filepath.Join(cgroupRoot, path), oomdOmit, make([]byte, 8))
		if err != nil && !errors.Is(err, syscall.ENODATA) {
			t.Skipf("no xattrs on cgroups here: %v", err)
		}
		return err == nil
	}
	if marked(false) {
		t.Fatal("tree hidden while the server is not")
	}
	if !marked(true) {
		t.Fatal("tree not hidden")
	}
}

// A process that holds next to nothing is left alone, however stalled things
// are: killing it frees nothing, and it may be a harness.
func TestKillLargestLeavesSmallProcessesAlone(t *testing.T) {
	needCgroups(t)
	const limit = 1 << 30 // worthKilling of it is about 20 MiB
	for _, c := range []struct {
		mb   int
		kill bool
	}{{1, false}, {60, true}} {
		cmd, dir := startHog(t, c.mb)
		// A directory the test can write memory.max in, whose tree is the hog's.
		fake := t.TempDir()
		if err := os.WriteFile(filepath.Join(fake, "memory.max"), []byte(strconv.Itoa(limit)), 0o644); err != nil {
			t.Fatal(err)
		}
		pid, _, err := killLargest([]string{fake, dir}, 0)
		if killed := err == nil && pid == cmd.Process.Pid; killed != c.kill {
			t.Errorf("%d MB process killed = %v (%v), want %v", c.mb, killed, err, c.kill)
		}
	}
}
