package publicshare_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/publicshare"
	"github.com/asiraky/omniplex/internal/publicshare/sharetest"
)

func file(path, ct, body string) publicshare.File {
	return publicshare.File{
		Path:        path,
		ContentType: ct,
		Size:        int64(len(body)),
		Open:        func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(body)), nil },
	}
}

func manifest(rev int, entry string) publicshare.Manifest {
	return publicshare.Manifest{V: 1, Rev: rev, Entry: entry, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}
}

func setup(t *testing.T) (*sharetest.Host, *publicshare.Client) {
	t.Helper()
	publicshare.NoBackoff(t.Cleanup)
	h := sharetest.New(t)
	return h, publicshare.NewClient(h.Config(), nil)
}

func get(t *testing.T, url string) (int, string) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestPublishServesTheLink(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	err := c.Publish(context.Background(), id, manifest(1, "site/index.html"), []publicshare.File{
		file("site/index.html", "text/html", "<h1>hi</h1>"),
		file("site/style.css", "text/css", "h1{}"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if code, body := get(t, c.LinkURL(id)); code != 200 || body != "<h1>hi</h1>" {
		t.Fatalf("link: %d %q", code, body)
	}
	if code, body := get(t, h.URL+"/"+id+"/site/style.css"); code != 200 || body != "h1{}" {
		t.Fatalf("css: %d %q", code, body)
	}
}

func TestPublishKeepsAwkwardNames(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	files := []publicshare.File{
		file("my report #1.html", "text/html", "a"),
		file("dir/50%?.txt", "text/plain", "b"),
		file("ünï/çödé.txt", "text/plain", "c"),
	}
	if err := c.Publish(context.Background(), id, manifest(1, "my report #1.html"), files); err != nil {
		t.Fatal(err)
	}
	got := h.Files(id)
	want := map[string]string{"my report #1.html": "a", "dir/50%?.txt": "b", "ünï/çödé.txt": "c"}
	if len(got) != len(want) {
		t.Fatalf("files %v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("files %v, want %v", got, want)
		}
	}
	if code, body := get(t, c.LinkURL(id)); code != 200 || body != "a" {
		t.Fatalf("link: %d %q", code, body)
	}
}

func TestUpdateBumpsRevisionAndDropsTheOld(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	ctx := context.Background()
	if err := c.Publish(ctx, id, manifest(1, "index.html"), []publicshare.File{
		file("index.html", "text/html", "old"),
		file("gone.txt", "text/plain", "x"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := c.Publish(ctx, id, manifest(2, "index.html"), []publicshare.File{
		file("index.html", "text/html", "new"),
	}); err != nil {
		t.Fatal(err)
	}
	if m, _ := h.Manifest(id); m.Rev != 2 {
		t.Fatalf("rev %d", m.Rev)
	}
	if got := h.Files(id); len(got) != 1 || got["index.html"] != "new" {
		t.Fatalf("files %v", got)
	}
	for _, k := range h.Keys() {
		if strings.Contains(k, "/r1/") {
			t.Fatalf("old revision left behind: %v", h.Keys())
		}
	}
	if code, body := get(t, c.LinkURL(id)); code != 200 || body != "new" {
		t.Fatalf("link: %d %q", code, body)
	}
}

// failDeletes answers 500 to every DELETE whose path ends in suffix, without
// passing it on.
type failDeletes struct{ suffix string }

func (f failDeletes) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, f.suffix) {
		return &http.Response{StatusCode: 500, Body: io.NopCloser(strings.NewReader("no")), Request: r}, nil
	}
	return http.DefaultTransport.RoundTrip(r)
}

func TestUpdateSucceedsWhenTidyingTheOldRevisionFails(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	ctx := context.Background()
	if err := c.Publish(ctx, id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "v1")}); err != nil {
		t.Fatal(err)
	}
	c = publicshare.NewClient(h.Config(), &http.Client{Transport: failDeletes{"/r1"}})
	if err := c.Publish(ctx, id, manifest(2, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "v2")}); err != nil {
		t.Fatal(err)
	}
	if m, _ := h.Manifest(id); m.Rev != 2 {
		t.Fatalf("rev %d", m.Rev)
	}
}

// putRaw stores one file on the host directly, as a Publish that died after
// uploading it would have left it.
func putRaw(t *testing.T, h *sharetest.Host, path, body string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, h.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+sharetest.Secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		t.Fatalf("put %s: %d", path, resp.StatusCode)
	}
}

func TestRetryAtTheSameRevisionDropsTheFailedAttemptsFiles(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	// The earlier attempt uploaded a file that has since left the share, and
	// an old version of one that is still in it, then failed before the
	// manifest.
	putRaw(t, h, "/_admin/shares/"+id+"/r1/removed.txt", "should be gone")
	putRaw(t, h, "/_admin/shares/"+id+"/r1/index.html", "stale")

	if err := c.Publish(context.Background(), id, manifest(1, "index.html"), []publicshare.File{
		file("index.html", "text/html", "fresh"),
	}); err != nil {
		t.Fatal(err)
	}
	if got := h.Files(id); len(got) != 1 || got["index.html"] != "fresh" {
		t.Fatalf("files %v", got)
	}
	if code, _ := get(t, c.LinkURL(id)+"removed.txt"); code != 404 {
		t.Fatalf("file from the failed attempt served: %d", code)
	}
}

func TestPublishStopsWhenClearingTheRevisionFails(t *testing.T) {
	h, _ := setup(t)
	c := publicshare.NewClient(h.Config(), &http.Client{Transport: failDeletes{"/r1"}})
	id := publicshare.NewID()
	err := c.Publish(context.Background(), id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")})
	if err == nil {
		t.Fatal("published on top of a revision it could not clear")
	}
	if h.Has(id) {
		t.Fatalf("uploaded anyway: %v", h.Keys())
	}
}

func TestPublishRefusesBeforeSending(t *testing.T) {
	big := file("big.bin", "application/octet-stream", "")
	big.Size = publicshare.MaxFileBytes + 1
	ok := file("index.html", "text/html", "x")
	cases := []struct {
		name  string
		id    string
		m     publicshare.Manifest
		files []publicshare.File
		is    error
	}{
		{"too large", publicshare.NewID(), manifest(1, "index.html"), []publicshare.File{ok, big}, publicshare.ErrFileTooLarge},
		{"bad id", "short", manifest(1, "index.html"), []publicshare.File{ok}, nil},
		{"dot dot", publicshare.NewID(), manifest(1, "index.html"), []publicshare.File{ok, file("../x", "", "x")}, nil},
		{"hidden", publicshare.NewID(), manifest(1, "index.html"), []publicshare.File{ok, file("a/.env", "", "x")}, nil},
		{"empty segment", publicshare.NewID(), manifest(1, "index.html"), []publicshare.File{file("a//b", "", "x")}, nil},
		{"backslash", publicshare.NewID(), manifest(1, "index.html"), []publicshare.File{file(`a\b`, "", "x")}, nil},
		{"bad entry", publicshare.NewID(), manifest(1, "/index.html"), []publicshare.File{ok}, nil},
		{"rev zero", publicshare.NewID(), manifest(0, "index.html"), []publicshare.File{ok}, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, c := setup(t)
			err := c.Publish(context.Background(), tc.id, tc.m, tc.files)
			if err == nil {
				t.Fatal("published")
			}
			if tc.is != nil && !errors.Is(err, tc.is) {
				t.Fatalf("err %v, want %v", err, tc.is)
			}
			if r := h.Requests(); len(r) != 0 {
				t.Fatalf("sent %v", r)
			}
		})
	}
}

func TestUnauthorizedIsNotRetried(t *testing.T) {
	h, _ := setup(t)
	cfg := h.Config()
	cfg.Secret = "wrong"
	c := publicshare.NewClient(cfg, nil)
	id := publicshare.NewID()
	err := c.Publish(context.Background(), id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")})
	if !errors.Is(err, publicshare.ErrUnauthorized) {
		t.Fatalf("err %v", err)
	}
	if r := h.Requests(); len(r) != 1 {
		t.Fatalf("requests %v", r)
	}
	if h.Has(id) {
		t.Fatal("stored with a wrong secret")
	}
}

func TestPublishRetriesPassingFailures(t *testing.T) {
	for _, status := range []int{503, 429} {
		h, c := setup(t)
		h.FailNext(2, status)
		id := publicshare.NewID()
		if err := c.Publish(context.Background(), id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")}); err != nil {
			t.Fatalf("%d: %v", status, err)
		}
		if h.Files(id)["a.txt"] != "x" {
			t.Fatalf("%d: files %v", status, h.Files(id))
		}
	}
}

func TestPublishGivesUpAndSaysWhy(t *testing.T) {
	h, c := setup(t)
	h.FailWith(500)
	id := publicshare.NewID()
	err := c.Publish(context.Background(), id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")})
	if err == nil {
		t.Fatal("published")
	}
	if !strings.Contains(err.Error(), "failing on purpose") {
		t.Fatalf("error hides the host's reason: %v", err)
	}
	r := h.Requests()
	if len(r) != 3 {
		t.Fatalf("requests %v, want 3 tries of the first call", r)
	}
	for _, req := range r {
		if strings.HasSuffix(req, "/manifest") {
			t.Fatalf("manifest sent after a failed upload: %v", r)
		}
	}
}

func TestPublishDoesNotRetryAClientError(t *testing.T) {
	h, c := setup(t)
	h.FailWith(400)
	err := c.Publish(context.Background(), publicshare.NewID(), manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")})
	var he *publicshare.HostError
	if !errors.As(err, &he) || he.Status != 400 {
		t.Fatalf("err %v", err)
	}
	if r := h.Requests(); len(r) != 1 {
		t.Fatalf("requests %v", r)
	}
}

// inFlight counts how many uploads are open at once.
type inFlight struct {
	now, max atomic.Int32
	mu       sync.Mutex
}

func (f *inFlight) RoundTrip(r *http.Request) (*http.Response, error) {
	n := f.now.Add(1)
	defer f.now.Add(-1)
	f.mu.Lock()
	if n > f.max.Load() {
		f.max.Store(n)
	}
	f.mu.Unlock()
	time.Sleep(5 * time.Millisecond)
	return http.DefaultTransport.RoundTrip(r)
}

func TestPublishUploadsAFewAtATime(t *testing.T) {
	h, _ := setup(t)
	rt := &inFlight{}
	c := publicshare.NewClient(h.Config(), &http.Client{Transport: rt})
	var files []publicshare.File
	for i := range 20 {
		files = append(files, file(string(rune('a'+i))+".txt", "text/plain", "x"))
	}
	id := publicshare.NewID()
	if err := c.Publish(context.Background(), id, manifest(1, "a.txt"), files); err != nil {
		t.Fatal(err)
	}
	if len(h.Files(id)) != 20 {
		t.Fatalf("files %d", len(h.Files(id)))
	}
	if m := rt.max.Load(); m > 4 {
		t.Fatalf("%d uploads at once", m)
	}
}

func TestDeleteKillsTheLink(t *testing.T) {
	h, c := setup(t)
	id := publicshare.NewID()
	ctx := context.Background()
	if err := c.Publish(ctx, id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")}); err != nil {
		t.Fatal(err)
	}
	if err := c.Delete(ctx, id); err != nil {
		t.Fatal(err)
	}
	if h.Has(id) {
		t.Fatalf("left %v", h.Keys())
	}
	if code, body := get(t, c.LinkURL(id)); code != 404 || body != "This link has expired or is not valid." {
		t.Fatalf("link: %d %q", code, body)
	}
}

func TestDeleteOfAShareTheHostNeverHad(t *testing.T) {
	h, c := setup(t)
	if err := c.Delete(context.Background(), publicshare.NewID()); err != nil {
		t.Fatal(err)
	}
	h.FailWith(404)
	if err := c.Delete(context.Background(), publicshare.NewID()); err != nil {
		t.Fatalf("404: %v", err)
	}
}

func TestDeleteAll(t *testing.T) {
	h, c := setup(t)
	ctx := context.Background()
	a, b := publicshare.NewID(), publicshare.NewID()
	for _, id := range []string{a, b} {
		if err := c.Publish(ctx, id, manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")}); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.DeleteAll(ctx); err != nil {
		t.Fatal(err)
	}
	if h.Has(a) || h.Has(b) {
		t.Fatalf("left %v", h.Keys())
	}
}

func TestExpiredLinkIsDead(t *testing.T) {
	_, c := setup(t)
	id := publicshare.NewID()
	m := manifest(1, "a.txt")
	m.ExpiresAt = time.Now().Add(-time.Second).UnixMilli()
	if err := c.Publish(context.Background(), id, m, []publicshare.File{file("a.txt", "text/plain", "x")}); err != nil {
		t.Fatal(err)
	}
	if code, _ := get(t, c.LinkURL(id)); code != 404 {
		t.Fatalf("expired link: %d", code)
	}
}

func TestPing(t *testing.T) {
	h, c := setup(t)
	if err := c.Ping(context.Background()); err != nil {
		t.Fatal(err)
	}

	cfg := h.Config()
	cfg.Secret = "wrong"
	if err := publicshare.NewClient(cfg, nil).Ping(context.Background()); !errors.Is(err, publicshare.ErrUnauthorized) {
		t.Fatalf("wrong secret: %v", err)
	}

	// Something that says 200 to everything is not a share host.
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "<html>parked domain</html>")
	}))
	defer other.Close()
	if err := publicshare.NewClient(publicshare.Config{URL: other.URL, Secret: "s"}, nil).Ping(context.Background()); err == nil {
		t.Fatal("pinged a page that is not a host")
	}
}

// redirector answers every request with a 302 to the same path on target.
func redirector(t *testing.T, target string) *httptest.Server {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target+r.URL.Path, http.StatusFound)
	}))
	t.Cleanup(s.Close)
	return s
}

func TestRedirectingHostIsRefused(t *testing.T) {
	publicshare.NoBackoff(t.Cleanup)
	// Where the redirect points answers 200 {"ok":true} to everything, so a
	// client that followed it would take every call as a success, and a 302
	// turns each PUT into a GET it would answer.
	var reached atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		io.WriteString(w, `{"ok":true}`)
	}))
	defer target.Close()
	cfg := publicshare.Config{URL: redirector(t, target.URL).URL, Secret: "s"}
	c := publicshare.NewClient(cfg, nil)

	var he *publicshare.HostError
	if err := c.Ping(context.Background()); !errors.As(err, &he) || he.Status != http.StatusFound {
		t.Fatalf("ping: %v", err)
	}
	err := c.Publish(context.Background(), publicshare.NewID(), manifest(1, "a.txt"), []publicshare.File{file("a.txt", "text/plain", "x")})
	if !errors.As(err, &he) || he.Status != http.StatusFound {
		t.Fatalf("publish: %v", err)
	}
	if n := reached.Load(); n != 0 {
		t.Fatalf("followed the redirect %d times", n)
	}
}

func TestConfigRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "public-share.json")

	if _, ok, err := publicshare.Load(path); ok || err != nil {
		t.Fatalf("missing file: ok %v err %v", ok, err)
	}

	want := publicshare.Config{Provider: "cloudflare", URL: "https://x.example", Secret: "s", AccountID: "acc", Script: "w", Bucket: "b", Domain: "share.example"}
	if err := publicshare.Save(path, want); err != nil {
		t.Fatal(err)
	}
	got, ok, err := publicshare.Load(path)
	if err != nil || !ok || got != want {
		t.Fatalf("load: %+v %v %v", got, ok, err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", fi.Mode().Perm())
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("temp file left behind: %v", entries)
	}

	if err := publicshare.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := publicshare.Load(path); ok {
		t.Fatal("still there after Remove")
	}
	if err := publicshare.Remove(path); err != nil {
		t.Fatalf("second remove: %v", err)
	}
}

func TestCorruptConfigIsAnError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "public-share.json")
	for _, body := range []string{"{not json", `{"provider":"cloudflare"}`} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, ok, err := publicshare.Load(path); err == nil || ok {
			t.Fatalf("%s: ok %v err %v", body, ok, err)
		}
	}
}
