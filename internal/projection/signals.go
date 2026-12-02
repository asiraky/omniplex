package projection

import (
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
// so a question in it is the parent's to answer, not the person's.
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
		if s.Failing {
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
// open forever.
const ShellHold = 30 * time.Minute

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
		case j.Kind != proto.JobAgent && j.Kind != proto.JobShell && j.Kind != proto.JobMonitor:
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
