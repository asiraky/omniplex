package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/publicshare"
)

// Public sharing: Settings → Public sharing connects a share host on the
// user's Cloudflare account, and from then on Share publishes there, so a
// link opens for anyone, off the tailnet, with the machine off. The pasted
// token is used for the one call and never kept, logged or sent back; only
// the host's URL and secret are, in the config file.

const noPublicSharing = "this server does not have public sharing"

const (
	// maxPublicSharingBody bounds a connect or disconnect request: a token
	// and a domain.
	maxPublicSharingBody = 8 << 10
	// connectTimeout bounds setting a host up or tearing it down: a bucket,
	// a Worker upload, a domain.
	connectTimeout = 3 * time.Minute
	// pingTimeout bounds one check that the host answers.
	pingTimeout = 10 * time.Second
)

// A new Worker can take a while to answer on its workers.dev URL or a
// custom domain. Connecting waits up to connectPingWait for it, checking
// every connectPingEvery. Tests shorten both.
var (
	connectPingWait  = 15 * time.Second
	connectPingEvery = 2 * time.Second
)

const hostNotAnswering = "Connected, but the share host isn't answering yet. New links may take a minute to start working; use Test to check."

// hostname is a domain the user may put the host on: plain labels, at least
// two of them.
var hostname = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)

func (s *Server) routePublicSharing(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/public-sharing", s.handlePublicSharing)
	mux.HandleFunc("POST /api/public-sharing", s.handleConnectPublicSharing)
	mux.HandleFunc("DELETE /api/public-sharing", s.handleDisconnectPublicSharing)
	mux.HandleFunc("POST /api/public-sharing/test", s.handleTestPublicSharing)
}

// initPublicSharing loads the saved host, if there is one, and lets purging
// a thread delete its public links.
func (s *Server) initPublicSharing(o Options) {
	s.shareConfig = o.PublicShareConfig
	s.cloudflare = o.Cloudflare
	s.shareLocks = keyLocks{m: map[string]*keyLock{}}
	if s.shareConfig != "" {
		cfg, ok, err := publicshare.Load(s.shareConfig)
		switch {
		case err != nil:
			s.logf("public sharing: reading %s: %v", s.shareConfig, err)
		case ok:
			s.sharePub = publicshare.NewClient(cfg, s.shareHTTP)
		}
	}
	if s.artefacts != nil {
		s.artefacts.SetPublicRemover(s.removePublic)
	}
}

// sharePublisher is the connected share host, nil when there is none.
func (s *Server) sharePublisher() *publicshare.Client {
	s.shareMu.Lock()
	defer s.shareMu.Unlock()
	return s.sharePub
}

func (s *Server) setSharePublisher(c *publicshare.Client) {
	s.shareMu.Lock()
	defer s.shareMu.Unlock()
	s.sharePub = c
}

// onHost reports whether p was published to the host c talks to. A share
// published to a host since disconnected is not c's to update or delete.
func onHost(c *publicshare.Client, p *artefact.Public) bool {
	return c != nil && p != nil && p.URL == c.LinkURL(p.ID)
}

// livePublic reports whether p is on the connected host and still served
// there: the only public copy that is shown as a share's link, or updated in
// place. One that has run out stays dead; sharing again makes a new link.
func livePublic(c *publicshare.Client, p *artefact.Public, now time.Time) bool {
	return onHost(c, p) && !p.Expired(now)
}

// removePublic deletes a public copy when its thread is purged.
func (s *Server) removePublic(ctx context.Context, p artefact.Public) error {
	c := s.sharePublisher()
	if !onHost(c, &p) {
		return nil
	}
	if err := c.Delete(ctx, p.ID); err != nil {
		s.logf("public sharing: deleting a purged thread's link: %v", err)
		return err
	}
	return nil
}

func (s *Server) publicSharingState() map[string]any {
	out := map[string]any{"connected": false, "url": "", "domain": "", "tokenUrl": publicshare.TokenURL}
	if c := s.sharePublisher(); c != nil {
		cfg := c.Config()
		out["connected"], out["url"], out["domain"] = true, cfg.URL, cfg.Domain
	}
	return out
}

func (s *Server) handlePublicSharing(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.publicSharingState())
}

// handleConnectPublicSharing sets a host up with the token the user pasted.
// It runs to the end even if the phone that asked drops off: half a setup
// is worse than one the user did not see finish.
func (s *Server) handleConnectPublicSharing(w http.ResponseWriter, r *http.Request) {
	if s.shareConfig == "" {
		writeError(w, http.StatusNotImplemented, noPublicSharing)
		return
	}
	var in struct {
		Token  string `json:"token"`
		Domain string `json:"domain"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPublicSharingBody)).Decode(&in); err != nil {
		writeError(w, http.StatusBadRequest, "the request is not valid JSON")
		return
	}
	token := strings.TrimSpace(in.Token)
	if token == "" {
		writeError(w, http.StatusBadRequest, "paste a Cloudflare API token")
		return
	}
	domain, ok := cleanDomain(in.Domain)
	if !ok {
		writeError(w, http.StatusBadRequest, "the domain should be a hostname, like share.example.com")
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), connectTimeout)
	defer cancel()
	cfg, err := s.cloudflare.Connect(ctx, token, domain)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Cloudflare: "+err.Error())
		return
	}
	if err := publicshare.Save(s.shareConfig, cfg); err != nil {
		writeError(w, http.StatusInternalServerError, "saving the public sharing config: "+err.Error())
		return
	}
	c := publicshare.NewClient(cfg, s.shareHTTP)
	s.setSharePublisher(c)
	out := s.publicSharingState()
	if !waitForHost(ctx, c) {
		out["warning"] = hostNotAnswering
	}
	writeJSON(w, out)
}

// cleanDomain takes what the user typed in the domain box: empty, or a
// hostname, forgiving a scheme and a trailing slash.
func cleanDomain(d string) (string, bool) {
	d = strings.ToLower(strings.TrimSpace(d))
	d = strings.TrimPrefix(strings.TrimPrefix(d, "https://"), "http://")
	d = strings.TrimSuffix(d, "/")
	if d == "" {
		return "", true
	}
	return d, hostname.MatchString(d)
}

// waitForHost pings a host just set up until it answers or connectPingWait
// runs out.
func waitForHost(ctx context.Context, c *publicshare.Client) bool {
	deadline := time.Now().Add(connectPingWait)
	for {
		pctx, cancel := context.WithTimeout(ctx, pingTimeout)
		err := c.Ping(pctx)
		cancel()
		if err == nil {
			return true
		}
		if time.Now().Add(connectPingEvery).After(deadline) {
			return false
		}
		select {
		case <-time.After(connectPingEvery):
		case <-ctx.Done():
			return false
		}
	}
}

// handleDisconnectPublicSharing forgets the host. With a token it first
// tears the host down: every share, the domain, the Worker and the bucket.
// Without one the host stays up on the account, each link until its expiry.
func (s *Server) handleDisconnectPublicSharing(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPublicSharingBody)).Decode(&in); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "the request is not valid JSON")
		return
	}
	if s.shareConfig == "" {
		writeJSON(w, s.publicSharingState())
		return
	}
	if token := strings.TrimSpace(in.Token); token != "" {
		if c := s.sharePublisher(); c != nil {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), connectTimeout)
			defer cancel()
			// Disconnect deletes the shares through the Worker and then
			// empties the bucket itself, so a Worker that no longer answers
			// does not stop the teardown.
			if err := s.cloudflare.Disconnect(ctx, token, c.Config()); err != nil {
				writeError(w, http.StatusBadGateway, "Cloudflare: "+err.Error())
				return
			}
			if s.artefacts != nil {
				if err := s.artefacts.ForgetPublic(); err != nil {
					s.logf("public sharing: forgetting deleted links: %v", err)
				}
			}
		}
	}
	if err := publicshare.Remove(s.shareConfig); err != nil {
		writeError(w, http.StatusInternalServerError, "removing the public sharing config: "+err.Error())
		return
	}
	s.setSharePublisher(nil)
	writeJSON(w, s.publicSharingState())
}

func (s *Server) handleTestPublicSharing(w http.ResponseWriter, r *http.Request) {
	c := s.sharePublisher()
	if c == nil {
		writeError(w, http.StatusConflict, "public sharing is not connected")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), pingTimeout)
	defer cancel()
	if err := c.Ping(ctx); err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

// keyLocks is a mutex per key, held only while someone wants it. Publishing
// and stopping one share take its lock, so two updates never upload the same
// revision and a stop never races an upload.
type keyLocks struct {
	mu sync.Mutex
	m  map[string]*keyLock
}

type keyLock struct {
	sync.Mutex
	waiters int
}

func (k *keyLocks) lock(key string) (unlock func()) {
	k.mu.Lock()
	l := k.m[key]
	if l == nil {
		l = &keyLock{}
		k.m[key] = l
	}
	l.waiters++
	k.mu.Unlock()
	l.Lock()
	return func() {
		l.Unlock()
		k.mu.Lock()
		if l.waiters--; l.waiters == 0 {
			delete(k.m, key)
		}
		k.mu.Unlock()
	}
}
