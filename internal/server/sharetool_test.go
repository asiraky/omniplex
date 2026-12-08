package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/publicshare"
	"github.com/asiraky/omniplex/internal/publicshare/sharetest"
	"github.com/asiraky/omniplex/internal/store"
)

// shareRig is a thread with artefacts, its agent's tools, and, when
// connected, a share host.
type shareRig struct {
	*toolRig
	arts   *artefact.Store
	host   *sharetest.Host
	thread string
	dir    string
}

func newShareRig(t *testing.T, connected bool) *shareRig {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "share.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &scheduleBrowserAdapter{}
	mgr := newManager(st, t.Logf, fa)
	t.Cleanup(mgr.Shutdown)
	arts := artefact.New(filepath.Join(t.TempDir(), "artefacts"))
	mgr.SetArtefacts(arts)
	cfg := filepath.Join(t.TempDir(), "public-share.json")
	var host *sharetest.Host
	if connected {
		host = sharetest.New(t)
		if err := publicshare.Save(cfg, host.Config()); err != nil {
			t.Fatal(err)
		}
	}
	signer := artefact.NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	srv := New(Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort), Artefacts: arts, ArtefactSigner: signer, PublicShareConfig: cfg})
	t.Cleanup(srv.Close)
	h := srv.Handler()
	remote := httptest.NewServer(asRemote(h))
	t.Cleanup(remote.Close)
	a, err := mgr.Create(context.Background(), fa.ID(), "", dir, "test-model", "default")
	if err != nil {
		t.Fatal(err)
	}
	return &shareRig{
		toolRig: &toolRig{t: t, st: st, mgr: mgr, srv: srv, signer: signer, remote: remote, ws: dialWS(t, h)},
		arts:    arts, host: host, thread: a.ID, dir: dir,
	}
}

func (r *shareRig) write(name, body string) string {
	r.t.Helper()
	p := filepath.Join(r.dir, name)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		r.t.Fatal(err)
	}
	return p
}

// public is the artefact's public link id, "" when it has none.
func (r *shareRig) public(artefactID string) string {
	sh, err := r.arts.Share(r.thread, artefactID)
	if err != nil || sh.Public == nil {
		return ""
	}
	return sh.Public.ID
}

func TestShareFileRefusesWhenPublicSharingIsNotSetUp(t *testing.T) {
	r := newShareRig(t, false)
	p := r.write("report.html", "<h1>Q3</h1>")

	got := r.call(r.thread, "share_file", map[string]any{"path": p})
	if got.code != http.StatusConflict || !strings.Contains(got.err, "Settings → Public sharing") || !strings.Contains(got.err, "tailnet") {
		t.Fatalf("reply %+v", got)
	}
	if cs := r.cards(r.thread); len(cs) != 0 {
		t.Fatalf("a card was raised: %+v", cs)
	}
}

func TestShareFilePublishesOnlyOnceTheUserApproves(t *testing.T) {
	r := newShareRig(t, true)
	p := r.write("report.html", "<h1>Q3</h1>")

	// Declined: nothing reaches the host.
	pending := r.start(context.Background(), r.thread, "share_file", map[string]any{"path": p})
	el, card := r.waitCard(r.thread, 1)
	if card.Share == nil || card.Share.Name != "report.html" || card.Share.Path != p || card.Share.Updates {
		t.Fatalf("card %+v", card.Share)
	}
	// Not shown before, so it was shown for the user to open.
	actor, err := r.mgr.View(context.Background(), r.thread)
	if err != nil {
		t.Fatal(err)
	}
	if shown, err := actor.Artefact(context.Background(), card.Share.ArtefactID); err != nil || shown.Path != p {
		t.Fatalf("artefact %+v, %v", shown, err)
	}
	if out, errMsg := r.resolve(r.thread, el.RequestID, "decline", nil); errMsg != "" || out.URL != "" {
		t.Fatalf("decline: %+v %s", out, errMsg)
	}
	if got := wait(t, pending); got.code != http.StatusOK || !strings.Contains(got.text, "declined") {
		t.Fatalf("reply %+v", got)
	}
	if keys := r.host.Keys(); len(keys) != 0 {
		t.Fatalf("published on decline: %v", keys)
	}

	// Accepted: the host has the file and the agent has the link.
	pending = r.start(context.Background(), r.thread, "share_file", map[string]any{"path": p})
	el, card = r.waitCard(r.thread, 1)
	out, errMsg := r.resolve(r.thread, el.RequestID, "accept", nil)
	if errMsg != "" {
		t.Fatal(errMsg)
	}
	id := r.public(card.Share.ArtefactID)
	if id == "" || out.URL != r.host.URL+"/"+id+"/" || out.ExpiresAt == 0 {
		t.Fatalf("outcome %+v, public id %q", out, id)
	}
	if files := r.host.Files(id); !strings.Contains(files["report.html"], "<h1>Q3</h1>") {
		t.Fatalf("host has %v", files)
	}
	if got := wait(t, pending); got.code != http.StatusOK || !strings.Contains(got.text, out.URL) {
		t.Fatalf("reply %+v", got)
	}

	// Again: the card says it updates the live link, which keeps its URL.
	r.write("report.html", "<h1>Q3, revised</h1>")
	pending = r.start(context.Background(), r.thread, "share_file", map[string]any{"path": p})
	el, card = r.waitCard(r.thread, 1)
	if !card.Share.Updates {
		t.Fatalf("card %+v", card.Share)
	}
	again, errMsg := r.resolve(r.thread, el.RequestID, "accept", nil)
	if errMsg != "" || again.URL != out.URL {
		t.Fatalf("update: %+v %s", again, errMsg)
	}
	wait(t, pending)
	if files := r.host.Files(id); !strings.Contains(files["report.html"], "revised") {
		t.Fatalf("host has %v", files)
	}
}

func TestShareFileStopTakesTheLinkDownWithoutACard(t *testing.T) {
	r := newShareRig(t, true)
	p := r.write("report.html", "<h1>Q3</h1>")

	// Nothing shown or shared yet: nothing to stop.
	if got := r.call(r.thread, "share_file", map[string]any{"path": p, "stop": true}); got.code != http.StatusNotFound {
		t.Fatalf("reply %+v", got)
	}

	pending := r.start(context.Background(), r.thread, "share_file", map[string]any{"path": p})
	el, card := r.waitCard(r.thread, 1)
	if _, errMsg := r.resolve(r.thread, el.RequestID, "accept", nil); errMsg != "" {
		t.Fatal(errMsg)
	}
	wait(t, pending)
	id := r.public(card.Share.ArtefactID)
	if !r.host.Has(id) {
		t.Fatal("not published")
	}

	got := r.call(r.thread, "share_file", map[string]any{"path": p, "stop": true})
	if got.code != http.StatusOK || !strings.Contains(got.text, "Stopped sharing") {
		t.Fatalf("reply %+v", got)
	}
	if cs := r.cards(r.thread); len(cs) != 0 {
		t.Fatalf("stop raised a card: %+v", cs)
	}
	if r.host.Has(id) {
		t.Fatal("the host still has the share")
	}
	if _, err := r.arts.Share(r.thread, card.Share.ArtefactID); err == nil {
		t.Fatal("the share is still on record")
	}

	// Stopped already: nothing to stop.
	if got := r.call(r.thread, "share_file", map[string]any{"path": p, "stop": true}); got.code != http.StatusNotFound {
		t.Fatalf("reply %+v", got)
	}
}

func TestShareFileKeepsToTheProject(t *testing.T) {
	r := newShareRig(t, true)
	outside := filepath.Join(t.TempDir(), "secret.html")
	if err := os.WriteFile(outside, []byte("<p>x</p>"), 0o644); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		path string
		code int
	}{
		{outside, http.StatusForbidden},
		{"report.html", http.StatusBadRequest},
		{filepath.Join(r.dir, "missing.html"), http.StatusNotFound},
	} {
		if got := r.call(r.thread, "share_file", map[string]any{"path": tc.path}); got.code != tc.code {
			t.Fatalf("%s: reply %+v", tc.path, got)
		}
	}
	if cs := r.cards(r.thread); len(cs) != 0 {
		t.Fatalf("a card was raised: %+v", cs)
	}
	if keys := r.host.Keys(); len(keys) != 0 {
		t.Fatalf("published: %v", keys)
	}
}
