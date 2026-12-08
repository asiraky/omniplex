package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/publicshare"
	"github.com/asiraky/omniplex/internal/publicshare/sharetest"
)

// newPublicRig is an artefact rig with public sharing on, connected to host
// when host is not nil. It returns the config file's path.
func newPublicRig(t *testing.T, host *sharetest.Host, opts ...func(*Options)) (*artefactRig, string) {
	t.Helper()
	cfg := filepath.Join(t.TempDir(), "public-share.json")
	if host != nil {
		if err := publicshare.Save(cfg, host.Config()); err != nil {
			t.Fatal(err)
		}
	}
	opts = append(opts, func(o *Options) { o.PublicShareConfig = cfg })
	return newArtefactRig(t, opts...), cfg
}

// shareCall makes a request and returns its status and JSON reply.
func shareCall(t *testing.T, method, url, body string) (int, map[string]any) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, _ := http.NewRequest(method, url, rd)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func shareIn(t *testing.T, reply map[string]any) map[string]any {
	t.Helper()
	sh, ok := reply["share"].(map[string]any)
	if !ok {
		t.Fatalf("no share in %v", reply)
	}
	return sh
}

// linkID is the share ID in a public link.
func linkID(host *sharetest.Host, link string) string {
	return strings.SplitN(strings.TrimPrefix(link, host.URL+"/"), "/", 2)[0]
}

func TestPublicShareServesTheRewrittenSnapshotUntilStopped(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, host)
	site := r.write(t, "site", map[string]string{
		"index.html":  `<html><head><link rel="stylesheet" href="/style.css"></head><body><img src="img/cat.png"></body></html>`,
		"style.css":   `body{background:url(/img/bg.png)}`,
		"img/cat.png": "PNG1",
	})
	_, shown := r.show(t, r.agent, site)
	id := shown["artefactId"].(string)

	reply := send(t, "POST", r.api(id)+"/share")
	sh := shareIn(t, reply)
	link := sh["url"].(string)
	if reply["publicSharing"] != true || sh["public"] != true || !strings.HasPrefix(link, host.URL+"/") {
		t.Fatalf("share reply %v", reply)
	}
	pid := linkID(host, link)
	if !publicshare.IDPattern.MatchString(pid) {
		t.Fatalf("link %q has no share id", link)
	}

	res, page := get(t, link) // follows the redirect to the entry
	if res.StatusCode != 200 || !strings.HasSuffix(res.Request.URL.Path, "/index.html") {
		t.Fatalf("link: %d at %s", res.StatusCode, res.Request.URL.Path)
	}
	if !strings.Contains(page, `href="/`+pid+`/style.css"`) || !strings.Contains(page, `name="viewport"`) {
		t.Fatalf("page was not rewritten for the host: %s", page)
	}
	if _, css := get(t, host.URL+"/"+pid+"/style.css"); css != "body{background:url(/"+pid+"/img/bg.png)}" {
		t.Fatalf("stylesheet %q", css)
	}
	res, img := get(t, link+"img/cat.png")
	if img != "PNG1" || res.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("image: %q as %s", img, res.Header.Get("Content-Type"))
	}
	if m, _ := host.Manifest(pid); m.Rev != 1 || m.ExpiresAt != int64(sh["expiresAt"].(float64)) {
		t.Fatalf("manifest %+v, share %v", m, sh)
	}
	if st := shareIn(t, send(t, "GET", r.api(id)+"/share")); st["url"] != link || st["public"] != true {
		t.Fatalf("status %v", st)
	}

	// Update link: same link, next revision, the new bytes.
	r.write(t, "site", map[string]string{"img/cat.png": "PNG2"})
	if again := shareIn(t, send(t, "POST", r.api(id)+"/share")); again["url"] != link {
		t.Fatalf("update moved the link to %v", again["url"])
	}
	if m, _ := host.Manifest(pid); m.Rev != 2 {
		t.Fatalf("update manifest %+v", m)
	}
	if _, img := get(t, link+"img/cat.png"); img != "PNG2" {
		t.Fatalf("updated image %q", img)
	}

	if out := send(t, "DELETE", r.api(id)+"/share"); out["share"] != nil {
		t.Fatalf("stop reply %v", out)
	}
	if res, _ := get(t, link); res.StatusCode != 404 {
		t.Fatalf("stopped link: %d", res.StatusCode)
	}
	if host.Has(pid) {
		t.Fatalf("stopping left files on the host: %v", host.Keys())
	}
	if st := send(t, "GET", r.api(id)+"/share"); st["share"] != nil {
		t.Fatalf("status after stop %v", st)
	}
}

func TestPublicShareHostFailures(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, host)
	_, shown := r.show(t, r.agent, r.write(t, "report.html", map[string]string{"": "<p>one</p>"}))
	id := shown["artefactId"].(string)

	// A first publish the host refuses leaves no share at all.
	host.FailWith(http.StatusForbidden)
	if code, out := shareCall(t, "POST", r.api(id)+"/share", ""); code != http.StatusBadGateway || out["error"] == nil {
		t.Fatalf("failed first publish: %d %v", code, out)
	}
	if st := send(t, "GET", r.api(id)+"/share"); st["share"] != nil {
		t.Fatalf("a failed publish left a share: %v", st)
	}

	host.FailWith(0)
	first := shareIn(t, send(t, "POST", r.api(id)+"/share"))
	link := first["url"].(string)
	pid := linkID(host, link)

	// A failed update keeps the live revision and the link.
	r.write(t, "report.html", map[string]string{"": "<p>two</p>"})
	host.FailWith(http.StatusForbidden)
	if code, _ := shareCall(t, "POST", r.api(id)+"/share", ""); code != http.StatusBadGateway {
		t.Fatalf("failed update: %d", code)
	}
	host.FailWith(0)
	// It reports the dates of the revision the host still serves, not those
	// of the snapshot that failed to go up.
	if st := shareIn(t, send(t, "GET", r.api(id)+"/share")); st["url"] != link || st["public"] != true || st["expiresAt"] != first["expiresAt"] {
		t.Fatalf("status after a failed update %v, first %v", st, first)
	}
	if _, body := get(t, link); !strings.Contains(body, "one") {
		t.Fatalf("live revision after a failed update: %q", body)
	}
	if m, _ := host.Manifest(pid); m.Rev != 1 {
		t.Fatalf("manifest after a failed update %+v", m)
	}

	// A stop the host refuses keeps the share, so it can be stopped later.
	host.FailWith(http.StatusForbidden)
	if code, out := shareCall(t, "DELETE", r.api(id)+"/share", ""); code != http.StatusBadGateway || out["error"] == nil {
		t.Fatalf("failed stop: %d %v", code, out)
	}
	host.FailWith(0)
	if st := shareIn(t, send(t, "GET", r.api(id)+"/share")); st["url"] != link {
		t.Fatalf("status after a failed stop %v", st)
	}
	if res, _ := get(t, link); res.StatusCode != 200 {
		t.Fatalf("link after a failed stop: %d", res.StatusCode)
	}
	// The next update after the failed one publishes the next revision.
	send(t, "POST", r.api(id)+"/share")
	if m, _ := host.Manifest(pid); m.Rev != 2 {
		t.Fatalf("manifest after recovering %+v", m)
	}
}

func TestSharingRefusesALinkOfAnotherKindThanTheButtonSaid(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, host)
	_, shown := r.show(t, r.agent, r.write(t, "notes.md", map[string]string{"": "# n"}))
	id := shown["artefactId"].(string)

	// Connected since the popover said "tailnet": nothing goes public.
	if code, out := shareCall(t, "POST", r.api(id)+"/share?public=0", ""); code != http.StatusConflict || out["error"] == nil {
		t.Fatalf("tailnet asked, connected: %d %v", code, out)
	}
	if st := send(t, "GET", r.api(id)+"/share"); st["share"] != nil || len(host.Keys()) != 0 {
		t.Fatalf("a refused share left something: %v, host %v", st, host.Keys())
	}
	if sh := shareIn(t, send(t, "POST", r.api(id)+"/share?public=1")); sh["public"] != true {
		t.Fatalf("public asked, connected: %v", sh)
	}

	// Disconnected since it said "public": no tailnet link stands in for it.
	r.srv.setSharePublisher(nil)
	if code, _ := shareCall(t, "POST", r.api(id)+"/share?public=1", ""); code != http.StatusConflict {
		t.Fatalf("public asked, disconnected: %d", code)
	}
}

func TestAnExpiredPublicLinkStaysDeadWhenSharedAgain(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, host)
	_, shown := r.show(t, r.agent, r.write(t, "notes.md", map[string]string{"": "# n"}))
	id := shown["artefactId"].(string)
	old := linkID(host, shareIn(t, send(t, "POST", r.api(id)+"/share"))["url"].(string))

	// Run the public copy out, as the host would see it at its expiry.
	sh, err := r.srv.artefacts.Share(r.thread, id)
	if err != nil {
		t.Fatal(err)
	}
	p := *sh.Public
	p.ExpiresAt = time.Now().Add(-time.Minute).UnixMilli()
	if _, err := r.srv.artefacts.SetPublic(r.thread, id, sh.Nonce, &p); err != nil {
		t.Fatal(err)
	}
	if st := shareIn(t, send(t, "GET", r.api(id)+"/share")); st["public"] != false {
		t.Fatalf("an expired public copy shown as the link: %v", st)
	}

	again := linkID(host, shareIn(t, send(t, "POST", r.api(id)+"/share"))["url"].(string))
	if again == old {
		t.Fatal("sharing again revived the expired link")
	}
	if host.Has(old) || !host.Has(again) {
		t.Fatalf("host after sharing again: %v", host.Keys())
	}
}

func TestNotConnectedSharesOnTheTailnetAndUpdatingWhileConnectedGoesPublic(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, nil)
	_, shown := r.show(t, r.agent, r.write(t, "notes.md", map[string]string{"": "# n"}))
	id := shown["artefactId"].(string)

	reply := send(t, "POST", r.api(id)+"/share")
	sh := shareIn(t, reply)
	if reply["publicSharing"] != false || sh["public"] != false || !strings.HasPrefix(sh["url"].(string), r.local.URL+"/s/") {
		t.Fatalf("not connected: %v", reply)
	}

	r.srv.setSharePublisher(publicshare.NewClient(host.Config(), nil))
	status := send(t, "GET", r.api(id)+"/share")
	if status["publicSharing"] != true || shareIn(t, status)["public"] != false {
		t.Fatalf("a tailnet share after connecting: %v", status)
	}
	public := shareIn(t, send(t, "POST", r.api(id)+"/share"))
	if public["public"] != true || !strings.HasPrefix(public["url"].(string), host.URL+"/") {
		t.Fatalf("update while connected: %v", public)
	}
	pid := linkID(host, public["url"].(string))

	// Forgetting the host shows the tailnet link again, and stopping the
	// share cannot reach the host; the public link lives out its expiry.
	if code, out := shareCall(t, "DELETE", r.local.URL+"/api/public-sharing", ""); code != 200 || out["connected"] != false {
		t.Fatalf("disconnect: %d %v", code, out)
	}
	if st := shareIn(t, send(t, "GET", r.api(id)+"/share")); st["public"] != false || !strings.HasPrefix(st["url"].(string), r.local.URL+"/s/") {
		t.Fatalf("status after disconnecting: %v", st)
	}
	send(t, "DELETE", r.api(id)+"/share")
	if !host.Has(pid) {
		t.Fatal("a disconnected host was still called")
	}
}

func TestPublicSharingSettings(t *testing.T) {
	off := newArtefactRig(t)
	if code, out := shareCall(t, "GET", off.local.URL+"/api/public-sharing", ""); code != 200 || out["connected"] != false {
		t.Fatalf("feature off: %d %v", code, out)
	}
	if code, _ := shareCall(t, "POST", off.local.URL+"/api/public-sharing", `{"token":"t"}`); code != http.StatusNotImplemented {
		t.Fatalf("connect with the feature off: %d", code)
	}

	host := sharetest.New(t)
	r, cfg := newPublicRig(t, host)
	api := r.local.URL + "/api/public-sharing"
	if code, out := shareCall(t, "GET", api, ""); code != 200 || out["connected"] != true || out["url"] != host.URL {
		t.Fatalf("connected: %d %v", code, out)
	}
	if code, out := shareCall(t, "GET", r.remote.URL+"/api/public-sharing", ""); code == 200 {
		t.Fatalf("an unpaired device read the settings: %v", out)
	}
	for _, body := range []string{`{"token":"  "}`, `{"token":"t","domain":"not a domain"}`, `{"token":"t","domain":"https://x/y"}`, `nope`} {
		if code, _ := shareCall(t, "POST", api, body); code != http.StatusBadRequest {
			t.Fatalf("connect with %s: %d", body, code)
		}
	}

	if code, out := shareCall(t, "POST", api+"/test", ""); code != 200 || out["ok"] != true {
		t.Fatalf("test: %d %v", code, out)
	}
	host.FailWith(http.StatusForbidden)
	if code, out := shareCall(t, "POST", api+"/test", ""); code != http.StatusBadGateway || out["error"] == nil {
		t.Fatalf("test with the host failing: %d %v", code, out)
	}
	host.FailWith(0)

	// Disconnecting without a token forgets the host and leaves its links.
	_, shown := r.show(t, r.agent, r.write(t, "a.md", map[string]string{"": "a"}))
	link := shareIn(t, send(t, "POST", r.api(shown["artefactId"].(string))+"/share"))["url"].(string)
	if code, out := shareCall(t, "DELETE", api, ""); code != 200 || out["connected"] != false {
		t.Fatalf("disconnect: %d %v", code, out)
	}
	if _, err := os.Stat(cfg); !os.IsNotExist(err) {
		t.Fatalf("config after disconnecting: %v", err)
	}
	if !host.Has(linkID(host, link)) {
		t.Fatal("disconnecting without a token deleted a share")
	}
	if code, _ := shareCall(t, "POST", api+"/test", ""); code != http.StatusConflict {
		t.Fatalf("test when not connected: %d", code)
	}
	if code, out := shareCall(t, "GET", api, ""); code != 200 || out["connected"] != false {
		t.Fatalf("after disconnecting: %v", out)
	}
}

func TestDeletingAThreadDeletesItsPublicLinks(t *testing.T) {
	host := sharetest.New(t)
	r, _ := newPublicRig(t, host)
	_, shown := r.show(t, r.agent, r.write(t, "a.md", map[string]string{"": "a"}))
	link := shareIn(t, send(t, "POST", r.api(shown["artefactId"].(string))+"/share"))["url"].(string)
	if err := r.srv.mgr.Delete(context.Background(), r.thread, false); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for host.Has(linkID(host, link)) {
		if time.Now().After(deadline) {
			t.Fatalf("the deleted thread's link is still on the host: %v", host.Keys())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// fakeCloudflare answers the Cloudflare API calls Connect and Disconnect
// make, for a token-holder with one account and a workers.dev subdomain.
type fakeCloudflare struct {
	*httptest.Server
	mu     sync.Mutex
	refuse bool
	calls  []string
}

func newFakeCloudflare(t *testing.T) *fakeCloudflare {
	f := &fakeCloudflare{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.calls = append(f.calls, r.Method+" "+r.URL.Path)
		refuse := f.refuse
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if refuse {
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, `{"success":false,"errors":[{"code":9109,"message":"Invalid access token"}]}`)
			return
		}
		result := `{}`
		switch r.URL.Path {
		case "/accounts":
			result = `[{"id":"acc","name":"Mine"}]`
		case "/accounts/acc/workers/subdomain":
			result = `{"subdomain":"me"}`
		}
		io.WriteString(w, `{"success":true,"errors":[],"result":`+result+`}`)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeCloudflare) called(call string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if c == call {
			return true
		}
	}
	return false
}

// toHost sends every request not for Cloudflare's API to the share host,
// with the host's secret: a Worker Connect set up would have the secret
// Connect made, which the fake host cannot know.
type toHost struct{ cf, host *url.URL }

func (rt toHost) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host != rt.cf.Host {
		req = req.Clone(req.Context())
		req.URL.Scheme, req.URL.Host, req.Host = rt.host.Scheme, rt.host.Host, ""
		req.Header.Set("Authorization", "Bearer "+sharetest.Secret)
	}
	return http.DefaultTransport.RoundTrip(req)
}

func TestConnectingCloudflare(t *testing.T) {
	wait, every := connectPingWait, connectPingEvery
	connectPingWait, connectPingEvery = 100*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() { connectPingWait, connectPingEvery = wait, every })

	cf, host := newFakeCloudflare(t), sharetest.New(t)
	cfURL, _ := url.Parse(cf.URL)
	hostURL, _ := url.Parse(host.URL)
	hc := &http.Client{Transport: toHost{cfURL, hostURL}}
	r, cfg := newPublicRig(t, nil, func(o *Options) { o.Cloudflare = publicshare.Cloudflare{API: cf.URL, HTTP: hc} })
	r.srv.shareHTTP = hc
	api := r.local.URL + "/api/public-sharing"
	const token = "tok-do-not-keep"

	code, out := shareCall(t, "POST", api, `{"token":"`+token+`"}`)
	if code != 200 || out["connected"] != true || out["url"] != "https://omniplex-share.me.workers.dev" || out["warning"] != nil {
		t.Fatalf("connect: %d %v", code, out)
	}
	saved, err := os.ReadFile(cfg)
	if err != nil || strings.Contains(string(saved), token) {
		t.Fatalf("saved config %q: %v", saved, err)
	}
	if _, out := shareCall(t, "GET", api, ""); out["connected"] != true {
		t.Fatalf("after connecting: %v", out)
	}

	// Connected, but the new Worker is not answering yet.
	host.FailWith(http.StatusNotFound)
	if code, out := shareCall(t, "POST", api, `{"token":"`+token+`"}`); code != 200 || out["connected"] != true || out["warning"] == nil {
		t.Fatalf("connect to a silent host: %d %v", code, out)
	}
	host.FailWith(0)

	// Cloudflare refusing the token keeps the host already connected.
	cf.mu.Lock()
	cf.refuse = true
	cf.mu.Unlock()
	code, out = shareCall(t, "POST", api, `{"token":"`+token+`"}`)
	if code != http.StatusBadGateway || out["error"] == nil || strings.Contains(out["error"].(string), token) {
		t.Fatalf("refused token: %d %v", code, out)
	}
	if _, out := shareCall(t, "GET", api, ""); out["connected"] != true {
		t.Fatalf("a refused reconnect dropped the host: %v", out)
	}
	// So does a refused teardown.
	if code, _ := shareCall(t, "DELETE", api, `{"token":"`+token+`"}`); code != http.StatusBadGateway {
		t.Fatalf("refused disconnect: %d", code)
	}
	if _, err := os.Stat(cfg); err != nil {
		t.Fatalf("a refused disconnect removed the config: %v", err)
	}
	cf.mu.Lock()
	cf.refuse = false
	cf.mu.Unlock()

	// Disconnecting with a token deletes the shares and the Worker.
	_, shown := r.show(t, r.agent, r.write(t, "a.md", map[string]string{"": "a"}))
	link := shareIn(t, send(t, "POST", r.api(shown["artefactId"].(string))+"/share"))["url"].(string)
	pid := strings.SplitN(strings.TrimPrefix(link, "https://omniplex-share.me.workers.dev/"), "/", 2)[0]
	if !host.Has(pid) {
		t.Fatalf("share %s was not published: %v", link, host.Keys())
	}
	if code, out := shareCall(t, "DELETE", api, `{"token":"`+token+`"}`); code != 200 || out["connected"] != false {
		t.Fatalf("disconnect: %d %v", code, out)
	}
	if host.Has(pid) || !cf.called("DELETE /accounts/acc/workers/scripts/omniplex-share") {
		t.Fatalf("teardown left the share or the Worker: %v", host.Keys())
	}
	if _, err := os.Stat(cfg); !os.IsNotExist(err) {
		t.Fatalf("config after disconnecting: %v", err)
	}

	// Set up again at the same URL, the deleted link is not shown as public:
	// the share is back on the tailnet until it is updated.
	if code, _ := shareCall(t, "POST", api, `{"token":"`+token+`"}`); code != 200 {
		t.Fatalf("reconnect: %d", code)
	}
	if st := shareIn(t, send(t, "GET", r.api(shown["artefactId"].(string))+"/share")); st["public"] != false {
		t.Fatalf("a deleted link still shows as public: %v", st)
	}
}
