package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
)

// seedWorkThread writes thread w1: turn u1 starts agent a1 (left running),
// 25 shells that complete and a subagent, f1, that fails; turn u2 runs 5 more
// shells to completion. It returns the head seq and f1's finishing seq.
func seedWorkThread(t *testing.T, st *store.Store) (head, failedAt int64) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if err := st.CreateThread(ctx, store.ThreadMeta{
		ID: "w1", Cwd: t.TempDir(), Harness: "claudecode", CreatedAt: now, UpdatedAt: now, Phase: "idle",
	}); err != nil {
		t.Fatal(err)
	}
	add := func(em proto.Emission) int64 {
		ev, err := st.Append(ctx, "w1", em)
		if err != nil {
			t.Fatal(err)
		}
		head = ev.Seq
		return ev.Seq
	}
	job := func(id, kind, status string) int64 {
		add(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: id, Kind: kind, Status: proto.JobRunning}))
		return add(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: id, Status: status}))
	}
	shell := func(id, status string) int64 { return job(id, proto.JobShell, status) }
	add(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "u1", Prompt: "go"}))
	add(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: "a1", Kind: proto.JobAgent, Status: proto.JobRunning}))
	for i := 1; i <= 25; i++ {
		shell(fmt.Sprintf("s%d", i), proto.JobCompleted)
	}
	failedAt = job("f1", proto.JobAgent, proto.JobFailed)
	add(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "u1", StopReason: "end_turn"}))
	add(proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "u2", Prompt: "more"}))
	for i := 26; i <= 30; i++ {
		shell(fmt.Sprintf("s%d", i), proto.JobCompleted)
	}
	add(proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "u2", StopReason: "end_turn"}))
	return head, failedAt
}

type workReply struct {
	Jobs          []projection.Job               `json:"jobs"`
	Pending       []projection.PendingPermission `json:"pending"`
	HistoryCount  int                            `json:"historyCount"`
	LastViewedSeq int64                          `json:"lastViewedSeq"`
	WorkAckSeq    int64                          `json:"workAckSeq"`
}

func jobIDs(jobs []projection.Job) map[string]bool {
	ids := map[string]bool{}
	for _, j := range jobs {
		ids[j.ID] = true
	}
	return ids
}

// /work answers for a thread nothing has loaded, and its window narrows as
// the reader views and dismisses: unread finishes (newest 20), unacked
// failures and live jobs, with the rest counted as history.
func TestWorkWindowFollowsTheReadAndAckCursors(t *testing.T) {
	handler, _, st := testServerWithStore(t)
	head, failedAt := seedWorkThread(t, st)
	ts := httptest.NewServer(handler)
	defer ts.Close()
	url := ts.URL + "/api/threads/w1/work"
	ctx := context.Background()

	var w workReply
	if code := getJSON(t, url, &w); code != http.StatusOK {
		t.Fatalf("work on an unloaded thread: status %d", code)
	}
	ids := jobIDs(w.Jobs)
	if len(w.Jobs) != 22 || !ids["a1"] || !ids["f1"] || !ids["s30"] || !ids["s11"] || ids["s10"] {
		t.Fatalf("unread window = %v, want a1, f1 and s11..s30", ids)
	}
	if w.HistoryCount != 10 || w.Pending == nil || w.LastViewedSeq != 0 || w.WorkAckSeq != 0 {
		t.Fatalf("unread window: history %d, pending %v, cursors %d/%d; want 10, [], 0/0", w.HistoryCount, w.Pending, w.LastViewedSeq, w.WorkAckSeq)
	}

	if err := st.MarkThreadViewed(ctx, "w1", head); err != nil {
		t.Fatal(err)
	}
	w = workReply{}
	getJSON(t, url, &w)
	if ids := jobIDs(w.Jobs); len(w.Jobs) != 2 || !ids["a1"] || !ids["f1"] || w.HistoryCount != 30 || w.LastViewedSeq != head {
		t.Fatalf("viewed window = %v, history %d, viewed %d; want a1 and f1, 30, %d", ids, w.HistoryCount, w.LastViewedSeq, head)
	}

	if err := st.AckWork(ctx, "w1", failedAt); err != nil {
		t.Fatal(err)
	}
	w = workReply{}
	getJSON(t, url, &w)
	if len(w.Jobs) != 1 || w.Jobs[0].ID != "a1" || w.HistoryCount != 31 || w.WorkAckSeq != failedAt {
		t.Fatalf("acked window = %v, history %d, ack %d; want a1 alone, 31, %d", jobIDs(w.Jobs), w.HistoryCount, w.WorkAckSeq, failedAt)
	}
}

// The snapshot carries the same window: a thread read to its head sends no
// finished shell but the failure nobody dismissed.
func TestSnapshotLeavesReadFinishedShellsToHistory(t *testing.T) {
	handler, _, st := testServerWithStore(t)
	head, _ := seedWorkThread(t, st)
	if err := st.MarkThreadViewed(context.Background(), "w1", head); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(handler)
	defer ts.Close()

	var snap projection.State
	if code := getJSON(t, ts.URL+"/api/threads/w1", &snap); code != http.StatusOK {
		t.Fatalf("snapshot: status %d", code)
	}
	if ids := jobIDs(snap.Jobs); len(snap.Jobs) != 2 || !ids["a1"] || !ids["f1"] || snap.HistoryCount != 30 {
		t.Fatalf("snapshot jobs = %v, history %d; want a1 and f1, 30", ids, snap.HistoryCount)
	}
}

// /work/history pages every finished job exactly once, newest first and
// grouped by turn, and the last page carries no cursor.
func TestWorkHistoryPagesEveryFinishedJobOnce(t *testing.T) {
	handler, _, st := testServerWithStore(t)
	seedWorkThread(t, st)
	ts := httptest.NewServer(handler)
	defer ts.Close()
	base := ts.URL + "/api/threads/w1/work/history"

	type page struct {
		Turns      []projection.WorkTurn `json:"turns"`
		NextBefore int64                 `json:"nextBefore"`
	}
	var first page
	if code := getJSON(t, base+"?limit=7", &first); code != http.StatusOK {
		t.Fatalf("history: status %d", code)
	}
	if len(first.Turns) != 2 || first.Turns[0].TurnID != "u2" || len(first.Turns[0].Jobs) != 5 ||
		first.Turns[1].TurnID != "u1" || len(first.Turns[1].Jobs) != 2 || first.Turns[1].Jobs[0].ID != "f1" ||
		first.Turns[0].TurnSeq == 0 || first.NextBefore == 0 {
		t.Fatalf("first page = %+v, want u2's five shells then f1 and s25 of u1, with a cursor", first)
	}

	seen, last := map[string]bool{}, int64(1<<62)
	pages := 0
	for p, url := first, ""; ; {
		pages++
		for _, turn := range p.Turns {
			for _, j := range turn.Jobs {
				if seen[j.ID] || j.ID == "a1" || j.FinishedSeq >= last {
					t.Fatalf("page %d: job %s (finished %d) repeated, live or out of order", pages, j.ID, j.FinishedSeq)
				}
				seen[j.ID], last = true, j.FinishedSeq
			}
		}
		if p.NextBefore == 0 {
			break
		}
		url = fmt.Sprintf("%s?limit=7&before=%d", base, p.NextBefore)
		p = page{}
		if code := getJSON(t, url, &p); code != http.StatusOK {
			t.Fatalf("history page %d: status %d", pages+1, code)
		}
	}
	if len(seen) != 31 || pages != 5 {
		t.Fatalf("paged %d finished jobs over %d pages, want 31 over 5", len(seen), pages)
	}

	for _, q := range []string{"?before=-1", "?before=x", "?limit=0", "?limit=x"} {
		if code := getJSON(t, base+q, nil); code != http.StatusBadRequest {
			t.Errorf("history%s returned %d, want 400", q, code)
		}
	}
}
