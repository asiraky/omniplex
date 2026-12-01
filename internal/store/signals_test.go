package store

import (
	"context"
	"testing"

	"github.com/asiraky/omniplex/internal/proto"
)

// The thread row keeps the latest human request and the latest signal of
// each kind, so the list and the settle detector read them without opening
// the thread.
func TestAppendRecordsRequestsAndSignals(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	add := func(typ string, payload any) proto.Event {
		t.Helper()
		ev, err := s.Append(ctx, "s1", proto.Emit(typ, payload))
		if err != nil {
			t.Fatalf("append %s: %v", typ, err)
		}
		return ev
	}
	row := func() ThreadMeta {
		t.Helper()
		m, err := s.Thread(ctx, "s1")
		if err != nil {
			t.Fatal(err)
		}
		return m
	}

	human := add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginHuman})
	if m := row(); m.RequestSeq != human.Seq || m.RequestAt != human.Timestamp {
		t.Fatalf("human turn: request %d at %d, want %d at %d", m.RequestSeq, m.RequestAt, human.Seq, human.Timestamp)
	}
	add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginWakeup})
	add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t3"})
	add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q1", TurnID: "t3", Origin: proto.OriginKickoff})
	if m := row(); m.RequestSeq != human.Seq {
		t.Fatalf("a request that was not a human's moved request_seq to %d", m.RequestSeq)
	}
	injected := add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q2", TurnID: "t3", Origin: proto.OriginHuman})
	if m := row(); m.RequestSeq != injected.Seq || m.RequestAt != injected.Timestamp {
		t.Fatalf("human injection: request %d, want %d", m.RequestSeq, injected.Seq)
	}

	seqs := map[string]int64{}
	for _, kind := range []string{proto.SignalFailed, proto.SignalAsk, proto.SignalUpdate, proto.SignalDone} {
		seqs[kind] = add(proto.SignalRaised, proto.SignalPayload{Kind: kind}).Seq
	}
	add(proto.SignalRaised, proto.SignalPayload{Kind: "bogus"})
	want := func(m ThreadMeta) {
		t.Helper()
		if m.DoneSeq != seqs[proto.SignalDone] || m.AskSeq != seqs[proto.SignalAsk] ||
			m.FailSeq != seqs[proto.SignalFailed] || m.UpdateSeq != seqs[proto.SignalUpdate] {
			t.Fatalf("signal columns = done %d ask %d fail %d update %d, want %v", m.DoneSeq, m.AskSeq, m.FailSeq, m.UpdateSeq, seqs)
		}
		if m.RequestSeq != injected.Seq {
			t.Fatalf("a signal moved request_seq to %d", m.RequestSeq)
		}
	}
	want(row())
	list, err := s.ListThreads(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("list: %v %+v", err, list)
	}
	want(list[0])

	// A later signal of one kind moves only its own column.
	seqs[proto.SignalAsk] = add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalAsk, Text: "Ship it?"}).Seq
	want(row())
}

// A signal marks what is already in the log: a reader at the head stays
// read, and one behind stays behind.
func TestSignalIsNotNews(t *testing.T) {
	s := openTestStore(t)
	ctx := context.Background()
	mustCreateThread(t, s, "s1")
	add := func(typ string, payload any) {
		t.Helper()
		if _, err := s.Append(ctx, "s1", proto.Emit(typ, payload)); err != nil {
			t.Fatal(err)
		}
	}
	add(proto.MessageChunk, map[string]any{"delta": "hi"})
	if err := s.MarkThreadViewed(ctx, "s1", 1); err != nil {
		t.Fatal(err)
	}
	add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalDone})
	if m, _ := s.Thread(ctx, "s1"); m.HeadSeq != 2 || m.LastViewedSeq != 2 {
		t.Fatalf("read thread after a signal: head %d, viewed %d; want both 2", m.HeadSeq, m.LastViewedSeq)
	}

	add(proto.MessageChunk, map[string]any{"delta": "more"})
	add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalUpdate})
	if m, _ := s.Thread(ctx, "s1"); m.LastViewedSeq != 2 {
		t.Fatalf("unread thread after a signal: viewed %d, want 2", m.LastViewedSeq)
	}
}
