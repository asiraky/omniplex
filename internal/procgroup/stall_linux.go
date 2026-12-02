package procgroup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The kernel's OOM killer is slow to clear a full pool. It acts only once
// reclaim finds nothing at all, so a pool can spend minutes dropping and
// rereading the same file pages; and it goes by oom_score_adj, which Chrome
// raises on its own helpers, so it can kill dozens of 20 MB helpers while the
// process holding the memory lives on. All the while every thread stalls, and
// systemd-oomd, which cannot kill a thread (see oomdOmit), looks for something
// else of the user's to kill. stallWatch steps in first: when the pool stays
// stalled, it kills the one process holding the most memory.
const (
	// stallTick is how often the pool is looked at.
	stallTick = 5 * time.Second
	// stallShare is the part of a tick that every running task in the pool
	// must have spent waiting for memory for the tick to count as stalled.
	stallShare = 0.4
	// stallTicks is how many stalled ticks in a row it takes to kill. After a
	// kill one more is enough. oomd's default is 20s above 50%, averaged over
	// 10s, so this gets two or three kills in before it acts.
	stallTicks = 2
	// worthKilling is the part of the cap, as 1/worthKilling, a process must
	// hold to be killed. Less frees too little to end a stall, and is the size
	// of a harness: they hold 150 to 225 MiB, and 1/50 of a 43 GiB pool is
	// 880. A pool full of nothing but small processes is left to the kernel.
	worthKilling = 50
)

type stallWatch struct {
	pool string
	logf func(format string, args ...any)
	kill func(dirs []string, skip int) (pid int, size uint64, err error)

	stalls int
	full   uint64            // the pool's total stall time, in microseconds
	hits   map[string]uint64 // by cgroup, how often it has hit its cap
	last   int               // the last process killed, which may still be exiting
}

func newStallWatch(pool string, logf func(format string, args ...any)) *stallWatch {
	w := &stallWatch{pool: pool, logf: logf, kill: killLargest}
	w.tick(0)
	return w
}

func (w *stallWatch) run() {
	prev := time.Now()
	for range time.Tick(stallTick) {
		now := time.Now()
		w.tick(now.Sub(prev))
		prev = now
	}
}

// tick looks at the pool, elapsed after the last look, and kills if it has
// been stalled for long enough.
func (w *stallWatch) tick(elapsed time.Duration) {
	full, err := fullStall(w.pool)
	if err != nil {
		w.stalls = 0
		return
	}
	stalled := time.Duration(full-w.full) * time.Microsecond
	w.full = full
	capped := w.capped()
	if elapsed <= 0 || stalled < time.Duration(stallShare*float64(elapsed)) || len(capped) == 0 {
		w.stalls = 0
		return
	}
	if w.stalls++; w.stalls < stallTicks {
		return
	}
	w.stalls = stallTicks - 1
	pid, size, err := w.kill(capped, w.last)
	if err != nil {
		w.logf("threads stalled on memory (%v of %v), but could not free any: %v",
			stalled.Round(time.Millisecond), elapsed.Round(time.Millisecond), err)
		return
	}
	w.last = pid
	w.logf("threads stalled on memory (%v of %v): killed the largest process, %d, holding %d MiB",
		stalled.Round(time.Millisecond), elapsed.Round(time.Millisecond), pid, size>>20)
}

// capped is the cgroups that hit their own cap since the last call: just the
// pool if it did, else any trees that did. A stall with no cap behind it comes
// from outside the pool, and killing inside it would not help.
func (w *stallWatch) capped() []string {
	hits := map[string]uint64{}
	var trees []string
	grew := func(dir string) bool {
		n, err := capHits(dir)
		if err != nil {
			return false
		}
		hits[dir] = n
		return n > w.hits[dir]
	}
	pool := grew(w.pool)
	entries, _ := os.ReadDir(w.pool)
	for _, e := range entries {
		if dir := filepath.Join(w.pool, e.Name()); e.IsDir() && grew(dir) {
			trees = append(trees, dir)
		}
	}
	w.hits = hits
	if pool {
		return []string{w.pool}
	}
	return trees
}

// fullStall is how long, in microseconds and in total, every running task in
// dir has been waiting for memory at once.
func fullStall(dir string) (uint64, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "memory.pressure"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "full ") {
			continue
		}
		if _, total, ok := strings.Cut(line, "total="); ok {
			return strconv.ParseUint(total, 10, 64)
		}
	}
	return 0, errors.New("memory.pressure has no full line")
}

// capHits is how often dir itself, not a cgroup beneath it, hit its memory.max.
func capHits(dir string) (uint64, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "memory.events.local"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if n, ok := strings.CutPrefix(line, "max "); ok {
			return strconv.ParseUint(n, 10, 64)
		}
	}
	return 0, errors.New("memory.events.local has no max line")
}

// memoryCap is dir's memory.max in bytes, or 0 if it has none.
func memoryCap(dir string) uint64 {
	raw, _ := os.ReadFile(filepath.Join(dir, "memory.max"))
	n, _ := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	return n
}

// killLargest kills the process with the most memory of its own anywhere under
// dirs, passing over skip and any too small to matter, and returns its pid and
// that memory in bytes. Every one of dirs has the same cap.
func killLargest(dirs []string, skip int) (pid int, size uint64, err error) {
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil || !d.IsDir() {
				return nil // a cgroup can go away mid-walk
			}
			raw, _ := os.ReadFile(filepath.Join(path, "cgroup.procs"))
			for _, f := range strings.Fields(string(raw)) {
				p, err := strconv.Atoi(f)
				if err != nil || p <= 0 || p == skip {
					continue
				}
				if n := anonMemory(p); n > size {
					pid, size = p, n
				}
			}
			return nil
		})
	}
	if least := memoryCap(dirs[0]) / worthKilling; pid == 0 || size < least {
		return 0, 0, fmt.Errorf("no process holds as much as %d MiB", least>>20)
	}
	// The handle pins the process, so checking where it lives after taking it
	// rules out a pid that was reused since the walk.
	proc, err := os.FindProcess(pid)
	if err != nil {
		return 0, 0, err
	}
	defer proc.Release()
	if !under(pid, dirs) {
		return 0, 0, fmt.Errorf("process %d has gone", pid)
	}
	if err := proc.Signal(syscall.SIGKILL); err != nil {
		return 0, 0, err
	}
	return pid, size, nil
}

// anonMemory is what killing pid is sure to free, in bytes: its own pages, not
// the files it maps or the memory it shares.
func anonMemory(pid int) uint64 {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "status"))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if v, ok := strings.CutPrefix(line, "RssAnon:"); ok {
			kb, _ := strconv.ParseUint(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(v), "kB")), 10, 64)
			return kb << 10
		}
	}
	return 0
}

// under reports whether pid is in one of dirs or a cgroup beneath one.
func under(pid int, dirs []string) bool {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "cgroup"))
	if err != nil {
		return false
	}
	_, path, ok := strings.Cut(strings.TrimSpace(string(raw)), "0::")
	if !ok {
		return false
	}
	at := filepath.Join(cgroupRoot, path)
	for _, dir := range dirs {
		if at == dir || strings.HasPrefix(at, dir+"/") {
			return true
		}
	}
	return false
}
