// Package publicshare puts share snapshots where anyone with the link can
// open them, off the tailnet, while the machine is off.
//
// A share host is a small Worker (worker/worker.js, shipped inside the
// binary) in front of a bucket. Omniplex talks to it over the admin protocol
// below, authenticated with a secret Omniplex generated when it set the host
// up. The secret can put, replace and delete shares and nothing else; it is
// not a provider API token. Client is the one place that uploads and deletes,
// so another provider only needs its own setup (cloudflare.go is the only one
// now) and a host that speaks the same protocol.
//
// Admin protocol, every request with "Authorization: Bearer <secret>":
//
//	GET    /_admin/ping                         200 {"ok":true}
//	PUT    /_admin/shares/<id>/r<rev>/<path>    one file; body is the bytes, Content-Type is kept
//	PUT    /_admin/shares/<id>/manifest         Manifest JSON; makes rev <rev> the live one
//	DELETE /_admin/shares/<id>/r<rev>           deletes one revision's files
//	DELETE /_admin/shares/<id>                  deletes the manifest first (the link dies), then every file
//	DELETE /_admin/shares                       deletes every share
//
// Public: GET /<id>/<path> serves the live revision while the manifest
// exists and has not expired. Everything else is the same plain 404.
package publicshare

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// UserAgent goes on every request Omniplex sends to a host or to Cloudflare.
// workers.dev runs Browser Integrity Check, which can refuse a default
// library User-Agent (error 1010).
const UserAgent = "Omniplex-share/1 (+https://github.com/asiraky/omniplex)"

// MaxFileBytes is the largest single file a host takes. Workers refuse
// request bodies over 100 MB on the free plan.
const MaxFileBytes = 95 << 20

var (
	ErrFileTooLarge = errors.New("a file in it is over 95 MB, the most a public link can hold per file")
	// ErrUnauthorized is the host refusing the secret.
	ErrUnauthorized = errors.New("the share host refused Omniplex's secret")
)

// IDPattern is what a share ID looks like: 16 random bytes, base64url.
var IDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// NewID returns a link's only secret: 128 random bits, 22 base64url
// characters.
func NewID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// Config is all Omniplex keeps once a host is set up.
type Config struct {
	Provider string `json:"provider"` // "cloudflare"
	// URL is the origin links are served from, without a trailing slash:
	// https://omniplex-share.<sub>.workers.dev or https://<domain>.
	URL    string `json:"url"`
	Secret string `json:"secret"`
	// Where the host lives, so disconnecting can delete it.
	AccountID string `json:"accountId,omitempty"`
	Script    string `json:"script,omitempty"`
	Bucket    string `json:"bucket,omitempty"`
	Domain    string `json:"domain,omitempty"`
}

// Load reads the config at path. ok is false when there is none.
func Load(path string) (c Config, ok bool, err error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return Config{}, false, nil
	}
	if err != nil {
		return Config{}, false, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return Config{}, false, fmt.Errorf("public sharing config %s: %w", path, err)
	}
	if c.URL == "" || c.Secret == "" {
		return Config{}, false, fmt.Errorf("public sharing config %s: no url or secret", path)
	}
	return c, true, nil
}

// Save writes the config at path, 0600, whole or not at all.
func Save(path string, c Config) error {
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	// CreateTemp makes the file 0600, so the secret is never readable by
	// anyone else, even for the moment before the rename.
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	_, err = f.Write(append(b, '\n'))
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp)
	}
	return err
}

// Remove deletes the config at path. A missing file is not an error.
func Remove(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// ValidPath reports whether p is a path the host takes: slash-separated
// segments, none empty, none starting with a dot (which also rules out "."
// and ".."), no backslash or NUL.
func ValidPath(p string) bool {
	if p == "" {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg[0] == '.' || strings.ContainsAny(seg, "\\\x00") {
			return false
		}
	}
	return true
}

// escapePath percent-escapes each segment of a valid path, so a name with
// "#", "?", "%" or spaces reaches the host as the same name.
func escapePath(p string) string {
	segs := strings.Split(p, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return strings.Join(segs, "/")
}

// Manifest is what the host reads on every request to a link.
type Manifest struct {
	V         int    `json:"v"` // 1
	Rev       int    `json:"rev"`
	Entry     string `json:"entry"`     // slash-separated, relative to the share
	ExpiresAt int64  `json:"expiresAt"` // unix millis
}

// File is one file of a share.
type File struct {
	Path        string // slash-separated, relative to the share
	ContentType string
	Size        int64
	Open        func() (io.ReadCloser, error)
}

// Client uploads and deletes shares on a host.
type Client struct {
	cfg  Config
	http *http.Client
}

// NewClient talks to the host cfg names. hc nil is http.DefaultClient.
//
// The client never follows a redirect. A host or custom domain that
// redirects is misconfigured: following it would send the secret on to
// wherever it points, and a 301 turns a PUT into a GET whose 200 would read
// as a successful upload. A copy of hc is used, so the caller's is left as
// it was.
func NewClient(cfg Config, hc *http.Client) *Client {
	if hc == nil {
		hc = http.DefaultClient
	}
	noRedirects := *hc
	noRedirects.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{cfg: cfg, http: &noRedirects}
}

// Config is the config the client was made with.
func (c *Client) Config() Config { return c.cfg }

// LinkURL is the link to share id: <URL>/<id>/.
func (c *Client) LinkURL(id string) string { return c.cfg.URL + "/" + id + "/" }

// Ping checks the host is there and takes the secret.
func (c *Client) Ping(ctx context.Context) error {
	body, err := c.send(ctx, http.MethodGet, "/_admin/ping", nil, 1)
	if err != nil {
		return err
	}
	// Anything that answers 200 to everything would pass a status check, so
	// the reply has to be the host's.
	var r struct {
		OK bool `json:"ok"`
	}
	if json.Unmarshal(body, &r) != nil || !r.OK {
		return fmt.Errorf("%s is not an Omniplex share host", c.cfg.URL)
	}
	return nil
}

// Publish tunables. Vars so tests can make retries instant.
var (
	uploadWorkers = 4
	uploadTries   = 3
	retryBackoff  = 500 * time.Millisecond
)

// Publish clears revision m.Rev of share id, uploads files as that revision,
// a few at a time with retries, then the manifest, which makes them live,
// then deletes revision m.Rev-1. A file over MaxFileBytes fails it before
// anything is sent.
func (c *Client) Publish(ctx context.Context, id string, m Manifest, files []File) error {
	if !IDPattern.MatchString(id) {
		return fmt.Errorf("share id %q is not valid", id)
	}
	if m.Rev < 1 {
		return fmt.Errorf("share revision %d is not valid", m.Rev)
	}
	if !ValidPath(m.Entry) {
		return fmt.Errorf("share entry %q is not a path a public link can hold", m.Entry)
	}
	for _, f := range files {
		if f.Size > MaxFileBytes {
			return fmt.Errorf("%s: %w", f.Path, ErrFileTooLarge)
		}
		if !ValidPath(f.Path) {
			return fmt.Errorf("%q is not a path a public link can hold", f.Path)
		}
	}
	m.V = 1
	manifest, err := json.Marshal(m)
	if err != nil {
		return err
	}

	rev := "/_admin/shares/" + id + "/r" + strconv.Itoa(m.Rev)
	// An earlier attempt at this revision that failed part way left some of
	// its files behind. Uploading on top would merge into them, so a file
	// since removed from the share would still be served once the manifest
	// goes in. Starting from an empty revision is the only way to be sure.
	if _, err := c.send(ctx, http.MethodDelete, rev, nil, uploadTries); err != nil {
		return fmt.Errorf("clearing an earlier attempt: %w", err)
	}
	if err := c.uploadAll(ctx, rev, files); err != nil {
		return err
	}
	if _, err := c.send(ctx, http.MethodPut, "/_admin/shares/"+id+"/manifest", jsonBody(manifest), uploadTries); err != nil {
		return fmt.Errorf("making the link live: %w", err)
	}
	// The new revision is live once the manifest is in, so failing to tidy
	// the old one only leaves stray files that deleting the share removes.
	if m.Rev > 1 {
		c.send(ctx, http.MethodDelete, "/_admin/shares/"+id+"/r"+strconv.Itoa(m.Rev-1), nil, uploadTries)
	}
	return nil
}

// uploadAll puts every file under prefix, uploadWorkers at a time. The first
// failure stops the rest.
func (c *Client) uploadAll(ctx context.Context, prefix string, files []File) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var (
		next     = make(chan File)
		wg       sync.WaitGroup
		once     sync.Once
		firstErr error
	)
	for range min(uploadWorkers, len(files)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for f := range next {
				if _, err := c.send(ctx, http.MethodPut, prefix+"/"+escapePath(f.Path), fileBody(f), uploadTries); err != nil {
					once.Do(func() {
						firstErr = fmt.Errorf("uploading %s: %w", f.Path, err)
						cancel()
					})
				}
			}
		}()
	}
feed:
	for _, f := range files {
		select {
		case next <- f:
		case <-ctx.Done():
			break feed
		}
	}
	close(next)
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

// Delete kills the link and deletes its files. A share the host never had is
// not an error.
func (c *Client) Delete(ctx context.Context, id string) error {
	if !IDPattern.MatchString(id) {
		return fmt.Errorf("share id %q is not valid", id)
	}
	_, err := c.send(ctx, http.MethodDelete, "/_admin/shares/"+id, nil, uploadTries)
	var he *HostError
	if errors.As(err, &he) && he.Status == http.StatusNotFound {
		return nil
	}
	return err
}

// DeleteAll deletes every share on the host.
func (c *Client) DeleteAll(ctx context.Context) error {
	_, err := c.send(ctx, http.MethodDelete, "/_admin/shares", nil, uploadTries)
	return err
}

// HostError is the host answering with a status Omniplex did not want. Text
// is what it said, trimmed, so the user can see why.
type HostError struct {
	Status int
	Text   string
}

func (e *HostError) Error() string {
	msg := fmt.Sprintf("the share host answered %d %s", e.Status, http.StatusText(e.Status))
	if e.Text != "" {
		msg += ": " + e.Text
	}
	return msg
}

// requestBody makes a fresh body for each attempt.
type requestBody struct {
	contentType string
	size        int64
	open        func() (io.ReadCloser, error)
}

func jsonBody(b []byte) *requestBody {
	return &requestBody{
		contentType: "application/json",
		size:        int64(len(b)),
		open:        func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(b)), nil },
	}
}

func fileBody(f File) *requestBody {
	ct := f.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	return &requestBody{contentType: ct, size: f.Size, open: f.Open}
}

// maxErrorText caps how much of a host's error reply reaches the user.
const maxErrorText = 300

// send makes one admin call, trying up to tries times while the failure is
// one that might pass: a network error, a 5xx or a 429. It returns the
// reply body of a 2xx; anything else, a redirect included, is an error.
func (c *Client) send(ctx context.Context, method, path string, body *requestBody, tries int) ([]byte, error) {
	var err error
	for attempt := range tries {
		if attempt > 0 {
			select {
			case <-time.After(time.Duration(attempt) * retryBackoff):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		var reply []byte
		var retry bool
		reply, retry, err = c.sendOnce(ctx, method, path, body)
		if err == nil {
			return reply, nil
		}
		if !retry || ctx.Err() != nil {
			break
		}
	}
	return nil, err
}

func (c *Client) sendOnce(ctx context.Context, method, path string, body *requestBody) (reply []byte, retry bool, err error) {
	req, err := http.NewRequestWithContext(ctx, method, c.cfg.URL+path, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Authorization", "Bearer "+c.cfg.Secret)
	req.Header.Set("User-Agent", UserAgent)
	if method == http.MethodGet {
		req.Header.Set("Accept", "application/json")
	}
	if body != nil {
		// The host stores the body as it streams in, which needs its length
		// up front, so it is never sent chunked.
		req.Header.Set("Content-Type", body.contentType)
		req.ContentLength = body.size
		if body.size == 0 {
			req.Body = http.NoBody
		} else {
			rc, err := body.open()
			if err != nil {
				return nil, false, err
			}
			req.Body = rc
		}
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, ctx.Err() == nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return nil, false, ErrUnauthorized
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		if err != nil {
			return nil, true, err
		}
		return b, false, nil
	}
	text := strings.TrimSpace(string(b))
	if len(text) > maxErrorText {
		text = strings.ToValidUTF8(text[:maxErrorText], "") + "…"
	}
	// A redirect is never followed (see NewClient), so it lands here as an
	// error. Where it points says more than its body.
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		text = "it redirects instead of answering, so the URL is not the share host's"
		if loc := resp.Header.Get("Location"); loc != "" {
			text = "it redirects to " + loc + " instead of answering, so the URL is not the share host's"
		}
	}
	retry = resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests
	return nil, retry, &HostError{Status: resp.StatusCode, Text: text}
}
