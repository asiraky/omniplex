package projection

import (
	"cmp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/asiraky/omniplex/internal/proto"
)

// TurnSignals is what a turn that has just finished raises, in the order to
// append them. The end of a turn is not news by itself: a failure is, once
// per episode; a closing question to the person is, once per distinct
// question; and a final message from a turn the thread started itself that
// says something new is a quiet update. A turn the person started owes them
// a done instead, so its final is no update. Done is not decided here: it
// waits for the whole request to settle, which is more than one turn can see.
//
// delegated is a thread a parent delegated to. Its prose goes to the parent,
// so a question in it is the parent's to answer, not the person's. So is a
// failure: the parent is woken with it and decides what to do. Only a turn
// the person started there themselves failed them.
func TurnSignals(s *State, turnID string, delegated bool) []proto.SignalPayload {
	i := s.TurnIndex(turnID)
	if i < 0 || !s.Turns[i].Done {
		return nil
	}
	t := s.Turns[i]
	switch t.StopReason {
	case proto.StopCancelled:
		// Somebody stopped it, so somebody already knows.
		return nil
	case proto.StopError:
		if s.Failing || !failsPerson(&t, delegated) {
			return nil
		}
		return []proto.SignalPayload{{Kind: proto.SignalFailed, Text: t.Error}}
	}
	text := s.FinalText(turnID)
	if text == "" {
		return nil
	}
	var out []proto.SignalPayload
	if !delegated {
		if q := openQuestion(text); q != "" && !slices.Contains(s.Asked, q) {
			out = append(out, proto.SignalPayload{Kind: proto.SignalAsk, Text: q})
		}
	}
	if t.Origin != proto.OriginHuman && !noOp(text, s.previousFinal(i)) {
		out = append(out, proto.SignalPayload{Kind: proto.SignalUpdate})
	}
	return out
}

// failsPerson reports whether t failed the person rather than a parent.
func failsPerson(t *Turn, delegated bool) bool {
	return t.Done && t.StopReason == proto.StopError && (!delegated || t.Origin == proto.OriginHuman)
}

// FailureOwed reports whether the thread is in a failure episode the person
// has to know about, by the rule TurnSignals raises them by. A server checks a
// stored failure against it when it starts: one raised under older rules may
// have been a parent's to deal with.
func (s *State) FailureOwed(delegated bool) bool {
	if !s.Failing {
		return false
	}
	for i := len(s.Turns) - 1; i >= 0; i-- {
		t := &s.Turns[i]
		if failsPerson(t, delegated) {
			return true
		}
		if t.Done && t.StopReason != proto.StopCancelled && t.StopReason != proto.StopError {
			break
		}
	}
	return false
}

// previousFinal is the final message of the latest turn before Turns[i] that
// left one: what the reader last saw from the thread. A turn that ended with
// nothing to say (an error, an interrupt) is skipped, so a loop repeating
// itself across a failed tick still reads as repeating.
func (s *State) previousFinal(i int) string {
	earlier := make(map[string]bool, i)
	for _, t := range s.Turns[:i] {
		if t.Done {
			earlier[t.ID] = true
		}
	}
	for j := len(s.Items) - 1; j >= 0; j-- {
		if it := &s.Items[j]; earlier[it.TurnID] && isFinalMessage(it) {
			return it.Text
		}
	}
	return ""
}

// maxAsked is how many questions State.Asked remembers.
const maxAsked = 16

// maxAsk caps an ask signal's text, in runes. It is a toast and a push body,
// not the transcript.
const maxAsk = 500

// openQuestion is the closing paragraph of a final message when it is a
// question, and "" otherwise. Only the last paragraph counts: a question
// mid-message that the agent went on to answer itself is not left open.
// Markdown emphasis and closing quotes or brackets after the question mark
// do not hide it.
func openQuestion(text string) string {
	para := lastParagraph(text)
	if !strings.HasSuffix(strings.TrimRight(para, "*_`)\"'”’"), "?") {
		return ""
	}
	// The question is at the end, so a long paragraph keeps its tail.
	if r := []rune(para); len(r) > maxAsk {
		para = "…" + strings.TrimSpace(string(r[len(r)-maxAsk+1:]))
	}
	return para
}

// lastParagraph is the last run of non-blank lines in text, trimmed.
func lastParagraph(text string) string {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	end := len(lines)
	for end > 0 && strings.TrimSpace(lines[end-1]) == "" {
		end--
	}
	start := end
	for start > 0 && strings.TrimSpace(lines[start-1]) != "" {
		start--
	}
	return strings.TrimSpace(strings.Join(lines[start:end], "\n"))
}

// noOpPrefixes open the replies a loop gives when a tick found nothing. They
// only count on a short message: a long one that starts "Still" is usually
// reporting something.
var noOpPrefixes = []string{
	"no change", "nothing new", "nothing to report", "nothing to do", "no new",
	"no update", "unchanged", "still ", "all quiet", "waiting",
}

// maxNoOp is the longest message, in runes, a no-op prefix can excuse.
const maxNoOp = 160

// noOp reports whether a final message says nothing worth an update: empty
// once normalised, the same as the turn before's, or a short "no change".
// No model judges this; a rule that misses some no-ops beats one nobody can
// predict.
func noOp(text, previous string) bool {
	n := normalise(text)
	if n == "" || n == normalise(previous) {
		return true
	}
	if utf8.RuneCountInString(n) > maxNoOp {
		return false
	}
	for _, p := range noOpPrefixes {
		if strings.HasPrefix(n, p) {
			return true
		}
	}
	return false
}

// normalise folds case and whitespace, and trims the punctuation and markdown
// around a message, so "**No change.**" and "no change" compare equal.
func normalise(text string) string {
	n := strings.ToLower(strings.Join(strings.Fields(text), " "))
	trim := func(r rune) bool { return unicode.IsPunct(r) || unicode.IsSymbol(r) || unicode.IsSpace(r) }
	return strings.TrimRightFunc(strings.TrimLeftFunc(n, trim), trim)
}

// ShellHold is how long a background shell or monitor started for a request
// holds off its done signal. One the harness will wake on settles well inside
// it; a dev server or a log watcher never ends, and must not keep the request
// open forever. The same bound holds a delegated thread's result
// (HoldResult). A var only so tests can shorten it.
var ShellHold = 30 * time.Minute

// WakeGrace is how long a job started for a request holds off its done
// after it finishes. The harness wakes the agent on a finished job, but the
// wake turn only opens once its output starts to stream; until then the
// thread looks idle with nothing running, and the done would beat the turn
// that wraps the request up.
const WakeGrace = 20 * time.Second

// JobHold reports whether jobs started for a request still hold off its done
// signal. since is the request's RequestAt: jobs from before it belong to an
// earlier request and never hold a later one. A live subagent holds with no
// end (until 0). Live shells and monitors hold only until ShellHold after
// they started, and a finished subagent, shell or monitor until WakeGrace
// after it finished; when those are all that holds, until is the latest of
// the deadlines, in ms, after which the request can settle. now is passed in
// so the fold stays free of the wall clock.
func JobHold(s *State, since, now int64) (hold bool, until int64) {
	for _, j := range s.Jobs {
		if j.StartedAt < since {
			continue
		}
		var d int64
		switch {
		case !holds(j.Kind):
			continue
		case proto.JobDone(j.Status):
			if j.FinishedAt == 0 {
				continue
			}
			d = j.FinishedAt + WakeGrace.Milliseconds()
		case j.Kind == proto.JobAgent:
			return true, 0
		default:
			d = j.StartedAt + ShellHold.Milliseconds()
		}
		if d > now && d > until {
			until = d
		}
	}
	return until > 0, until
}

// outlivedAt is the end of the first of turns to end after a job started,
// the turn the job outlived; ended when none did, as for a job started
// between turns.
func outlivedAt(turns []Turn, started, ended int64) int64 {
	for _, t := range turns {
		if t.Done && t.FinishedAt >= started {
			return t.FinishedAt
		}
	}
	return ended
}

// lastAsked is the index of the latest turn someone asked for: a person, a
// parent or a schedule. A turn the harness or Omniplex started to carry on
// (a background task's result, a wakeup, a recovery, a child's news) is
// still the request before it. 0 when every turn carried on.
func lastAsked(turns []Turn) int {
	for i := len(turns) - 1; i >= 0; i-- {
		switch turns[i].Origin {
		case proto.OriginWakeup, proto.OriginTask, proto.OriginChildResult, proto.OriginRecovery:
		default:
			return i
		}
	}
	return 0
}

// holds reports a kind of job that holds a request's done or a delegated
// thread's result: one the agent set going and may come back to.
func holds(kind string) bool {
	return kind == proto.JobAgent || kind == proto.JobShell || kind == proto.JobMonitor
}

// ResultHold is what keeps a thread whose turn has ended from having its
// result reported: background tasks the agent set going, which the harness
// will come back to it with. Live names the tasks still running, oldest
// first, whether or not they still hold: once the hold runs out the result
// goes without them, and says what was left running.
type ResultHold struct {
	Live []string
	// Until is when the hold runs out, in ms; 0 when nothing holds.
	Until int64
}

// Held reports whether the result is still held.
func (h ResultHold) Held() bool { return h.Until > 0 }

// Lapsed reports a hold that ran out with tasks still live: the result goes
// without them.
func (h ResultHold) Lapsed() bool { return len(h.Live) > 0 && !h.Held() }

// HoldResult reports what holds a thread's result, owed from turn since on,
// after its latest turn ended. A since below 0 is the latest request: the
// last turn someone asked for, with the turns the thread went on with by
// itself after it. A shell, monitor or subagent started since that turn
// and still running holds it until ShellHold after the first turn it
// outlived ended: turns that come and go while it runs, a wakeup or a
// scheduled prompt, do not start the bound again. A job that finished after
// the latest turn ended holds it WakeGrace more, for the turn the harness
// opens on it to start. A turn that ends with nothing out lets it go. now is passed in so the fold stays free of the wall clock.
// Nothing holds while a turn runs or before the first: the turn is the
// caller's to judge.
func HoldResult(s *State, since int, now int64) ResultHold {
	n := len(s.Turns)
	if n == 0 || !s.Turns[n-1].Done {
		return ResultHold{}
	}
	if since < 0 {
		since = lastAsked(s.Turns)
	}
	since = min(since, n-1)
	from := s.Turns[since].StartedAt
	began, ended := s.Turns[n-1].StartedAt, s.Turns[n-1].FinishedAt
	var h ResultHold
	for _, j := range s.Jobs {
		if j.StartedAt < from || j.Hidden || !holds(j.Kind) {
			continue
		}
		var d int64
		if proto.JobDone(j.Status) {
			// The latest turn opened on it, or after it: a turn can start and
			// end in the millisecond its job finished.
			if j.FinishedAt < ended || j.FinishedAt <= began {
				continue
			}
			d = j.FinishedAt + WakeGrace.Milliseconds()
		} else {
			h.Live = append(h.Live, cmp.Or(j.Name, j.Kind))
			d = outlivedAt(s.Turns[since:], j.StartedAt, ended) + ShellHold.Milliseconds()
		}
		if d > now && d > h.Until {
			h.Until = d
		}
	}
	return h
}
