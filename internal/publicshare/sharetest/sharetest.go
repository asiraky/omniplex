// Package sharetest is an in-memory share host for tests: the admin and
// public protocol of worker/worker.js, in Go, behind httptest. It keeps the
// Worker's rules (secret, ID and path checks, manifest validation, expiry,
// the one dead-link 404) so a test that passes here would pass against the
// real host.
package sharetest

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asiraky/omniplex/internal/publicshare"
)

// Secret is the secret every Host takes.
const Secret = "test-secret"

const deadLink = "This link has expired or is not valid."

// Host is a running in-memory share host.
type Host struct {
	*httptest.Server

	mu        sync.Mutex
	objects   map[string]object // R2 key -> object, as the Worker lays them out
	requests  []string
	failWith  int
	failNext  int
	failCount int
}

type object struct {
	data        []byte
	contentType string
}

// New starts a host, closed when the test ends.
func New(t testing.TB) *Host {
	h := &Host{objects: map[string]object{}}
	h.Server = httptest.NewServer(http.HandlerFunc(h.serve))
	t.Cleanup(h.Close)
	return h
}

// Config is the config Omniplex would have saved after setting this host up.
func (h *Host) Config() publicshare.Config {
	return publicshare.Config{Provider: "cloudflare", URL: h.URL, Secret: Secret}
}

// Files is the live revision of share id, path -> content. Empty when the
// share has no manifest.
func (h *Host) Files(id string) map[string]string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := map[string]string{}
	m, ok := h.manifest(id)
	if !ok {
		return out
	}
	prefix := revPrefix(id, m.Rev)
	for k, o := range h.objects {
		if p, ok := strings.CutPrefix(k, prefix); ok {
			out[p] = string(o.data)
		}
	}
	return out
}

// Manifest is share id's manifest, if it has one.
func (h *Host) Manifest(id string) (publicshare.Manifest, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.manifest(id)
}

// Has reports whether anything at all is stored under share id: any
// revision's files or the manifest.
func (h *Host) Has(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k := range h.objects {
		if strings.HasPrefix(k, "shares/"+id+"/") {
			return true
		}
	}
	return false
}

// FailWith makes every admin call answer status until FailWith(0).
func (h *Host) FailWith(status int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.failWith = status
	h.failCount = 0
}

// FailNext makes the next n admin calls answer status, then behave.
func (h *Host) FailNext(n, status int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.failWith = status
	h.failCount = n
}

// Requests is "METHOD /path" of every admin call so far, in order, with the
// path as sent (still escaped).
func (h *Host) Requests() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.requests...)
}

// Keys is every key stored, sorted, for tests that check what is left over.
func (h *Host) Keys() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	keys := make([]string, 0, len(h.objects))
	for k := range h.objects {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (h *Host) manifest(id string) (publicshare.Manifest, bool) {
	o, ok := h.objects[manifestKey(id)]
	if !ok {
		return publicshare.Manifest{}, false
	}
	var m publicshare.Manifest
	if json.Unmarshal(o.data, &m) != nil {
		return publicshare.Manifest{}, false
	}
	return m, true
}

func manifestKey(id string) string { return "shares/" + id + "/manifest.json" }

func revPrefix(id string, rev int) string {
	return "shares/" + id + "/r" + strconv.Itoa(rev) + "/"
}

func (h *Host) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")

	raw := r.URL.EscapedPath()
	if rest, ok := strings.CutPrefix(raw, "/_admin/"); ok {
		h.admin(w, r, rest)
		return
	}
	h.public(w, r, raw)
}

func (h *Host) admin(w http.ResponseWriter, r *http.Request, rest string) {
	h.mu.Lock()
	h.requests = append(h.requests, r.Method+" /_admin/"+rest)
	fail := h.failWith
	if fail != 0 && h.failCount > 0 {
		h.failCount--
		if h.failCount == 0 {
			h.failWith = 0
		}
	}
	h.mu.Unlock()
	if fail != 0 {
		http.Error(w, "failing on purpose: "+http.StatusText(fail), fail)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+Secret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	segs, ok := decode(rest)
	if !ok {
		http.Error(w, "bad path", http.StatusBadRequest)
		return
	}
	switch {
	case len(segs) == 1 && segs[0] == "ping" && r.Method == http.MethodGet:
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true}`)
		return
	case len(segs) == 1 && segs[0] == "shares" && r.Method == http.MethodDelete:
		h.deletePrefix("shares/")
		w.WriteHeader(http.StatusNoContent)
		return
	case len(segs) < 2 || segs[0] != "shares":
		deadLinkReply(w)
		return
	}

	id := segs[1]
	if !publicshare.IDPattern.MatchString(id) {
		http.Error(w, "bad id", http.StatusBadRequest)
		return
	}
	switch {
	case len(segs) == 2 && r.Method == http.MethodDelete:
		h.mu.Lock()
		delete(h.objects, manifestKey(id))
		h.mu.Unlock()
		h.deletePrefix("shares/" + id + "/")
		w.WriteHeader(http.StatusNoContent)
	case len(segs) == 3 && segs[2] == "manifest" && r.Method == http.MethodPut:
		body, err := io.ReadAll(r.Body)
		if err != nil || !validManifest(body) {
			http.Error(w, "bad manifest", http.StatusBadRequest)
			return
		}
		h.put(manifestKey(id), body, "application/json")
		w.WriteHeader(http.StatusNoContent)
	case len(segs) >= 3 && strings.HasPrefix(segs[2], "r"):
		rev, err := strconv.Atoi(segs[2][1:])
		if err != nil || rev < 1 || strconv.Itoa(rev) != segs[2][1:] {
			http.Error(w, "bad revision", http.StatusBadRequest)
			return
		}
		switch {
		case len(segs) == 3 && r.Method == http.MethodDelete:
			h.deletePrefix(revPrefix(id, rev))
			w.WriteHeader(http.StatusNoContent)
		case len(segs) > 3 && r.Method == http.MethodPut:
			path := strings.Join(segs[3:], "/")
			if !publicshare.ValidPath(path) {
				http.Error(w, "bad path", http.StatusBadRequest)
				return
			}
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			h.put(revPrefix(id, rev)+path, body, r.Header.Get("Content-Type"))
			w.WriteHeader(http.StatusNoContent)
		default:
			deadLinkReply(w)
		}
	default:
		deadLinkReply(w)
	}
}

// validManifest applies the Worker's checks: v 1, rev a whole number of at
// least 1, entry a safe path, expiresAt a number.
func validManifest(body []byte) bool {
	var m struct {
		V         *float64 `json:"v"`
		Rev       *float64 `json:"rev"`
		Entry     *string  `json:"entry"`
		ExpiresAt *float64 `json:"expiresAt"`
	}
	if json.Unmarshal(body, &m) != nil {
		return false
	}
	return m.V != nil && *m.V == 1 &&
		m.Rev != nil && *m.Rev >= 1 && *m.Rev == float64(int(*m.Rev)) &&
		m.Entry != nil && publicshare.ValidPath(*m.Entry) &&
		m.ExpiresAt != nil
}

func (h *Host) public(w http.ResponseWriter, r *http.Request, raw string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		deadLinkReply(w)
		return
	}
	if raw == "/robots.txt" {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		io.WriteString(w, "User-agent: *\nDisallow: /\n")
		return
	}
	segs, ok := decode(strings.TrimPrefix(raw, "/"))
	if !ok || len(segs) == 0 || !publicshare.IDPattern.MatchString(segs[0]) {
		deadLinkReply(w)
		return
	}
	id := segs[0]

	h.mu.Lock()
	m, ok := h.manifest(id)
	h.mu.Unlock()
	if !ok || time.Now().UnixMilli() > m.ExpiresAt {
		deadLinkReply(w)
		return
	}

	if len(segs) == 1 || (len(segs) == 2 && segs[1] == "") {
		redirect(w, r, "/"+id+"/"+escapePath(m.Entry))
		return
	}
	path := strings.Join(segs[1:], "/")
	if strings.HasSuffix(path, "/") {
		path += "index.html"
	}
	if !publicshare.ValidPath(path) {
		deadLinkReply(w)
		return
	}

	h.mu.Lock()
	o, found := h.objects[revPrefix(id, m.Rev)+path]
	_, isDir := h.objects[revPrefix(id, m.Rev)+path+"/index.html"]
	h.mu.Unlock()
	switch {
	case found:
		serveObject(w, r, o)
	case isDir:
		redirect(w, r, "/"+id+"/"+escapePath(path)+"/")
	default:
		deadLinkReply(w)
	}
}

func serveObject(w http.ResponseWriter, r *http.Request, o object) {
	ct := o.contentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	hd := w.Header()
	hd.Set("Content-Type", ct)
	hd.Set("Cache-Control", "private, no-cache")
	hd.Set("Access-Control-Allow-Origin", "*")
	hd.Set("ETag", `"`+strconv.Itoa(len(o.data))+"-"+strconv.FormatUint(uint64(hash(o.data)), 16)+`"`)
	if activeContent(ct) {
		hd.Set("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads")
	}
	// ServeContent gives the Worker's ETag/304 and Range behaviour.
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(o.data))
}

func activeContent(ct string) bool {
	mt := strings.ToLower(strings.TrimSpace(strings.SplitN(ct, ";", 2)[0]))
	switch mt {
	case "text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml":
		return true
	}
	return strings.HasSuffix(mt, "+xml")
}

func hash(b []byte) uint32 {
	h := uint32(2166136261)
	for _, c := range b {
		h ^= uint32(c)
		h *= 16777619
	}
	return h
}

func redirect(w http.ResponseWriter, r *http.Request, to string) {
	if r.URL.RawQuery != "" {
		to += "?" + r.URL.RawQuery
	}
	w.Header().Set("Location", to)
	w.WriteHeader(http.StatusFound)
}

func deadLinkReply(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	io.WriteString(w, deadLink)
}

func (h *Host) put(key string, data []byte, contentType string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.objects[key] = object{data: data, contentType: contentType}
}

func (h *Host) deletePrefix(prefix string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k := range h.objects {
		if strings.HasPrefix(k, prefix) {
			delete(h.objects, k)
		}
	}
}

// decode splits an escaped path on "/" and unescapes each segment, as the
// Worker does, so an escaped "/" inside a name stays part of that segment.
func decode(escaped string) ([]string, bool) {
	segs := strings.Split(escaped, "/")
	for i, s := range segs {
		d, err := url.PathUnescape(s)
		if err != nil {
			return nil, false
		}
		segs[i] = d
	}
	return segs, true
}

func escapePath(p string) string {
	segs := strings.Split(p, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return strings.Join(segs, "/")
}
