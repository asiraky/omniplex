package publicshare

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
)

const fakeToken = "cf-token-very-secret-1234567890"

// fakeCF is the slice of the Cloudflare API Connect and Disconnect use,
// keeping state the way the real one does. The same server also plays the
// deployed Worker's DELETE /_admin/shares, so Disconnect's first step has
// somewhere to go.
type fakeCF struct {
	mu  sync.Mutex
	srv *httptest.Server

	accounts   []map[string]string
	r2Disabled bool
	subdomain  string   // "" is none registered
	zones      []string // zones on the account, for custom domains
	pageSize   int

	bucket     bool
	objects    map[string]bool
	lifecycle  json.RawMessage
	script     *fakeScript
	workersDev bool
	domains    map[string]string // id → hostname
	nextDomain int

	failScriptDelete bool
	calls            []string
}

type fakeScript struct {
	metadata struct {
		MainModule string `json:"main_module"`
		Bindings   []struct {
			Type       string `json:"type"`
			Name       string `json:"name"`
			BucketName string `json:"bucket_name"`
			Text       string `json:"text"`
		} `json:"bindings"`
	}
	module []byte
}

func (s *fakeScript) secret() string {
	for _, b := range s.metadata.Bindings {
		if b.Type == "secret_text" && b.Name == "UPLOAD_SECRET" {
			return b.Text
		}
	}
	return ""
}

func newFakeCF(t *testing.T) *fakeCF {
	f := &fakeCF{
		accounts:  []map[string]string{{"id": "acc1", "name": "Mine"}},
		subdomain: "aaron",
		zones:     []string{"example.com"},
		pageSize:  2,
		objects:   map[string]bool{},
		domains:   map[string]string{},
	}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeCF) cf() Cloudflare { return Cloudflare{API: f.srv.URL, HTTP: f.srv.Client()} }

func (f *fakeCF) called(call string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if c == call {
			return true
		}
	}
	return false
}

func reply(w http.ResponseWriter, result, info any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"success": true, "errors": []any{}, "result": result, "result_info": info})
}

func refuse(w http.ResponseWriter, status, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{
		"success": false, "result": nil,
		"errors": []any{map[string]any{"code": code, "message": msg}},
	})
}

func (f *fakeCF) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, r.Method+" "+r.URL.Path)

	if r.URL.Path == "/_admin/shares" && r.Method == http.MethodDelete {
		if f.script == nil || r.Header.Get("Authorization") != "Bearer "+f.script.secret() {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		for k := range f.objects {
			if strings.HasPrefix(k, "shares/") {
				delete(f.objects, k)
			}
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+fakeToken {
		refuse(w, http.StatusUnauthorized, 1000, "Invalid API Token")
		return
	}

	if r.URL.Path == "/accounts" && r.Method == http.MethodGet {
		reply(w, f.accounts, nil)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/accounts/acc1/")
	if !ok {
		refuse(w, http.StatusForbidden, 9109, "Unauthorized to access requested resource")
		return
	}
	route := r.Method + " " + rest
	switch {
	case route == "POST r2/buckets":
		var body struct{ Name string }
		json.NewDecoder(r.Body).Decode(&body)
		switch {
		case f.r2Disabled:
			refuse(w, http.StatusForbidden, 10042, "Please enable R2 through the Cloudflare Dashboard.")
		case body.Name != shareBucket:
			refuse(w, http.StatusBadRequest, 10005, "unexpected bucket name "+body.Name)
		case f.bucket:
			refuse(w, http.StatusConflict, 10004, "The bucket you tried to create already exists, and you own it.")
		default:
			f.bucket = true
			reply(w, map[string]string{"name": body.Name}, nil)
		}

	case route == "PUT r2/buckets/"+shareBucket+"/lifecycle":
		if !f.bucket {
			refuse(w, http.StatusNotFound, 10006, "The specified bucket does not exist.")
			return
		}
		f.lifecycle, _ = io.ReadAll(r.Body)
		reply(w, map[string]any{}, nil)

	case route == "DELETE r2/buckets/"+shareBucket:
		switch {
		case !f.bucket:
			refuse(w, http.StatusNotFound, 10006, "The specified bucket does not exist.")
		case len(f.objects) > 0:
			refuse(w, http.StatusConflict, 10008, "The bucket you tried to delete is not empty.")
		default:
			f.bucket = false
			f.lifecycle = nil
			reply(w, map[string]any{}, nil)
		}

	case route == "GET r2/buckets/"+shareBucket+"/objects":
		var keys []string
		for k := range f.objects {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		after := r.URL.Query().Get("cursor")
		var page []map[string]string
		for _, k := range keys {
			if k > after && len(page) < f.pageSize {
				page = append(page, map[string]string{"key": k})
			}
		}
		info := map[string]any{"is_truncated": false}
		if len(page) == f.pageSize {
			info = map[string]any{"is_truncated": true, "cursor": page[len(page)-1]["key"]}
		}
		reply(w, page, info)

	case route == "DELETE r2/buckets/"+shareBucket+"/objects":
		var keys []string
		if err := json.NewDecoder(r.Body).Decode(&keys); err != nil || len(keys) == 0 || len(keys) > 1000 {
			refuse(w, http.StatusBadRequest, 10040, "bad key list")
			return
		}
		for _, k := range keys {
			delete(f.objects, k)
		}
		reply(w, []any{}, nil)

	case route == "PUT workers/scripts/"+workerScript:
		s, err := parseScript(r)
		if err != nil {
			refuse(w, http.StatusBadRequest, 10021, err.Error())
			return
		}
		f.script = s
		reply(w, map[string]string{"id": workerScript}, nil)

	case route == "DELETE workers/scripts/"+workerScript:
		switch {
		case f.failScriptDelete:
			refuse(w, http.StatusInternalServerError, 10013, "An unknown error has occurred.")
		case f.script == nil:
			refuse(w, http.StatusNotFound, 10007, "This Worker does not exist on your account.")
		case len(f.domains) > 0:
			refuse(w, http.StatusConflict, 10074, "This Worker has custom domains attached.")
		default:
			f.script = nil
			f.workersDev = false
			reply(w, nil, nil)
		}

	case route == "GET workers/subdomain":
		if f.subdomain == "" {
			refuse(w, http.StatusNotFound, 10007, "This subdomain does not exist.")
			return
		}
		reply(w, map[string]string{"subdomain": f.subdomain}, nil)

	case route == "POST workers/scripts/"+workerScript+"/subdomain":
		if f.script == nil {
			refuse(w, http.StatusNotFound, 10007, "This Worker does not exist on your account.")
			return
		}
		var body struct{ Enabled bool }
		json.NewDecoder(r.Body).Decode(&body)
		f.workersDev = body.Enabled
		reply(w, map[string]bool{"enabled": body.Enabled}, nil)

	case route == "PUT workers/domains":
		var body struct {
			Hostname, Service string
			Enabled           bool
		}
		json.NewDecoder(r.Body).Decode(&body)
		onAccount := false
		for _, z := range f.zones {
			if body.Hostname == z || strings.HasSuffix(body.Hostname, "."+z) {
				onAccount = true
			}
		}
		if !onAccount {
			refuse(w, http.StatusBadRequest, 100116, "Could not find zone for "+body.Hostname)
			return
		}
		if f.script == nil || body.Service != workerScript {
			refuse(w, http.StatusBadRequest, 10007, "This Worker does not exist on your account.")
			return
		}
		f.nextDomain++
		id := "dom" + strconv.Itoa(f.nextDomain)
		f.domains[id] = body.Hostname
		reply(w, map[string]string{"id": id, "hostname": body.Hostname, "service": body.Service}, nil)

	case route == "GET workers/domains":
		q := r.URL.Query()
		list := []map[string]string{}
		for id, host := range f.domains {
			if host == q.Get("hostname") && q.Get("service") == workerScript {
				list = append(list, map[string]string{"id": id, "hostname": host, "service": workerScript})
			}
		}
		reply(w, list, nil)

	case strings.HasPrefix(route, "DELETE workers/domains/"):
		id := strings.TrimPrefix(route, "DELETE workers/domains/")
		if _, ok := f.domains[id]; !ok {
			refuse(w, http.StatusNotFound, 100114, "Domain not found")
			return
		}
		delete(f.domains, id)
		reply(w, nil, nil)

	default:
		refuse(w, http.StatusNotFound, 7003, "No route for that URI")
	}
}

func parseScript(r *http.Request) (*fakeScript, error) {
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		return nil, err
	}
	s := &fakeScript{}
	meta := r.MultipartForm.Value["metadata"]
	if len(meta) != 1 {
		return nil, fmt.Errorf("no metadata part")
	}
	if err := json.Unmarshal([]byte(meta[0]), &s.metadata); err != nil {
		return nil, err
	}
	fhs := r.MultipartForm.File[s.metadata.MainModule]
	if len(fhs) != 1 {
		return nil, fmt.Errorf("no part for main_module %q", s.metadata.MainModule)
	}
	fh := fhs[0]
	file, err := fh.Open()
	if err != nil {
		return nil, err
	}
	defer file.Close()
	s.module, _ = io.ReadAll(file)
	return s, nil
}

func TestCloudflareConnectFreshAccount(t *testing.T) {
	f := newFakeCF(t)
	cfg, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err != nil {
		t.Fatal(err)
	}

	// The link is the Worker's own workers.dev URL on the account's
	// subdomain.
	if want := "https://" + cfg.Script + "." + f.subdomain + ".workers.dev"; cfg.URL != want {
		t.Errorf("URL = %q, want %q", cfg.URL, want)
	}
	if cfg.AccountID != "acc1" || cfg.Domain != "" {
		t.Errorf("config = %+v", cfg)
	}
	if len(cfg.Secret) < 40 {
		t.Errorf("secret %q is too short to be 256 bits", cfg.Secret)
	}
	if !f.bucket || f.lifecycle == nil || !f.workersDev {
		t.Errorf("bucket %v, lifecycle %s, workers.dev %v", f.bucket, f.lifecycle, f.workersDev)
	}

	s := f.script
	if s == nil {
		t.Fatal("no Worker uploaded")
	}
	if !bytes.Equal(s.module, workerJS) {
		t.Error("uploaded module is not the embedded worker.js")
	}
	if s.secret() != cfg.Secret {
		t.Errorf("Worker's UPLOAD_SECRET %q is not the config's %q", s.secret(), cfg.Secret)
	}
	var boundBucket string
	for _, b := range s.metadata.Bindings {
		if b.Type == "r2_bucket" && b.Name == "BUCKET" {
			boundBucket = b.BucketName
		}
	}
	if boundBucket != cfg.Bucket {
		t.Errorf("BUCKET bound to %q, want %q", boundBucket, cfg.Bucket)
	}
}

func TestCloudflareConnectAgainReplacesTheSecretAndKeepsTheBucket(t *testing.T) {
	f := newFakeCF(t)
	first, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err != nil {
		t.Fatal(err)
	}
	f.objects["shares/abc/manifest.json"] = true

	second, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err != nil {
		t.Fatalf("connecting again: %v", err)
	}
	if second.Secret == first.Secret {
		t.Error("connecting again kept the old secret")
	}
	if f.script.secret() != second.Secret {
		t.Error("the Worker does not have the new secret")
	}
	if !f.objects["shares/abc/manifest.json"] {
		t.Error("connecting again lost what was in the bucket")
	}
	if second.URL != first.URL {
		t.Errorf("URL changed from %q to %q", first.URL, second.URL)
	}
}

func TestCloudflareConnectCustomDomain(t *testing.T) {
	f := newFakeCF(t)
	cfg, err := f.cf().Connect(context.Background(), fakeToken, " https://Share.Example.com/some/path ")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.URL != "https://share.example.com" || cfg.Domain != "share.example.com" {
		t.Errorf("URL %q, domain %q", cfg.URL, cfg.Domain)
	}
	if len(f.domains) != 1 {
		t.Errorf("domains attached = %v", f.domains)
	}
	if f.workersDev || f.called("POST /accounts/acc1/workers/scripts/"+cfg.Script+"/subdomain") {
		t.Error("workers.dev was turned on for a custom domain")
	}
}

func TestCloudflareConnectDomainOffTheAccount(t *testing.T) {
	f := newFakeCF(t)
	_, err := f.cf().Connect(context.Background(), fakeToken, "share.elsewhere.org")
	if err == nil {
		t.Fatal("connected on a domain whose zone is not on the account")
	}
	if !strings.Contains(err.Error(), "same Cloudflare account") || !strings.Contains(err.Error(), "Could not find zone") {
		t.Errorf("error does not say why: %v", err)
	}
}

func TestCloudflareConnectRefusesWhatIsNotADomain(t *testing.T) {
	for _, d := range []string{"localhost", "not a domain", "exa_mple.com", "-bad.example.com", "https://"} {
		f := newFakeCF(t)
		if _, err := f.cf().Connect(context.Background(), fakeToken, d); err == nil {
			t.Errorf("%q: connected", d)
		}
		if len(f.calls) != 0 {
			t.Errorf("%q: called Cloudflare before checking the domain: %v", d, f.calls)
		}
	}
}

func TestCloudflareConnectRefusesMultipleAccounts(t *testing.T) {
	f := newFakeCF(t)
	f.accounts = append(f.accounts, map[string]string{"id": "acc2", "name": "Work"})
	_, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err == nil {
		t.Fatal("connected with a token on two accounts")
	}
	if !strings.Contains(err.Error(), "one account") {
		t.Errorf("error does not say to limit the token: %v", err)
	}
	if f.bucket || f.script != nil {
		t.Error("set something up before refusing")
	}
}

func TestCloudflareConnectWithNoAccount(t *testing.T) {
	f := newFakeCF(t)
	f.accounts = nil
	if _, err := f.cf().Connect(context.Background(), fakeToken, ""); err == nil {
		t.Fatal("connected with a token that sees no account")
	}
}

func TestCloudflareConnectWithoutWorkersDevSubdomain(t *testing.T) {
	f := newFakeCF(t)
	f.subdomain = ""
	_, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err == nil {
		t.Fatal("connected with no workers.dev subdomain")
	}
	if !strings.Contains(err.Error(), "workers.dev subdomain") || !strings.Contains(err.Error(), "custom domain") {
		t.Errorf("error does not say what to do: %v", err)
	}

	// A custom domain does not need one.
	if _, err := f.cf().Connect(context.Background(), fakeToken, "share.example.com"); err != nil {
		t.Errorf("custom domain without a workers.dev subdomain: %v", err)
	}
}

func TestCloudflareConnectWhenR2IsNotEnabled(t *testing.T) {
	f := newFakeCF(t)
	f.r2Disabled = true
	_, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err == nil {
		t.Fatal("connected without R2")
	}
	if !strings.Contains(err.Error(), "R2 isn't enabled") {
		t.Errorf("error does not say R2 needs turning on: %v", err)
	}
	if f.script != nil {
		t.Error("uploaded the Worker without a bucket")
	}
}

func TestCloudflareConnectRefusedTokenNeverShowsTheToken(t *testing.T) {
	f := newFakeCF(t)
	wrong := fakeToken + "-revoked"
	_, err := f.cf().Connect(context.Background(), wrong, "")
	if err == nil {
		t.Fatal("connected with a refused token")
	}
	if !strings.Contains(err.Error(), "Cloudflare refused the token") || !strings.Contains(err.Error(), "Invalid API Token") {
		t.Errorf("error does not say the token was refused: %v", err)
	}
	if strings.Contains(err.Error(), fakeToken) {
		t.Errorf("error shows the token: %v", err)
	}
}

func TestCloudflareDisconnectDeletesEverything(t *testing.T) {
	f := newFakeCF(t)
	cfg, err := f.cf().Connect(context.Background(), fakeToken, "share.example.com")
	if err != nil {
		t.Fatal(err)
	}
	cfg.URL = f.srv.URL // the fake plays the deployed Worker too
	f.objects["shares/a/manifest.json"] = true
	f.objects["shares/a/r1/index.html"] = true
	// Keys the Worker does not reach, more than one listing page of them,
	// so the bucket only empties over the API.
	for i := range 5 {
		f.objects["stray/"+strconv.Itoa(i)] = true
	}

	if err := f.cf().Disconnect(context.Background(), fakeToken, cfg); err != nil {
		t.Fatal(err)
	}
	if !f.called("DELETE /_admin/shares") {
		t.Error("did not delete the shares through the Worker")
	}
	if len(f.domains) != 0 {
		t.Errorf("domains still attached: %v", f.domains)
	}
	if f.script != nil {
		t.Error("Worker not deleted")
	}
	if f.bucket || len(f.objects) != 0 {
		t.Errorf("bucket %v, objects %v", f.bucket, f.objects)
	}
}

func TestCloudflareDisconnectWhenTheWorkerDoesNotAnswer(t *testing.T) {
	f := newFakeCF(t)
	cfg, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err != nil {
		t.Fatal(err)
	}
	cfg.URL = f.srv.URL
	cfg.Secret = "a secret the Worker no longer takes"
	f.objects["shares/a/manifest.json"] = true

	if err := f.cf().Disconnect(context.Background(), fakeToken, cfg); err != nil {
		t.Fatal(err)
	}
	if f.script != nil || f.bucket {
		t.Errorf("Worker %v, bucket %v left behind", f.script != nil, f.bucket)
	}
}

func TestCloudflareDisconnectWhenAlreadyGone(t *testing.T) {
	f := newFakeCF(t)
	cfg := Config{
		Provider: "cloudflare", URL: f.srv.URL, Secret: "s",
		AccountID: "acc1", Script: workerScript, Bucket: shareBucket, Domain: "share.example.com",
	}
	if err := f.cf().Disconnect(context.Background(), fakeToken, cfg); err != nil {
		t.Fatalf("nothing to delete: %v", err)
	}
}

func TestCloudflareDisconnectCarriesOnAndReportsTheFirstFailure(t *testing.T) {
	f := newFakeCF(t)
	cfg, err := f.cf().Connect(context.Background(), fakeToken, "")
	if err != nil {
		t.Fatal(err)
	}
	cfg.URL = f.srv.URL
	f.failScriptDelete = true

	err = f.cf().Disconnect(context.Background(), fakeToken, cfg)
	if err == nil || !strings.Contains(err.Error(), "deleting the Worker") {
		t.Fatalf("err = %v", err)
	}
	if f.bucket {
		t.Error("stopped before deleting the bucket")
	}
}

func TestCloudflareDisconnectChecksTheTokenBeforeDeletingAnything(t *testing.T) {
	cases := []struct {
		name  string
		token string
		other bool // the token is good, but on another account
	}{
		{"refused token", fakeToken + "-typo", false},
		{"token on another account", fakeToken, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeCF(t)
			cfg, err := f.cf().Connect(context.Background(), fakeToken, "")
			if err != nil {
				t.Fatal(err)
			}
			cfg.URL = f.srv.URL
			f.objects["shares/a/manifest.json"] = true
			if tc.other {
				f.accounts = []map[string]string{{"id": "acc2", "name": "Work"}}
			}

			if err := f.cf().Disconnect(context.Background(), tc.token, cfg); err == nil {
				t.Fatal("disconnected")
			}
			if f.called("DELETE /_admin/shares") {
				t.Error("emptied the bucket through the Worker before checking the token")
			}
			if !f.objects["shares/a/manifest.json"] || f.script == nil || !f.bucket {
				t.Errorf("deleted something: objects %v, Worker %v, bucket %v", f.objects, f.script != nil, f.bucket)
			}
		})
	}
}
