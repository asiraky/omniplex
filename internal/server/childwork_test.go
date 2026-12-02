package server

import (
	"context"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
)

// rowUntil reads list frames until one carries a row of id that ok accepts.
func (c *wsClient) rowUntil(id string, ok func(store.ThreadMeta) bool) store.ThreadMeta {
	c.t.Helper()
	for {
		f := c.listFrame()
		var rows []store.ThreadMeta
		switch f.Type {
		case "welcome", "threads":
			rows = f.Threads
		case "threads_delta":
			for _, op := range f.Ops {
				if op.Thread != nil {
					rows = append(rows, *op.Thread)
				}
			}
		}
		for _, row := range rows {
			if row.ID == id && ok(row) {
				return row
			}
		}
	}
}

// A parent's row counts the delegated threads that still owe it a result,
// and the count follows each child as it starts and is answered for.
func TestParentRowCountsWhatItAwaits(t *testing.T) {
	r := newOrchRig(t)
	c := dialWS(t, r.srv.Handler())
	parent, _ := r.parent()

	r.delegate(parent, "HOLD one")
	r.delegate(parent, "HOLD two")
	r.running("HOLD one")
	r.running("HOLD two")
	c.rowUntil(parent, func(m store.ThreadMeta) bool { return m.Awaiting == 2 })

	r.h.release(t, "HOLD one")
	c.rowUntil(parent, func(m store.ThreadMeta) bool { return m.Awaiting == 1 })
	if row, err := r.mgr.Row(context.Background(), parent); err != nil || row.Awaiting != 1 {
		t.Fatalf("parent row awaiting %d (%v), want 1", row.Awaiting, err)
	}
	r.h.release(t, "HOLD two")
	c.rowUntil(parent, func(m store.ThreadMeta) bool { return m.Awaiting == 0 })
}

// interrupt_child stops a delegated thread and everything under it;
// close_child acks at once and closes the tree behind it. Neither touches a
// thread nothing delegated.
func TestChildControlsCascade(t *testing.T) {
	r := newOrchRig(t)
	c := dialWS(t, r.srv.Handler())
	parent, _ := r.parent()
	child := r.delegate(parent, "HOLD child")
	grandchild := r.delegate(child, "HOLD grandchild")
	r.running("HOLD child")
	r.running("HOLD grandchild")

	var stopped struct {
		Status      string `json:"status"`
		Descendants int    `json:"descendants"`
	}
	c.ok("interrupt_child", map[string]any{"threadId": child}, &stopped)
	if stopped.Status != "stopped" || stopped.Descendants != 1 {
		t.Fatalf("interrupt_child = %+v, want stopped with 1 descendant", stopped)
	}
	for _, id := range []string{child, grandchild} {
		eventually(t, id+" stops", func() bool {
			d := r.digest(id)
			return d.Last != nil && d.Last.Done && d.Last.StopReason == proto.StopCancelled
		})
	}

	if _, errMsg := c.do("interrupt_child", map[string]any{"threadId": parent}); errMsg == "" {
		t.Fatal("interrupt_child stopped a thread nothing delegated")
	}
	if _, errMsg := c.do("close_child", map[string]any{"threadId": parent}); errMsg == "" {
		t.Fatal("close_child accepted a thread nothing delegated")
	}

	var closing struct {
		Status string `json:"status"`
	}
	c.ok("close_child", map[string]any{"threadId": child}, &closing)
	if closing.Status != "closing" {
		t.Fatalf("close_child = %+v, want closing", closing)
	}
	for _, id := range []string{child, grandchild} {
		eventually(t, id+" closes", func() bool {
			meta, err := r.st.Thread(context.Background(), id)
			return err == nil && meta.Phase == "closed"
		})
	}
	if meta, err := r.st.Thread(context.Background(), parent); err != nil || meta.Phase == "closed" {
		t.Fatalf("parent phase %q (%v), want it left open", meta.Phase, err)
	}
}

// ack_work moves the thread's ack cursor forward only, and the row with the
// recounted failures goes out without waiting on the rollup debounce.
func TestAckWorkResendsTheRowPromptly(t *testing.T) {
	r := newListRig(t, "a")
	ctx := context.Background()
	add := func(em proto.Emission) int64 {
		ev, err := r.st.Append(ctx, "a", em)
		if err != nil {
			t.Fatal(err)
		}
		return ev.Seq
	}
	for _, id := range []string{"f1", "f2"} {
		add(proto.Emit(proto.JobStarted, proto.JobPayload{JobID: id, Kind: proto.JobShell, Status: proto.JobRunning}))
	}
	first := add(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "f1", Status: proto.JobFailed}))
	add(proto.Emit(proto.JobFinished, proto.JobPayload{JobID: "f2", Status: proto.JobFailed}))
	if _, err := r.mgr.View(ctx, "a"); err != nil {
		t.Fatal(err)
	}

	c := dialWS(t, r.srv.Handler())
	c.rowUntil("a", func(m store.ThreadMeta) bool { return m.Work != nil && m.Work.F == 2 })

	sent := time.Now()
	c.ok("ack_work", map[string]any{"threadId": "a", "seq": first}, nil)
	row := c.rowUntil("a", func(m store.ThreadMeta) bool { return m.WorkAckSeq == first })
	if took := time.Since(sent); took >= thread.RollupDebounce {
		t.Fatalf("acked row took %v, want it ahead of the %v debounce", took, thread.RollupDebounce)
	}
	if row.Work == nil || row.Work.F != 1 {
		t.Fatalf("acked row work %+v, want one failure left", row.Work)
	}

	c.ok("ack_work", map[string]any{"threadId": "a", "seq": 1}, nil)
	if meta, err := r.mgr.Row(ctx, "a"); err != nil || meta.WorkAckSeq != first || meta.Work == nil || meta.Work.F != 1 {
		t.Fatalf("row after an older ack: ack %d work %+v (%v), want %d and F 1", meta.WorkAckSeq, meta.Work, err, first)
	}
}
