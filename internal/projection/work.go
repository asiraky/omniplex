// A thread's own work: the jobs running beside its conversation, what each
// is derived to be, and the windows of them a client is sent.
package projection

import (
	"cmp"
	"os"
	"slices"
	"sort"

	"github.com/asiraky/omniplex/internal/proto"
)

const (
	// WorkSinceViewed caps the jobs finished since the thread was last
	// viewed that a work window carries; older ones are history.
	WorkSinceViewed = 20
	// WorkHistoryPage is WorkHistory's page size when asked for none.
	WorkHistoryPage = 50
)

// jobSeq is one failed subagent filed under the seq that finished it.
type jobSeq struct {
	seq int64
	at  int
}

// indexJobs builds the job indexes if a clone or a decoded snapshot left
// them unbuilt.
func (s *State) indexJobs() {
	if s.jobIndex == nil {
		s.reindexJobs()
	}
}

// listed: the job belongs in the thread's work — its counts, its window and
// its history. A job the harness hides, or its own housekeeping (a plan, a
// dream), is never listed, so it is never counted either. Mirrored in
// web/src/lib/work.ts.
func listed(j *Job) bool { return !j.Hidden && j.Kind != proto.JobInert }

// failedAgent: the job is a failure the user is shown, counted and kept until
// dismissed. Only a listed subagent that failed is one. A shell or monitor
// that fails is finished work like any other: the agent that started it has
// its result, and the user can do nothing with it. Mirrored in
// web/src/lib/work.ts.
func failedAgent(j *Job) bool {
	return j.Status == proto.JobFailed && j.Kind == proto.JobAgent && listed(j)
}

// trackJob files the job at position i in the live set and, if it is a
// failed subagent, the failed list, as its status now says. Idempotent; the
// indexes must be built. A job row re-runs it, so a kind or hidden flag a row
// changes refiles the job; deriveJob's shell-to-monitor turn needs no refile,
// as neither kind is ever filed.
func (s *State) trackJob(i int) {
	j := &s.Jobs[i]
	if proto.JobDone(j.Status) {
		delete(s.liveJobs, i)
	} else {
		s.liveJobs[i] = struct{}{}
	}
	var want int64
	if failedAgent(j) {
		want = j.FinishedSeq
	}
	had, filed := s.failedAt[i]
	if filed && had == want {
		return
	}
	if filed {
		k := sort.Search(len(s.failedJobs), func(k int) bool { return s.failedJobs[k].seq >= had })
		for ; k < len(s.failedJobs); k++ {
			if s.failedJobs[k].at == i {
				s.failedJobs = slices.Delete(s.failedJobs, k, k+1)
				break
			}
		}
		delete(s.failedAt, i)
	}
	if want > 0 {
		// Almost always the newest finish, so the insert is an append.
		k := sort.Search(len(s.failedJobs), func(k int) bool { return s.failedJobs[k].seq > want })
		s.failedJobs = slices.Insert(s.failedJobs, k, jobSeq{seq: want, at: i})
		s.failedAt[i] = want
	}
}

// deriveJob fills in what the job's spawn call says about it and its row did
// not. Claude never names a job's parent: a job's call is an item, that
// item's parent is the Task call of the subagent that made it, and that call
// is a job. And Claude reports a Monitor's task as local_bash: the call's
// title (the tool's name) is what says it is a monitor. Runs when a job row
// lands and again when its call does, whichever is second. Mirrored in
// web/src/lib/jobDerive.ts.
func (s *State) deriveJob(j *Job) {
	if j.ToolCallID == "" {
		return
	}
	if s.itemIndex == nil {
		s.reindex()
	}
	i, ok := s.itemIndex[j.ToolCallID]
	if !ok {
		return
	}
	it := &s.Items[i]
	if j.ParentJobID == "" && it.ParentID != "" {
		if p, ok := s.jobByCall[it.ParentID]; ok && s.Jobs[p].ID != j.ID {
			j.ParentJobID = s.Jobs[p].ID
			j.Depth = s.Jobs[p].Depth + 1
		}
	}
	if j.Kind == proto.JobShell && j.TaskType == "local_bash" && it.Title == "Monitor" {
		j.Kind = proto.JobMonitor
	}
}

// toolTouched notes an event on tool call id: if the call spawned a job, the
// job may now derive what it could not before its call arrived, and the call
// moving is the job showing life (a Codex shell's output); if the call runs
// inside a job, that job is active.
func (s *State) toolTouched(id string, ts int64) {
	s.indexJobs()
	if at, ok := s.jobByCall[id]; ok {
		j := &s.Jobs[at]
		s.deriveJob(j)
		if !proto.JobDone(j.Status) {
			j.LastActivityAt = max(j.LastActivityAt, ts)
		}
	}
	if it, ok := s.ItemByID(id); ok {
		s.jobActive(it.ParentID, ts)
	}
}

// jobActive marks the live job spawned by call as active at ts.
func (s *State) jobActive(call string, ts int64) {
	if call == "" {
		return
	}
	s.indexJobs()
	if at, ok := s.jobByCall[call]; ok && !proto.JobDone(s.Jobs[at].Status) {
		s.Jobs[at].LastActivityAt = max(s.Jobs[at].LastActivityAt, ts)
	}
}

// askingJob is the job whose work tool call id is: the job its call's parent
// spawned. Empty for the thread's own tools, and for a call not here.
// Mirrored in web/src/lib/jobDerive.ts.
func (s *State) askingJob(call string) string {
	if call == "" {
		return ""
	}
	it, ok := s.ItemByID(call)
	if !ok || it.ParentID == "" {
		return ""
	}
	s.indexJobs()
	if at, ok := s.jobByCall[it.ParentID]; ok {
		return s.Jobs[at].ID
	}
	return ""
}

// OwnWork is the thread's own running work by kind — never its children's —
// and how many of its subagents failed after workAckSeq, the failures the
// user has not dismissed (see failedAgent). Interrupted and stopped jobs are
// not failures. Only listed jobs count: what is counted is what the work view
// shows. It reads the live
// set and the failed list, never the roster, so it is cheap on every event of
// a thread with thousands of jobs.
func (s *State) OwnWork(workAckSeq int64) (agents, shells, monitors, failed int) {
	s.indexJobs()
	for i := range s.liveJobs {
		j := &s.Jobs[i]
		if !listed(j) {
			continue
		}
		switch j.Kind {
		case proto.JobAgent:
			agents++
		case proto.JobShell:
			shells++
		case proto.JobMonitor:
			monitors++
		}
	}
	k := sort.Search(len(s.failedJobs), func(k int) bool { return s.failedJobs[k].seq > workAckSeq })
	return agents, shells, monitors, len(s.failedJobs) - k
}

// WireWindow is what a client's view of the thread's work is measured
// against: the seq it was last viewed at, and the seq its failures were
// dismissed up to.
type WireWindow struct {
	LastViewedSeq int64
	WorkAckSeq    int64
}

// WireCopyWindow returns a copy of s for a client: Items windowed to maxTop
// top-level items (see windowStart), child items trimmed (see WireChildTail),
// tool Input capped, and each turn's HarnessRef swapped for Rewindable. Only
// what is kept is copied. maxTop <= 0 keeps every top-level item; the other
// trims still apply.
//
// Jobs is the work window: the live jobs, the failed subagents
// after w.WorkAckSeq, the newest WorkSinceViewed others finished after
// w.LastViewedSeq, the jobs a kept item spawned, and every ancestor of
// those. A finished shell is never sent otherwise. Only listed jobs count
// toward the window; HistoryCount is how many listed finished jobs were left
// out.
func (s *State) WireCopyWindow(maxTop int, w WireWindow) *State {
	out := s.wireBase(maxTop)
	keep := s.jobsSpawnedBy(out.Items)
	s.markWork(keep, w)
	out.Jobs = s.keptJobs(keep)
	out.HistoryCount = s.leftOut(keep)
	return out
}

// WorkJobs is the thread's work window alone, as GET …/work serves it: the
// jobs WireCopyWindow keeps apart from those the transcript spawned, and how
// many finished jobs it left out.
func (s *State) WorkJobs(lastViewedSeq, workAckSeq int64) (jobs []Job, historyCount int) {
	keep := make([]bool, len(s.Jobs))
	s.markWork(keep, WireWindow{LastViewedSeq: lastViewedSeq, WorkAckSeq: workAckSeq})
	jobs = s.keptJobs(keep)
	return jobs, s.leftOut(keep)
}

// markWork marks, by position, the listed jobs a work window holds (see
// WireCopyWindow).
func (s *State) markWork(keep []bool, w WireWindow) {
	s.indexJobs()
	for i := range s.liveJobs {
		if listed(&s.Jobs[i]) {
			keep[i] = true
		}
	}
	k := sort.Search(len(s.failedJobs), func(k int) bool { return s.failedJobs[k].seq > w.WorkAckSeq })
	for _, f := range s.failedJobs[k:] {
		keep[f.at] = true
	}
	var since []int
	for i := range s.Jobs {
		j := &s.Jobs[i]
		if listed(j) && proto.JobDone(j.Status) && j.FinishedSeq > w.LastViewedSeq &&
			!(failedAgent(j) && j.FinishedSeq > w.WorkAckSeq) {
			since = append(since, i)
		}
	}
	if len(since) > WorkSinceViewed {
		slices.SortFunc(since, func(a, b int) int { return cmp.Compare(s.Jobs[b].FinishedSeq, s.Jobs[a].FinishedSeq) })
		since = since[:WorkSinceViewed]
	}
	for _, i := range since {
		keep[i] = true
	}
}

// leftOut counts the listed finished jobs keep does not mark.
func (s *State) leftOut(keep []bool) int {
	n := 0
	for i := range s.Jobs {
		if !keep[i] && listed(&s.Jobs[i]) && proto.JobDone(s.Jobs[i].Status) {
			n++
		}
	}
	return n
}

// WorkTurn is one turn's finished jobs in a page of work history. TurnID is
// empty for jobs started with no turn open; TurnSeq is the seq the turn
// started at, when the projection knows it.
type WorkTurn struct {
	TurnID  string `json:"turnId"`
	TurnSeq int64  `json:"turnSeq,omitempty"`
	Jobs    []Job  `json:"jobs"`
}

// WorkHistory pages back through the thread's listed finished jobs, newest finish
// first: at most limit (WorkHistoryPage if limit <= 0) of those finished
// before seq `before` (0 for the newest), grouped by the turn that started
// them in order of each turn's newest job. nextBefore is the cursor for the
// next page, 0 when this one reaches the oldest. A turn can straddle two
// pages; a client merges by TurnID.
func (s *State) WorkHistory(before int64, limit int) (turns []WorkTurn, nextBefore int64) {
	if limit <= 0 {
		limit = WorkHistoryPage
	}
	var done []int
	for i := range s.Jobs {
		j := &s.Jobs[i]
		if listed(j) && proto.JobDone(j.Status) && j.FinishedSeq > 0 && (before <= 0 || j.FinishedSeq < before) {
			done = append(done, i)
		}
	}
	slices.SortFunc(done, func(a, b int) int { return cmp.Compare(s.Jobs[b].FinishedSeq, s.Jobs[a].FinishedSeq) })
	if len(done) > limit {
		done = done[:limit]
		nextBefore = s.Jobs[done[limit-1]].FinishedSeq
	}
	turns = []WorkTurn{}
	group := map[string]int{}
	for _, i := range done {
		j := s.Jobs[i]
		g, ok := group[j.TurnID]
		if !ok {
			g = len(turns)
			group[j.TurnID] = g
			turns = append(turns, WorkTurn{TurnID: j.TurnID})
		}
		turns[g].Jobs = append(turns[g].Jobs, j)
	}
	for _, t := range s.Turns {
		if g, ok := group[t.ID]; ok && t.ID != "" {
			turns[g].TurnSeq = t.StartSeq
		}
	}
	return turns, nextBefore
}

// OutputActivity is when a job's output last grew, in millis: the later of
// its LastActivityAt and its output file's modification time. A Claude
// shell writes its output to a file and nothing about that reaches the log,
// so this is the only way to tell a quiet shell from a busy one; it reads
// the file system, so it belongs where output is served, never in a fold.
func OutputActivity(j Job) int64 {
	if j.OutputFile == "" {
		return j.LastActivityAt
	}
	fi, err := os.Stat(j.OutputFile)
	if err != nil {
		return j.LastActivityAt
	}
	return max(j.LastActivityAt, fi.ModTime().UnixMilli())
}
