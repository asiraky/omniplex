package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/store"
)

type pendingReply struct {
	PendingPermissions  []projection.PendingPermission  `json:"pendingPermissions"`
	PendingElicitations []projection.PendingElicitation `json:"pendingElicitations"`
}

func TestPendingRouteListsWhatALiveThreadWaitsOn(t *testing.T) {
	r := newOrchRig(t)
	ts := httptest.NewServer(r.srv.Handler()) // loopback is trusted
	defer ts.Close()
	parent, _ := r.parent()
	perm := r.delegate(parent, "PERM deploy")
	ask := r.delegate(parent, "ASK colour")
	eventually(t, "both children wait on the user", func() bool {
		return len(r.digest(perm).Approvals) == 1 && len(r.digest(ask).Questions) == 1
	})
	actor, ok := r.mgr.Peek(ask)
	if !ok {
		t.Fatal("the asking child is not live")
	}
	if err := actor.RaiseCard(context.Background(), "card-1", "Save a prompt edit?", json.RawMessage(`{"kind":"prompt"}`)); err != nil {
		t.Fatal(err)
	}

	var got pendingReply
	if code := getJSON(t, ts.URL+"/api/threads/"+perm+"/pending", &got); code != http.StatusOK {
		t.Fatalf("pending: status %d", code)
	}
	if len(got.PendingPermissions) != 1 || got.PendingPermissions[0].Title != "rm -rf build" || got.PendingPermissions[0].ToolName != "Bash" {
		t.Fatalf("permissions = %+v, want the Bash request", got.PendingPermissions)
	}
	if got.PendingElicitations == nil || len(got.PendingElicitations) != 0 {
		t.Fatalf("elicitations = %#v, want an empty list", got.PendingElicitations)
	}

	got = pendingReply{}
	if code := getJSON(t, ts.URL+"/api/threads/"+ask+"/pending", &got); code != http.StatusOK {
		t.Fatalf("pending: status %d", code)
	}
	if len(got.PendingElicitations) != 1 || got.PendingElicitations[0].Prompt != "Which colour?" || len(got.PendingElicitations[0].Schema) == 0 {
		t.Fatalf("elicitations = %+v, want the question and not the card", got.PendingElicitations)
	}
	if got.PendingPermissions == nil || len(got.PendingPermissions) != 0 {
		t.Fatalf("permissions = %#v, want an empty list", got.PendingPermissions)
	}
}

func TestPendingRouteIsEmptyForAThreadThatIsNotRunning(t *testing.T) {
	r := newOrchRig(t)
	ts := httptest.NewServer(r.srv.Handler())
	defer ts.Close()
	now := time.Now().UnixMilli()
	if err := r.st.CreateThread(context.Background(), store.ThreadMeta{ID: "asleep", Cwd: t.TempDir(), Harness: "orch", Phase: "idle", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}

	for _, id := range []string{"asleep", "ghost"} {
		res, err := http.Get(ts.URL + "/api/threads/" + id + "/pending")
		if err != nil {
			t.Fatal(err)
		}
		var raw map[string]json.RawMessage
		err = json.NewDecoder(res.Body).Decode(&raw)
		res.Body.Close()
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d, %v", id, res.StatusCode, err)
		}
		for _, k := range []string{"pendingPermissions", "pendingElicitations"} {
			if string(raw[k]) != "[]" {
				t.Errorf("%s: %s = %s, want []", id, k, raw[k])
			}
		}
	}
	if _, live := r.mgr.Peek("asleep"); live {
		t.Fatal("asking for its pending requests started the thread")
	}
}
