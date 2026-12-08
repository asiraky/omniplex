package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/store"
)

type artefactRig struct {
	srv    *Server
	local  *httptest.Server // trusted: the device gate lets it through
	remote *httptest.Server // an unpaired device
	thread string
	dir    string // the thread's folder, which is also its home
	agent  string // agent token for the thread
}

// newArtefactRig starts a server with artefacts on; opts adjust its Options.
func newArtefactRig(t *testing.T, opts ...func(*Options)) *artefactRig {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	fa := &scheduleBrowserAdapter{}
	mgr := newManager(st, t.Logf, fa)
	t.Cleanup(mgr.Shutdown)
	arts := artefact.New(filepath.Join(dir, "artefacts"))
	mgr.SetArtefacts(arts)
	signer := artefact.NewSigner([]byte("0123456789abcdef0123456789abcdef"))
	o := Options{Manager: mgr, Store: st, Guard: auth.New(st, true, auth.DefaultPort), Artefacts: arts, ArtefactSigner: signer}
	for _, opt := range opts {
		opt(&o)
	}
	srv := New(o)
	a, err := mgr.Create(context.Background(), fa.ID(), "", dir, "test-model", "default")
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()
	local := httptest.NewServer(h)
	remote := httptest.NewServer(asRemote(h))
	t.Cleanup(local.Close)
	t.Cleanup(remote.Close)
	return &artefactRig{srv: srv, local: local, remote: remote, thread: a.ID, dir: dir,
		agent: signer.Mint(artefact.Claims{Kind: artefact.KindAgent, Thread: a.ID})}
}

// write puts files under the thread's folder and returns the path of name.
func (r *artefactRig) write(t *testing.T, name string, files map[string]string) string {
	t.Helper()
	for rel, body := range files {
		p := filepath.Join(r.dir, name, filepath.FromSlash(rel))
		if len(files) == 1 && rel == "" {
			p = filepath.Join(r.dir, name)
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return filepath.Join(r.dir, name)
}

func (r *artefactRig) show(t *testing.T, token, path string) (*http.Response, map[string]any) {
	t.Helper()
	return r.showWith(t, token, map[string]any{"path": path})
}

// showWith is show with the rest of the tool's arguments.
func (r *artefactRig) showWith(t *testing.T, token string, args map[string]any) (*http.Response, map[string]any) {
	t.Helper()
	body, _ := json.Marshal(args)
	req, _ := http.NewRequest("POST", r.remote.URL+"/api/agent/artefacts", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return res, out
}

func (r *artefactRig) api(id string) string {
	return r.local.URL + "/api/threads/" + r.thread + "/artefacts/" + id
}

func send(t *testing.T, method, url string) map[string]any {
	t.Helper()
	req, _ := http.NewRequest(method, url, nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("%s %s: %d %s", method, url, res.StatusCode, b)
	}
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return out
}

func post(t *testing.T, url, body string) map[string]any {
	t.Helper()
	res, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("POST %s: %d %s", url, res.StatusCode, b)
	}
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return out
}

func get(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	res, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

func TestAgentShowNeedsItsTokenAndAPathInTheThread(t *testing.T) {
	r := newArtefactRig(t)
	proto := r.write(t, "proto", map[string]string{"index.html": "<h1>", "app.js": "1"})

	if res, _ := r.show(t, "forged", proto); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("forged token: %d", res.StatusCode)
	}
	outside := filepath.Join(t.TempDir(), "elsewhere.md")
	os.WriteFile(outside, []byte("x"), 0o644)
	res, out := r.show(t, r.agent, outside)
	if res.StatusCode != http.StatusForbidden || !strings.Contains(out["error"].(string), r.dir) {
		t.Fatalf("outside the thread: %d %v", res.StatusCode, out)
	}
	if res, _ := r.show(t, r.agent, "proto"); res.StatusCode != http.StatusBadRequest {
		t.Fatalf("relative path: %d", res.StatusCode)
	}

	res, first := r.show(t, r.agent, proto)
	if res.StatusCode != 200 || first["entry"] != "index.html" || first["files"] != float64(2) || first["dir"] != true {
		t.Fatalf("first show: %d %v", res.StatusCode, first)
	}
	// Showing the same folder again, after a revision, is the same artefact.
	r.write(t, "proto", map[string]string{"extra.css": "b{}"})
	_, second := r.show(t, r.agent, proto)
	if second["artefactId"] != first["artefactId"] || second["files"] != float64(3) {
		t.Fatalf("second show = %v, want a revision of %v", second, first["artefactId"])
	}
	_, other := r.show(t, r.agent, r.write(t, "notes.md", map[string]string{"": "# n"}))
	if other["artefactId"] == first["artefactId"] {
		t.Fatalf("another path must be another artefact: %v", other)
	}
}

func TestAgentShowsOnlyHTMLInlineAndOnlyUntilShownWithout(t *testing.T) {
	r := newArtefactRig(t)
	ctx := context.Background()
	actor, err := r.srv.mgr.View(ctx, r.thread)
	if err != nil {
		t.Fatal(err)
	}
	// lastShow is what the thread holds after a show: the artefact's record,
	// and the transcript item that show added.
	lastShow := func(id string) (projection.Artefact, projection.Item) {
		t.Helper()
		st, err := actor.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		rec, _ := st.ArtefactByID(id)
		var last projection.Item
		for _, it := range st.Items {
			if it.Kind == projection.ItemArtefact && it.ArtefactID == id {
				last = it
			}
		}
		return rec, last
	}
	show := func(path string, inline bool) (string, bool) {
		t.Helper()
		res, out := r.showWith(t, r.agent, map[string]any{"path": path, "inline": inline})
		if res.StatusCode != 200 {
			t.Fatalf("show %s: %d %v", path, res.StatusCode, out)
		}
		got, _ := out["inline"].(bool)
		id := out["artefactId"].(string)
		rec, item := lastShow(id)
		if rec.Inline != got || item.Inline != got {
			t.Fatalf("%s: reply inline=%v, record %v, item %v", path, got, rec.Inline, item.Inline)
		}
		return id, got
	}

	chart := r.write(t, "chart.html", map[string]string{"": "<svg></svg>"})
	id, inline := show(chart, true)
	if !inline {
		t.Fatal("an HTML page shown inline is a card")
	}
	if again, inline := show(chart, true); again != id || !inline {
		t.Fatalf("shown inline again: %s inline=%v", again, inline)
	}
	// The record is the latest show: without inline it is a card again. The
	// earlier shows keep their own flag, and the record's decides how they draw.
	if _, inline := show(chart, false); inline {
		t.Fatal("shown again without inline is still inline")
	}
	st, _ := actor.State(ctx)
	var frames int
	for _, it := range st.Items {
		if it.ArtefactID == id && it.Inline {
			frames++
		}
	}
	if frames != 2 {
		t.Fatalf("earlier inline shows = %d, want both kept", frames)
	}

	if _, inline := show(r.write(t, "notes.md", map[string]string{"": "# n"}), true); inline {
		t.Fatal("markdown shown inline")
	}
	// A folder is what it opens on.
	if _, inline := show(r.write(t, "site", map[string]string{"index.html": "<h1>", "logo.png": "x"}), true); !inline {
		t.Fatal("a folder opening on index.html shown inline is a card")
	}
	if _, inline := show(r.write(t, "data", map[string]string{"a.csv": "1", "b.csv": "2"}), true); inline {
		t.Fatal("a folder with no page shown inline")
	}
}

func TestPreviewServesLiveFilesSandboxedWithBridge(t *testing.T) {
	r := newArtefactRig(t)
	proto := r.write(t, "proto", map[string]string{
		"index.html": "<html><head><title>x</title></head><body>hi</body></html>",
		"app.js":     "1",
		".env":       "SECRET=1",
	})
	_, shown := r.show(t, r.agent, proto)
	id := shown["artefactId"].(string)

	// The raw route is the app's own origin: behind the gate, and a document
	// there never gets to run script.
	raw := "/api/threads/" + r.thread + "/artefacts/" + id + "/f/index.html"
	if res, _ := get(t, r.remote.URL+raw); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("raw route from an unpaired device: %d", res.StatusCode)
	}
	res, _ := get(t, r.local.URL+raw)
	if res.StatusCode != 200 || res.Header.Get("Content-Security-Policy") != "sandbox" {
		t.Fatalf("raw html: %d csp=%q", res.StatusCode, res.Header.Get("Content-Security-Policy"))
	}

	url := post(t, r.api(id)+"/preview", "")["url"].(string)
	if !strings.HasSuffix(url, "/index.html") {
		t.Fatalf("preview url %q", url)
	}
	// The sandboxed iframe sends no cookie: the token alone must open it, and
	// the page's relative assets.
	res, body := get(t, r.remote.URL+url)
	csp := res.Header.Get("Content-Security-Policy")
	if res.StatusCode != 200 || !strings.Contains(csp, "allow-scripts") || strings.Contains(csp, "allow-same-origin") {
		t.Fatalf("preview: %d csp=%q", res.StatusCode, csp)
	}
	if res.Header.Get("Referrer-Policy") != "no-referrer" {
		t.Fatal("a preview page can leak its token through the Referer")
	}
	head := strings.Index(body, "<head>")
	if head < 0 || !strings.HasPrefix(body[head+len("<head>"):], "<script>") || !strings.Contains(body, "<body>hi</body>") {
		t.Fatalf("bridge not first in head: %q", body)
	}
	base := r.remote.URL + strings.TrimSuffix(url, "index.html")
	// Live: the agent's edit shows without showing the file again.
	r.write(t, "proto", map[string]string{"app.js": "2"})
	res, body = get(t, base+"app.js")
	if res.StatusCode != 200 || body != "2" {
		t.Fatalf("relative asset: %d %q", res.StatusCode, body)
	}
	// The page is its own opaque origin: a module script or a fetch of its
	// own files is cross-origin, and fails without this.
	if res.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("a preview page cannot load its own modules or data")
	}
	if res, _ := get(t, r.local.URL+raw); res.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("the cookie route is readable from any origin")
	}
	// A symlink is not part of a folder: it would reach a hidden file, and a
	// share (which skips symlinks) would not have it.
	if err := os.Symlink(".env", filepath.Join(proto, "alias.txt")); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"..%2f..%2fa.db", ".env", "alias.txt"} {
		if res, _ := get(t, base+rel); res.StatusCode != 404 {
			t.Fatalf("%s through the preview route: %d", rel, res.StatusCode)
		}
	}
	// A preview token is not a share link.
	tok := strings.Split(url, "/")[2]
	if res, _ := get(t, r.remote.URL+"/s/"+tok+"/index.html"); res.StatusCode != 404 {
		t.Fatalf("preview token opened the share route: %d", res.StatusCode)
	}
}

func TestShareIsASnapshotUntilUpdatedAndDiesWhenStopped(t *testing.T) {
	r := newArtefactRig(t)
	report := r.write(t, "report.md", map[string]string{"": "one"})
	_, shown := r.show(t, r.agent, report)
	id := shown["artefactId"].(string)

	if st := send(t, "GET", r.api(id)+"/share"); st["share"] != nil {
		t.Fatalf("shared before anyone shared it: %v", st)
	}
	link := send(t, "POST", r.api(id)+"/share")["share"].(map[string]any)["url"].(string)
	// The share route answers with the host the request came to.
	if !strings.HasPrefix(link, r.local.URL+"/s/") {
		t.Fatalf("share url %q", link)
	}
	remote := strings.Replace(link, r.local.URL, r.remote.URL, 1)

	os.WriteFile(report, []byte("two"), 0o644)
	if _, body := get(t, remote); body != "one" {
		t.Fatalf("the link followed an edit nobody shared: %q", body)
	}
	if st := send(t, "GET", r.api(id)+"/share")["share"].(map[string]any); st["url"] != link {
		t.Fatalf("status url %v, want %s", st["url"], link)
	}

	updated := send(t, "POST", r.api(id)+"/share")["share"].(map[string]any)["url"].(string)
	if updated != link {
		t.Fatalf("update changed the link: %s", updated)
	}
	if _, body := get(t, remote); body != "two" {
		t.Fatalf("updated link served %q", body)
	}

	send(t, "DELETE", r.api(id)+"/share")
	if res, _ := get(t, remote); res.StatusCode != 404 {
		t.Fatalf("stopped link: %d", res.StatusCode)
	}
	again := send(t, "POST", r.api(id)+"/share")["share"].(map[string]any)["url"].(string)
	if again == link {
		t.Fatal("sharing again brought the stopped link back")
	}
	if res, _ := get(t, remote); res.StatusCode != 404 {
		t.Fatalf("stopped link after sharing again: %d", res.StatusCode)
	}
}

func TestUploadsLandInTheUploadsFolderAndTrailerNamesThem(t *testing.T) {
	r := newArtefactRig(t)
	upload := func() map[string]any {
		return post(t, r.local.URL+"/api/threads/"+r.thread+"/artefacts?name=brief.pdf", "%PDF-1.4 x")["artefact"].(map[string]any)
	}
	a1, a2 := upload(), upload()
	if a1["path"] != filepath.Join(r.dir, "uploads", "brief.pdf") || a2["name"] != "brief (2).pdf" || a1["id"] == a2["id"] {
		t.Fatalf("uploads: %v / %v", a1, a2)
	}

	actor, err := r.srv.mgr.View(context.Background(), r.thread)
	if err != nil {
		t.Fatal(err)
	}
	trailer, err := r.srv.attachedFiles(context.Background(), actor, []promptFile{{ArtefactID: a2["id"].(string)}})
	if err != nil {
		t.Fatal(err)
	}
	want := "- brief (2).pdf (application/pdf, 10 B, artefact " + a2["id"].(string) + "): " + filepath.Join(r.dir, "uploads", "brief (2).pdf")
	if !strings.Contains(trailer, want) {
		t.Fatalf("trailer = %q", trailer)
	}
	if _, err := r.srv.attachedFiles(context.Background(), actor, []promptFile{{ArtefactID: "nope"}}); err == nil {
		t.Fatal("an unknown file was accepted")
	}
}

func TestSharedPageGetsAViewportOnlyWhenItHasNone(t *testing.T) {
	r := newArtefactRig(t)
	serve := func(name, doc string) string {
		_, shown := r.show(t, r.agent, r.write(t, name, map[string]string{"index.html": doc}))
		url := send(t, "POST", r.api(shown["artefactId"].(string))+"/share")["share"].(map[string]any)["url"].(string)
		_, body := get(t, url)
		return body
	}
	bare := serve("bare", "<html><head><title>x</title></head><body>hi</body></html>")
	if strings.Count(bare, `name="viewport"`) != 1 || !strings.Contains(bare, "<body>hi</body>") {
		t.Fatalf("page without a viewport: %q", bare)
	}
	own := serve("own", `<html><HEAD><META NAME=viewport CONTENT="width=500"></HEAD><body>hi</body></html>`)
	if strings.Contains(own, "device-width") || !strings.Contains(own, `CONTENT="width=500"`) {
		t.Fatalf("page with its own viewport: %q", own)
	}
	// A viewport mentioned in the body is not one in the head.
	late := serve("late", `<html><head></head><body><pre>&lt;meta name="viewport"&gt;</pre><meta name="viewport" content="x"></body></html>`)
	if !strings.Contains(late, "device-width") {
		t.Fatalf("a viewport after the head counted: %q", late)
	}
}

func TestRootRelativeURLsStayInsideTheArtefact(t *testing.T) {
	r := newArtefactRig(t)
	site := r.write(t, "site", map[string]string{
		"dist/index.html":          `<html><head><link rel="stylesheet" href="/style.css"><link rel="icon" href="/favicon.svg"></head><body><a href="/insights/">i</a></body></html>`,
		"dist/style.css":           `body{background:url(/bg.png)}`,
		"dist/insights/index.html": `<html><body>insights</body></html>`,
		"README.md":                "x",
	})
	_, shown := r.show(t, r.agent, site)
	id := shown["artefactId"].(string)
	page := post(t, r.api(id)+"/preview", "")["url"].(string)
	prefix := strings.Join(strings.Split(page, "/")[:3], "/") // /p/<token>
	share := send(t, "POST", r.api(id)+"/share")["share"].(map[string]any)["url"].(string)
	_, entry := get(t, share) // follows the redirect to the entry
	sharePrefix := strings.TrimPrefix(strings.TrimSuffix(share, "/"), r.local.URL)

	for _, route := range []struct{ prefix, origin, body string }{
		{prefix, r.remote.URL, ""},
		{sharePrefix, r.local.URL, entry},
	} {
		body := route.body
		if body == "" {
			_, body = get(t, route.origin+route.prefix+"/dist/index.html")
		}
		root := route.prefix + "/dist/"
		for _, want := range []string{`href="` + root + `style.css"`, `href="` + root + `favicon.svg"`, `href="` + root + `insights/"`} {
			if !strings.Contains(body, want) {
				t.Fatalf("%s: page lacks %s: %s", route.prefix, want, body)
			}
		}
		if _, css := get(t, route.origin+root+"style.css"); css != "body{background:url("+root+"bg.png)}" {
			t.Fatalf("%s: stylesheet %q", route.prefix, css)
		}
		// A folder opens on its index.html, with or without its slash.
		for _, p := range []string{"insights/", "insights"} {
			res, body := get(t, route.origin+root+p)
			if res.StatusCode != 200 || !strings.Contains(body, "insights") || !strings.HasSuffix(res.Request.URL.Path, "/insights/") {
				t.Fatalf("%s%s: %d at %s", route.prefix, p, res.StatusCode, res.Request.URL.Path)
			}
		}
		// A file the artefact does not have is not the app's.
		if res, _ := get(t, route.origin+root+"favicon.svg"); res.StatusCode != 404 {
			t.Fatalf("%s: missing favicon: %d", route.prefix, res.StatusCode)
		}
	}
	// The bare preview root opens the entry.
	if res, _ := get(t, r.remote.URL+prefix+"/"); res.StatusCode != 200 || !strings.HasSuffix(res.Request.URL.Path, "/dist/index.html") {
		t.Fatalf("preview root: %d at %s", res.StatusCode, res.Request.URL.Path)
	}
}
