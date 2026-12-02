package projection

import (
	"testing"

	"github.com/asiraky/omniplex/internal/proto"
)

func originState() *State {
	s := New("s")
	call := func(id, parent, text string) Item {
		it := Item{ID: id, Kind: ItemTool, ParentID: parent}
		if text != "" {
			it.Content = []proto.ToolContent{{Type: "text", Text: text}}
		}
		return it
	}
	s.Items = []Item{
		msg("quote", "agent", "text", "Started delegated thread child"),
		call("task", "", ""),
		call("inner", "task", ""),
		call("deep", "inner", "Started delegated thread nested on claude."),
		call("longer", "", "Started delegated thread child-2 on claude."),
		call("delegate", "", "Started delegated thread child on claude."),
		call("lost", "gone", ""),
	}
	s.Jobs = []Job{
		{ID: "agent", ToolCallID: "task"},
		{ID: "sub", ToolCallID: "inner", ParentJobID: "agent"},
		{ID: "orphan", ToolCallID: "lost", ParentJobID: "agent"},
		{ID: "callless"},
		{ID: "loopA", ParentJobID: "loopB"},
		{ID: "loopB", ParentJobID: "loopA"},
		{ID: "rewound", ToolCallID: "not-here"},
	}
	s.reindex()
	return s
}

func TestJobOriginIsTheRowThatShowsIt(t *testing.T) {
	s := originState()
	for id, want := range map[string]Match{
		"agent":  {ID: "task", Index: 1},
		"sub":    {ID: "task", Index: 1}, // a subagent's own job: its call is not a row
		"orphan": {ID: "task", Index: 1}, // its call's parent is gone: the job's parent stands in
	} {
		if got, ok := s.JobOrigin(id); !ok || got != want {
			t.Errorf("JobOrigin(%s) = %+v %v, want %+v", id, got, ok, want)
		}
	}
	for _, id := range []string{"callless", "loopA", "rewound", "ghost", ""} {
		if got, ok := s.JobOrigin(id); ok {
			t.Errorf("JobOrigin(%q) = %+v, want none", id, got)
		}
	}
}

func TestThreadOriginIsItsDelegateCall(t *testing.T) {
	s := originState()
	// Not the prose that quotes it, nor the call whose id only starts alike.
	if got, ok := s.ThreadOrigin("child"); !ok || got != (Match{ID: "delegate", Index: 5}) {
		t.Errorf("ThreadOrigin(child) = %+v %v", got, ok)
	}
	if got, ok := s.ThreadOrigin("nested"); !ok || got != (Match{ID: "task", Index: 1}) {
		t.Errorf("ThreadOrigin(nested) = %+v %v, want the subagent's row", got, ok)
	}
	for _, id := range []string{"ghost", ""} {
		if got, ok := s.ThreadOrigin(id); ok {
			t.Errorf("ThreadOrigin(%q) = %+v, want none", id, got)
		}
	}
}
