package store

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/proto"
)

// HasEvent answers per thread and per type, for a thread on disk and a
// private one alike.
func TestHasEventFindsOnlyThatThreadsEventsOfThatType(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "h.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	priv := ephemeral.NewID()
	for _, id := range []string{"a", "b", priv} {
		createThread(t, s, id)
	}
	for _, id := range []string{"a", priv} {
		if _, err := s.Append(ctx, id, proto.Emission{Type: "x.y", Payload: map[string]string{}}); err != nil {
			t.Fatalf("append %s: %v", id, err)
		}
	}
	for _, tc := range []struct {
		id, typ string
		want    bool
	}{
		{"a", "x.y", true},
		{"a", "x.z", false},
		{"b", "x.y", false},
		{priv, "x.y", true},
		{priv, "x.z", false},
	} {
		got, err := s.HasEvent(ctx, tc.id, tc.typ)
		if err != nil || got != tc.want {
			t.Errorf("HasEvent(%s, %s) = %v, %v; want %v", tc.id, tc.typ, got, err, tc.want)
		}
	}
}
