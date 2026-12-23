package store

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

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
	if m := row(); m.RequestSeq != injected.Seq || m.RequestAt != human.Timestamp {
		t.Fatalf("human injection: request %d at %d, want %d at the owed request's %d", m.RequestSeq, m.RequestAt, injected.Seq, human.Timestamp)
	}

	seqs := map[proto.SignalKind]int64{}
	for _, kind := range []proto.SignalKind{proto.SignalFailed, proto.SignalAsk, proto.SignalUpdate, proto.SignalDone} {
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

// signalRig appends to one thread and reads its row back. Each append waits
// for the clock to move past the last, so timestamps tell events apart.
type signalRig struct {
	t    *testing.T
	s    *Store
	last int64
}

func newSignalRig(t *testing.T) *signalRig {
	s := openTestStore(t)
	mustCreateThread(t, s, "s1")
	return &signalRig{t: t, s: s}
}

func (r *signalRig) add(typ string, payload any) proto.Event {
	r.t.Helper()
	for proto.NowMillis() <= r.last {
		time.Sleep(time.Millisecond)
	}
	ev, err := r.s.Append(context.Background(), "s1", proto.Emit(typ, payload))
	if err != nil {
		r.t.Fatalf("append %s: %v", typ, err)
	}
	r.last = ev.Timestamp
	return ev
}

func (r *signalRig) row() ThreadMeta {
	r.t.Helper()
	m, err := r.s.Thread(context.Background(), "s1")
	if err != nil {
		r.t.Fatal(err)
	}
	return m
}

// The row keeps what the latest notify said, so a toast can say it: a later
// notify replaces it, the person sending anything clears it, a long one is
// clipped, and other signals, a prose question among them, leave it be.
func TestTheRowKeepsTheLatestNotifysText(t *testing.T) {
	r := newSignalRig(t)
	notify := func(text string) {
		t.Helper()
		r.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalAsk, Text: text, Notify: true})
	}
	want := func(step, text string) {
		t.Helper()
		if got := r.row().NotifyText; got != text {
			t.Fatalf("%s: row notify text = %q, want %q", step, got, text)
		}
		list, err := r.s.ListThreads(context.Background())
		if err != nil || len(list) != 1 {
			t.Fatalf("%s: list: %v %+v", step, err, list)
		}
		if got := list[0].NotifyText; got != text {
			t.Fatalf("%s: listed notify text = %q, want %q", step, got, text)
		}
	}

	notify("  Ship it?\n")
	want("first notify", "Ship it?")
	notify("Which branch?")
	want("later notify", "Which branch?")
	for _, kind := range []proto.SignalKind{proto.SignalDone, proto.SignalUpdate, proto.SignalFailed, proto.SignalStopped} {
		r.add(proto.SignalRaised, proto.SignalPayload{Kind: kind, Text: "not a question"})
	}
	want("other signals", "Which branch?")
	r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginScheduled})
	want("a turn nobody asked for", "Which branch?")
	r.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalAsk, Text: "So, which one shall I take?"})
	want("prose question after it", "Which branch?")
	r.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q1", TurnID: "t1", Origin: proto.OriginHuman})
	want("the person answering", "")
	r.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalAsk, Text: "So, which one shall I take?"})
	want("prose question on its own", "")

	notify(strings.Repeat("é", notifyTextLimit))
	want("notify at the limit", strings.Repeat("é", notifyTextLimit))
	notify(strings.Repeat("é", notifyTextLimit+1))
	clipped := r.row().NotifyText
	if n := utf8.RuneCountInString(clipped); n != notifyTextLimit || !strings.HasSuffix(clipped, "…") ||
		!strings.HasPrefix(clipped, strings.Repeat("é", notifyTextLimit-1)) {
		t.Fatalf("over-long notify kept %d runes: %q; want %d ending in an ellipsis", n, clipped, notifyTextLimit)
	}
}

// A request made while one is still owed carries it on: request_at keeps the
// owed request's start while request_seq moves. Once a done pays it off, the
// next request starts afresh.
func TestARequestWhileOneIsOwedKeepsItsStartInTheRow(t *testing.T) {
	r := newSignalRig(t)
	first := r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginHuman})
	inj := r.add(proto.PromptInjected, proto.PromptInjectedPayload{QueueID: "q", TurnID: "t1", Origin: proto.OriginHuman})
	if m := r.row(); m.RequestSeq != inj.Seq || m.RequestAt != first.Timestamp {
		t.Fatalf("prompt read mid-request: request %d at %d, want %d at %d", m.RequestSeq, m.RequestAt, inj.Seq, first.Timestamp)
	}
	next := r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginHuman})
	if m := r.row(); m.RequestSeq != next.Seq || m.RequestAt != first.Timestamp {
		t.Fatalf("turn while owed: request %d at %d, want %d at %d", m.RequestSeq, m.RequestAt, next.Seq, first.Timestamp)
	}

	r.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalDone})
	fresh := r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t3", Origin: proto.OriginHuman})
	if m := r.row(); m.RequestSeq != fresh.Seq || m.RequestAt != fresh.Timestamp {
		t.Fatalf("request after done: request %d at %d, want %d at %d", m.RequestSeq, m.RequestAt, fresh.Seq, fresh.Timestamp)
	}
}

// A request the person stopped owes nothing, raises no other signal column,
// and the next request starts afresh.
func TestAStoppedRequestClearsTheRowsRequest(t *testing.T) {
	r := newSignalRig(t)
	r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t1", Origin: proto.OriginHuman})
	r.add(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalStopped})
	if m := r.row(); m.RequestSeq != 0 || m.DoneSeq != 0 || m.AskSeq != 0 || m.FailSeq != 0 || m.UpdateSeq != 0 {
		t.Fatalf("after stopped: request %d, done %d ask %d fail %d update %d; want all 0", m.RequestSeq, m.DoneSeq, m.AskSeq, m.FailSeq, m.UpdateSeq)
	}
	next := r.add(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2", Origin: proto.OriginHuman})
	if m := r.row(); m.RequestSeq != next.Seq || m.RequestAt != next.Timestamp {
		t.Fatalf("request after a stop: request %d at %d, want %d at %d", m.RequestSeq, m.RequestAt, next.Seq, next.Timestamp)
	}
}

// A failure stays on the row while the thread is failing and goes once it is
// not: a turn that ended well, or the failed turn rewound away. An interrupt
// and another failure leave it.
func TestTheRowsFailureGoesOnceTheThreadIsPastIt(t *testing.T) {
	finished := func(stop string) proto.Emission {
		return proto.Emit(proto.TurnFinished, proto.TurnFinishedPayload{TurnID: "t2", StopReason: stop})
	}
	for name, tc := range map[string]struct {
		next proto.Emission
		kept bool
	}{
		"a turn ended well":   {finished(proto.StopEndTurn), false},
		"a turn ran long":     {finished(proto.StopMaxTokens), false},
		"a turn was stopped":  {finished(proto.StopCancelled), true},
		"a turn failed again": {finished(proto.StopError), true},
		"a turn started":      {proto.Emit(proto.TurnStarted, proto.TurnStartedPayload{TurnID: "t2"}), true},
		"it was rewound":      {proto.Emit(proto.ThreadRewound, proto.ThreadRewoundPayload{TurnID: "t1"}), false},
	} {
		t.Run(name, func(t *testing.T) {
			s := openTestStore(t)
			ctx := context.Background()
			mustCreateThread(t, s, "s1")
			fail, err := s.Append(ctx, "s1", proto.Emit(proto.SignalRaised, proto.SignalPayload{Kind: proto.SignalFailed}))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Append(ctx, "s1", tc.next); err != nil {
				t.Fatal(err)
			}
			want := int64(0)
			if tc.kept {
				want = fail.Seq
			}
			if m, err := s.Thread(ctx, "s1"); err != nil || m.FailSeq != want {
				t.Fatalf("fail seq = %d (%v), want %d", m.FailSeq, err, want)
			}
		})
	}
}
