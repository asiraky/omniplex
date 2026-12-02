// "Show in chat": which row of the timeline started a piece of work. The
// client holds only the timeline's tail, so it asks for the position and pages
// to it, as find in thread does with a match.
package projection

import (
	"strings"

	"github.com/asiraky/omniplex/internal/proto"
)

// JobOrigin is the top-level item a job's card hangs off: the call that
// started it, or for a job a subagent started, the call that started the
// outermost subagent. False when the timeline holds no such call (the job
// named none, or it went with a rewind).
func (s *State) JobOrigin(jobID string) (Match, bool) {
	s.indexJobs()
	for i := range s.Jobs {
		if s.Jobs[i].ID != jobID {
			continue
		}
		// Up the jobs as well as the items: a job whose own call is not here
		// is still shown under the subagent that started it. Bounded, as a
		// harness could name a job its own ancestor.
		at := i
		for range len(s.Jobs) {
			if m, ok := s.topItem(s.Jobs[at].ToolCallID); ok {
				return m, true
			}
			parent := s.Jobs[at].ParentJobID
			if parent == "" {
				break
			}
			found := false
			for k := range s.Jobs {
				if s.Jobs[k].ID == parent {
					at, found = k, true
					break
				}
			}
			if !found {
				break
			}
		}
		return Match{}, false
	}
	return Match{}, false
}

// ThreadOrigin is the top-level item whose delegate_task call started thread
// id, read off the call's result as the client's delegatedId does.
func (s *State) ThreadOrigin(id string) (Match, bool) {
	if id == "" {
		return Match{}, false
	}
	needle := "Started delegated thread " + id
	for i := range s.Items {
		if s.Items[i].Kind != ItemTool {
			continue
		}
		for _, c := range s.Items[i].Content {
			if startsThread(c, needle) {
				return s.topItem(s.Items[i].ID)
			}
		}
	}
	return Match{}, false
}

func startsThread(c proto.ToolContent, needle string) bool {
	rest := c.Text
	for {
		_, after, ok := strings.Cut(rest, needle)
		if !ok {
			return false
		}
		// Not the start of a longer id.
		if after == "" || !strings.ContainsRune(idRunes, rune(after[0])) {
			return true
		}
		rest = after
	}
}

const idRunes = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"

// topItem is item id's outermost ancestor and where it sits.
func (s *State) topItem(id string) (Match, bool) {
	if id == "" {
		return Match{}, false
	}
	if s.itemIndex == nil {
		s.reindex()
	}
	i, ok := s.itemIndex[id]
	if !ok {
		return Match{}, false
	}
	for s.Items[i].ParentID != "" {
		p, ok := s.itemIndex[s.Items[i].ParentID]
		// A parent always precedes its children.
		if !ok || p >= i {
			return Match{}, false
		}
		i = p
	}
	return Match{ID: s.Items[i].ID, Index: i}, true
}
