package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/attachment"
	"github.com/asiraky/omniplex/internal/auth"
	"github.com/asiraky/omniplex/internal/endpoints"
	"github.com/asiraky/omniplex/internal/mcp"
	"github.com/asiraky/omniplex/internal/overlay"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/publicshare"
	"github.com/asiraky/omniplex/internal/push"
	"github.com/asiraky/omniplex/internal/setup"
	"github.com/asiraky/omniplex/internal/skills"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
	"github.com/asiraky/omniplex/internal/tts"
)

// Server exposes the sync protocol over WebSocket and a small HTTP API, and
// serves the web UI.
//
// The UI is a separate application, but it is always reached through this
// server: in a release build from the embedded bundle, and in development by
// proxying to the Vite dev server. One origin either way, which is what avoids
// mixed-content and CORS problems from another device — and what lets pairing
// behave the same in development as in production.
type Server struct {
	id        string
	mgr       *thread.Manager
	store     *store.Store
	guard     *auth.Guard
	webFS     fs.FS
	web       *webAssets
	devProxy  http.Handler
	allowAny  bool
	endpoints *endpoints.Builder
	// commit is the git revision this binary was built from, empty when it
	// was not built from a checkout.
	commit string
	// version is the release this binary was stamped with, "dev" otherwise.
	version string
	// attachments holds images a human added to a prompt. Nil in tests that
	// never upload one, in which case the endpoints report the feature off.
	attachments *attachment.Store
	// artefacts holds what threads produced; signer mints the tokens that
	// open them outside the device gate. Both nil turns artefacts off.
	artefacts *artefact.Store
	signer    *artefact.Signer
	// shareConfig is where the public share host's config is kept; empty
	// turns public sharing off. sharePub, under shareMu, is the connected
	// host, nil when there is none. shareLocks serialise publishing and
	// stopping each share.
	shareConfig string
	cloudflare  publicshare.Cloudflare
	shareMu     sync.Mutex
	sharePub    *publicshare.Client
	shareLocks  keyLocks
	// shareHTTP is what talks to the share host; nil is the default
	// client. A test routes it to a fake host.
	shareHTTP *http.Client
	// conns is the user's MCP servers and sign-ins. Nil turns those
	// commands and the OAuth callback off.
	conns *mcp.Connections
	// speech reads messages aloud. Nil turns read-aloud off.
	speech *tts.Service
	// push sends Web Push notifications. Nil turns push off.
	push *push.Service
	// speechFailures remembers what ElevenLabs last refused, so asking again
	// for the message does not pay for the same failure twice.
	speechFailures speechFailures
	// syntheses are the clips being made, which every request for one shares.
	syntheses syntheses
	// rewriter rewrites a message for the voice before it is read, with the
	// model editorFor picks for the thread. A test swaps editorFor.
	rewriter  *tts.Rewriter
	editorFor func(ctx context.Context, threadID string) (speechEditor, bool)
	logf      func(string, ...any)
	// skillFetch runs npx and git for a skills install. The zero value is the
	// real thing; a test puts a fake runner in.
	skillFetch skills.Fetcher
	// claudeBundled is what the installed Claude Code says it ships. Nil
	// lists only the names known without asking it.
	claudeBundled *skills.BundledProbe
	// cards is what the agent proposed through omniplex's tools, waiting
	// on the user.
	cards *cardBook
	// orch wakes threads with what the threads they delegated did, and
	// pushes the user when one of those needs them.
	orch *orchestrator

	// live tracks open WebSockets so revoking a device can close the ones it
	// already holds. liveMu also guards each conn's presence, so the set of
	// watched threads is read in one pass under one lock.
	liveMu sync.Mutex
	live   map[*conn]struct{}

	// terms are the live terminals, keyed by device and the client's id. They
	// outlive their sockets for termTTL; a test shortens it.
	termMu  sync.Mutex
	terms   map[string]*termSession
	termTTL time.Duration
	// termClosed are ids DELETE ended, with when, so a spawn that was still
	// resolving its command when the tab closed does not start a shell.
	termClosed map[string]time.Time
	// boxSocket names this instance's tmux server for the box shell, "" when
	// it is off; boxMu serialises starting it.
	boxSocket string
	boxMu     sync.Mutex
}

type Options struct {
	Manager   *thread.Manager
	Store     *store.Store
	Guard     *auth.Guard
	Endpoints *endpoints.Builder
	// WebFS serves the built UI when non-nil.
	WebFS fs.FS
	// DevViteURL turns on development mode: the UI is proxied to the Vite dev
	// server at this address instead of being served from WebFS, so an edit
	// reaches the browser without a build. Empty in a release.
	DevViteURL string
	// AllowAnyOrigin permits cross-origin WebSocket upgrades, which the Vite
	// dev server needs. Off for release builds serving their own bundle.
	AllowAnyOrigin bool
	// Attachments stores images attached to prompts. Nil turns the feature
	// off: uploads are refused and nothing else changes.
	Attachments *attachment.Store
	// Artefacts and ArtefactSigner turn on thread artefacts.
	Artefacts      *artefact.Store
	ArtefactSigner *artefact.Signer
	// PublicShareConfig is the file the public share host's config is kept
	// in. Empty turns public sharing off: shares stay on the tailnet.
	PublicShareConfig string
	// Cloudflare sets a share host up; the zero value is the real API.
	Cloudflare publicshare.Cloudflare
	// Commit is the git revision this binary was built from. It is what makes
	// a deploy verifiable: without it "the server restarted" and "the server
	// restarted running the new binary" look identical from outside.
	Commit string
	// Version is the release version stamped at build time ("dev" when not a
	// release build). Reported beside the commit, under the same gate.
	Version string
	// Connections is the user's MCP servers and sign-ins; nil turns the
	// feature off.
	Connections *mcp.Connections
	// ClaudeBundled is the cached list of the skills Claude Code ships with.
	ClaudeBundled *skills.BundledProbe
	// Speech is text-to-speech; nil turns read-aloud off.
	Speech *tts.Service
	// Push sends Web Push notifications; nil turns them off.
	Push *push.Service
	// BoxDir is the state directory the box shell's tmux server is named
	// after, so each instance has a shell of its own. Empty turns the box
	// shell off.
	BoxDir string
	// Logf receives compact performance diagnostics. Nil disables logging.
	Logf func(string, ...any)
}

func New(o Options) *Server {
	s := &Server{
		live:          map[*conn]struct{}{},
		terms:         map[string]*termSession{},
		termTTL:       termIdleTTL,
		termClosed:    map[string]time.Time{},
		id:            uuid.NewString(),
		mgr:           o.Manager,
		store:         o.Store,
		guard:         o.Guard,
		endpoints:     o.Endpoints,
		webFS:         o.WebFS,
		allowAny:      o.AllowAnyOrigin,
		attachments:   o.Attachments,
		artefacts:     o.Artefacts,
		signer:        o.ArtefactSigner,
		commit:        o.Commit,
		version:       o.Version,
		conns:         o.Connections,
		speech:        o.Speech,
		push:          o.Push,
		claudeBundled: o.ClaudeBundled,
		logf:          o.Logf,
		cards:         newCardBook(),
	}
	if s.logf == nil {
		s.logf = func(string, ...any) {}
	}
	s.initPublicSharing(o)
	s.orch = newOrchestrator(s)
	if s.mgr != nil {
		s.mgr.SetCardLive(s.cards.live)
		// Before the manager's scheduler starts, so a firing due at boot
		// can start its run.
		s.mgr.SetScheduleRunner(scheduleRunner{s})
		s.orch.start()
	}
	if o.BoxDir != "" {
		s.boxSocket = boxSocketName(o.BoxDir)
	}
	s.rewriter = tts.NewRewriter(s.logf)
	s.editorFor = s.threadEditor
	if o.WebFS != nil {
		// Prepared once: hashing the bundle per request would put a read of
		// every file on the hot path for content that cannot change.
		if assets, err := newWebAssets(o.WebFS); err == nil {
			s.web = assets
		}
	}
	if o.DevViteURL != "" {
		if target, err := url.Parse(o.DevViteURL); err == nil {
			s.devProxy = devProxy(target)
		}
	}
	return s
}

// Close stops the server's background work. The manager is the caller's to
// shut down, after this.
func (s *Server) Close() {
	s.orch.close()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Unauthenticated surface, deliberately tiny: the pairing page, the
	// endpoint that redeems a code, and a liveness probe that reveals nothing.
	mux.HandleFunc("GET /pair", s.handlePairPage)
	mux.HandleFunc("POST /api/pair", s.handlePair)
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		_, paired := s.guard.Authorize(r)
		body := map[string]any{
			"ok":              true,
			"protocolVersion": ProtocolVersion,
			"paired":          paired,
			"build":           s.web.BuildID(),
		}
		// The commit names the exact build, which is the whole point: a deploy
		// that checks only for a live server cannot tell a successful restart
		// from a failed one that left the old binary running. It is withheld
		// from unauthenticated callers because this probe is deliberately mute.
		//
		// Gating on `paired` alone was wrong, and quietly broke every deploy
		// the day `tailscale serve` went up in front of this server. Authorize
		// stops granting anything on locality while a proxy is in front of it,
		// and it applies that to every request, including the deploy's own
		// probe from the box. The verify step then waited 30s for a commit
		// that would never come and rolled a good release back.
		//
		// auth.DirectlyLocal asks the narrower question the probe actually
		// needs: did this request come from this machine without being
		// relayed. A stranger arriving through `tailscale serve` fails it on
		// the headers Tailscale sets, so the probe stays mute to them.
		if paired || auth.DirectlyLocal(r) {
			if s.commit != "" {
				body["commit"] = s.commit
			}
			if s.version != "" {
				body["version"] = s.version
			}
		}
		writeJSON(w, body)
	})

	// Public, through publicPaths: an authorization server sends the browser
	// here, and the page completes only a sign-in a paired device began.
	mux.HandleFunc("GET "+mcp.CallbackPath, s.handleOAuthCallback)

	// Public, through publicPaths: harnesses on this machine reach the
	// user's remote MCP servers here, with the proxy's own key.
	mux.HandleFunc(mcp.ProxyPrefix+"{id}", s.handleMCPProxy)

	mux.HandleFunc("GET /api/devices", func(w http.ResponseWriter, r *http.Request) {
		s.handleListDevices(w, r)
	})
	mux.HandleFunc("DELETE /api/devices/{id}", func(w http.ResponseWriter, r *http.Request) {
		s.handleRevokeDevice(w, r)
	})

	mux.HandleFunc("GET /api/harnesses", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, s.mgr.Harnesses(r.Context()))
	})

	// What the first-run screen shows: is git here, and can at least one
	// harness start a thread. A harness with no account yet shows the
	// add-account remedy, not a sign-in. Asked fresh each time, so "Check
	// again" after an install sees the install.
	mux.HandleFunc("GET /api/setup", func(w http.ResponseWriter, r *http.Request) {
		s.mgr.ExpireProbes()
		var hs []setup.Harness
		for _, h := range s.mgr.Harnesses(r.Context()) {
			sh := setup.Harness{ID: h.ID, Name: h.Name, Availability: h.Availability}
			for _, inst := range h.Instances {
				if inst.Enabled && inst.Availability.OK() {
					sh.AnyAccountOK = true
				}
			}
			hs = append(hs, sh)
		}
		writeJSON(w, setup.Build(runtime.GOOS, setup.Git(r.Context()), hs))
	})

	mux.HandleFunc("GET /api/threads", func(w http.ResponseWriter, r *http.Request) {
		threads, err := s.mgr.List(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, threads)
	})

	mux.HandleFunc("GET /api/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		// The tail is what a presenter needs on screen; the rest arrives via
		// /items as the reader scrolls up, /children fills in what the copy
		// trimmed, and /work/history holds the finished jobs behind the
		// work window.
		state, err := actor.WireState(r.Context(), SnapshotItems)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		n := writeSized(w, state)
		s.logf("thread_snapshot thread=%s duration_ms=%d payload_bytes=%d turns=%d items=%d items_before=%d jobs=%d history_count=%d",
			r.PathValue("id"), time.Since(started).Milliseconds(), n, len(state.Turns), len(state.Items), state.ItemsBefore, len(state.Jobs), state.HistoryCount)
	})

	// The page of timeline items older than the client's window. `before` is
	// the cursor the last response handed back (ItemsBefore); the reply's
	// itemsBefore is the next one, zero meaning the top has been reached.
	// count=all is everything above the cursor in one go.
	mux.HandleFunc("GET /api/threads/{id}/items", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		before, err := strconv.Atoi(r.URL.Query().Get("before"))
		if err != nil || before < 0 {
			http.Error(w, "before must be a non-negative integer", http.StatusBadRequest)
			return
		}
		from := -1
		if v := r.URL.Query().Get("from"); v != "" {
			if from, err = strconv.Atoi(v); err != nil || from < 0 {
				http.Error(w, "from must be a non-negative integer", http.StatusBadRequest)
				return
			}
		}
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		var items []projection.Item
		var start int
		var jobs []projection.Job
		if from >= 0 {
			items, start, jobs, err = actor.ItemsRange(r.Context(), from, before)
		} else {
			count := PageItems
			if r.URL.Query().Get("count") == "all" {
				// No more top-level items than items sit above the cursor.
				count = before
			}
			items, start, jobs, err = actor.ItemsPage(r.Context(), before, count)
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		n := writeSized(w, map[string]any{"items": orEmpty(items), "itemsBefore": start, "jobs": orEmpty(jobs)})
		s.logf("thread_items thread=%s duration_ms=%d before=%d from=%d items=%d items_before=%d jobs=%d payload_bytes=%d",
			r.PathValue("id"), time.Since(started).Milliseconds(), before, from, len(items), start, len(jobs), n)
	})

	// Find in thread: the items whose text holds q, over the whole timeline
	// rather than the client's window. Positions only — the client jumps to
	// one with /items?from= — so the reply stays a few KB.
	mux.HandleFunc("GET /api/threads/{id}/search", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		q := r.URL.Query().Get("q")
		if utf8.RuneCountInString(q) < searchMinRunes {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("q must be at least %d characters", searchMinRunes))
			return
		}
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		matches, total, err := actor.Search(r.Context(), q)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		n := writeSized(w, map[string]any{"matches": orEmpty(matches), "total": total})
		// The query is the user's own words, so only its length is logged.
		s.logf("thread_search thread=%s duration_ms=%d query_runes=%d matches=%d total=%d payload_bytes=%d",
			r.PathValue("id"), time.Since(started).Milliseconds(), utf8.RuneCountInString(q), len(matches), total, n)
	})

	// "Show in chat": the row of the timeline that started ?job= or the
	// delegated ?thread=, anywhere in it. A position only, like a search
	// match; 404 when the timeline holds no such row.
	mux.HandleFunc("GET /api/threads/{id}/work/origin", func(w http.ResponseWriter, r *http.Request) {
		job, child := r.URL.Query().Get("job"), r.URL.Query().Get("thread")
		if (job == "") == (child == "") {
			writeError(w, http.StatusBadRequest, "name one job or one thread")
			return
		}
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		match, ok, err := actor.WorkOrigin(r.Context(), job, child)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if !ok {
			writeError(w, http.StatusNotFound, "nothing in this thread started it")
			return
		}
		writeSized(w, match)
	})

	// Every child item of one parent: a wire copy keeps only the tail of a
	// running parent's children and none of a settled one's, so they are
	// fetched when the reader opens it.
	mux.HandleFunc("GET /api/threads/{id}/items/{itemId}/children", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		items, err := actor.Children(r.Context(), r.PathValue("itemId"))
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		n := writeSized(w, map[string]any{"items": orEmpty(items)})
		s.logf("thread_children thread=%s item=%s duration_ms=%d items=%d payload_bytes=%d",
			r.PathValue("id"), r.PathValue("itemId"), time.Since(started).Milliseconds(), len(items), n)
	})

	// The thread's work window: what runs, what finished since the reader
	// last looked or dismissed it, the permissions it waits on, and how many
	// finished jobs lie behind the window as history. View, not Peek, so an
	// unloaded thread answers too: its window is what its log left running.
	mux.HandleFunc("GET /api/threads/{id}/work", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		work, err := actor.WorkNow(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		n := writeSized(w, work)
		s.logf("thread_work thread=%s duration_ms=%d jobs=%d history=%d payload_bytes=%d",
			r.PathValue("id"), time.Since(started).Milliseconds(), len(work.Jobs), work.HistoryCount, n)
	})

	// Finished jobs older than the work window, newest turn first. `before`
	// is the cursor the last page handed back as nextBefore (absent for the
	// first page); a reply without nextBefore is the last page.
	mux.HandleFunc("GET /api/threads/{id}/work/history", func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		q := r.URL.Query()
		var before int64
		if v := q.Get("before"); v != "" {
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || n < 0 {
				writeError(w, http.StatusBadRequest, "before must be a non-negative integer")
				return
			}
			before = n
		}
		limit := 0
		if v := q.Get("limit"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				writeError(w, http.StatusBadRequest, "limit must be a positive integer")
				return
			}
			limit = n
		}
		actor, err := s.mgr.View(r.Context(), r.PathValue("id"))
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		turns, next, err := actor.WorkHistory(r.Context(), before, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		page := struct {
			Turns      []projection.WorkTurn `json:"turns"`
			NextBefore int64                 `json:"nextBefore,omitempty"`
		}{orEmpty(turns), next}
		n := writeSized(w, page)
		s.logf("thread_work_history thread=%s duration_ms=%d turns=%d payload_bytes=%d",
			r.PathValue("id"), time.Since(started).Milliseconds(), len(turns), n)
	})

	// What a thread waits on a human for, so a parent's view can answer its
	// children without loading each one's snapshot. Only a live actor has
	// any: a stopped one cancelled them, so an idle thread is not woken.
	mux.HandleFunc("GET /api/threads/{id}/pending", func(w http.ResponseWriter, r *http.Request) {
		perms, elics := []projection.PendingPermission{}, []projection.PendingElicitation{}
		if actor, ok := s.mgr.Peek(r.PathValue("id")); ok {
			p, e, err := actor.Pending(r.Context())
			switch {
			case err == nil:
				perms, elics = p, e
			case !errors.Is(err, thread.ErrClosed):
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
		writeJSON(w, map[string]any{"pendingPermissions": perms, "pendingElicitations": elics})
	})

	// One tool call's whole output; the timeline holds a preview of it.
	mux.HandleFunc("GET /api/threads/{id}/items/{itemId}/content", s.handleToolContent)

	// Directory browsing, so the UI can pick a working directory.
	mux.HandleFunc("GET /api/fs", func(w http.ResponseWriter, r *http.Request) {
		dir := r.URL.Query().Get("path")
		if dir == "" {
			dir, _ = os.UserHomeDir()
		}
		if strings.HasPrefix(dir, "~") {
			home, _ := os.UserHomeDir()
			dir = filepath.Join(home, strings.TrimPrefix(dir, "~"))
		}
		abs, err := filepath.Abs(dir)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		root := r.URL.Query().Get("root")
		if root != "" {
			rootAbs, rootErr := filepath.Abs(root)
			rel, relErr := filepath.Rel(rootAbs, abs)
			if rootErr != nil || relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				http.Error(w, "path is outside project", http.StatusBadRequest)
				return
			}
		}
		entries, err := os.ReadDir(abs)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		dirs := []string{}
		files := []string{}
		for _, e := range entries {
			showHidden := r.URL.Query().Get("files") == "1" && e.Name() != ".git"
			if e.IsDir() && (!strings.HasPrefix(e.Name(), ".") || showHidden) {
				dirs = append(dirs, e.Name())
			}
			if !e.IsDir() && r.URL.Query().Get("files") == "1" {
				if info, infoErr := e.Info(); infoErr == nil && (info.Mode()&0o111 != 0 || isScriptExtension(e.Name())) {
					files = append(files, e.Name())
				}
			}
		}
		writeJSON(w, map[string]any{"path": abs, "parent": filepath.Dir(abs), "dirs": dirs, "files": files})
	})

	// Images a human attached to a prompt. Uploaded once, referred to by id
	// everywhere afterwards, and read back here by whatever device is looking
	// at the transcript — including one that was not in the room when the
	// picture was sent.
	mux.HandleFunc("POST /api/threads/{id}/attachments", s.handleUploadAttachment)
	mux.HandleFunc("GET /api/threads/{id}/attachments/{attachmentId}", s.handleGetAttachment)

	s.routeArtefacts(mux)
	s.routeTTS(mux)
	s.routeDictation(mux)
	s.routePush(mux)
	s.routePublicSharing(mux)

	mux.HandleFunc("/ws", s.serveWS)

	// A pty per open terminal tab, scoped to the thread's checkout. Behind
	// the gate like everything else: private by default.
	mux.HandleFunc("/api/term", s.serveTerm)
	mux.HandleFunc("DELETE /api/term", s.handleDeleteTerm)

	// In development the bundle on disk is stale or absent, so Vite is the
	// source of truth for everything that is not the API.
	switch {
	case s.devProxy != nil:
		mux.Handle("/", s.devProxy)
	case s.web != nil:
		mux.Handle("/", s.web.handler())
	}

	return withCORS(compressHTTP(s.gate(mux)), s.allowAny)
}

func isScriptExtension(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".ts", ".mts", ".js", ".mjs", ".cjs", ".sh":
		return true
	}
	return false
}

// publicPaths are reachable without a paired device. Everything else — the
// app, the API, the WebSocket — requires one.
func publicPaths(path string) bool {
	switch path {
	// The service worker script. The browser fetches it to register and to
	// check for updates, outside the page's own requests, so it must not
	// depend on the device credential. It is static and holds nothing private.
	case "/pair", "/api/pair", "/api/health", mcp.CallbackPath, "/sw.js":
		return true
	}
	return strings.HasPrefix(path, mcp.ProxyPrefix) || artefactPublicPath(path)
}

// gate refuses anything from an unpaired device before it reaches a handler.
// Placing it here rather than per-route means a new route is private by
// default: forgetting to gate something is not possible.
func (s *Server) gate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if publicPaths(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}

		device, ok := s.guard.Authorize(r)
		if !ok {
			// A browser asking for a page is sent somewhere useful; anything
			// else gets a status it can act on. The WebSocket lands here too,
			// so an unpaired upgrade is refused before it becomes a socket.
			if wantsHTML(r) {
				http.Redirect(w, r, "/pair", http.StatusFound)
				return
			}
			writeError(w, http.StatusUnauthorized, "pair this device first")
			return
		}
		next.ServeHTTP(w, auth.WithDevice(r, device))
	})
}

// wantsHTML distinguishes a browser navigating from a program calling.
func wantsHTML(r *http.Request) bool {
	if r.Header.Get("Sec-WebSocket-Key") != "" {
		return false
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// maxWSMessageBytes caps a single inbound WebSocket message. The library
// default is 32 KiB, which a pasted prompt clears easily, and the failure is
// not graceful: the read loop closes the whole connection with 1009 before the
// frame is ever dispatched. Prompts are the product, so allow a megabyte.
// Images do not ride this path — they are uploaded over HTTP and referenced by
// id — so this bounds text alone.
const maxWSMessageBytes = 1 << 20

// searchMinRunes is the shortest query find in thread runs. One character
// matches nearly every message and tells the reader nothing.
const searchMinRunes = 2

func (s *Server) serveWS(w http.ResponseWriter, r *http.Request) {
	// Thread snapshots and tool output are highly repetitive JSON. Context
	// takeover keeps the dictionary across frames, which matters for streamed
	// deltas as well as the initial snapshot. Peers without permessage-deflate
	// support simply negotiate no extension; the compressed HTTP snapshot path
	// remains their efficient bootstrap.
	opts := &websocket.AcceptOptions{CompressionMode: websocket.CompressionContextTakeover}
	if s.allowAny {
		opts.InsecureSkipVerify = true
	}
	// A browser refuses the connection unless the server selects one of the
	// subprotocols it offered, so a client that authenticated this way needs
	// its protocol echoed back.
	if proto, ok := auth.TokenSubprotocol(r); ok {
		opts.Subprotocols = []string{proto}
	}
	ws, err := websocket.Accept(w, r, opts)
	if err != nil {
		return
	}
	ws.SetReadLimit(maxWSMessageBytes)
	// A turn can run for many minutes with no client traffic; the read loop
	// blocks on the socket rather than a deadline, and ping keeps NAT alive.
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				pingCtx, pingCancel := context.WithTimeout(ctx, 10*time.Second)
				err := ws.Ping(pingCtx)
				pingCancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	device, _ := auth.DeviceFrom(r.Context())
	s.handleWS(ws, ctx, device.ID)
	_ = ws.Close(websocket.StatusNormalClosure, "")
}

func (s *Server) register(c *conn) {
	s.liveMu.Lock()
	defer s.liveMu.Unlock()
	s.live[c] = struct{}{}
}

func (s *Server) unregister(c *conn) {
	s.liveMu.Lock()
	defer s.liveMu.Unlock()
	delete(s.live, c)
}

// closeDevice drops every connection opened by a device. Called on revocation:
// a user who has just revoked a stolen phone expects it cut off now, not at
// its next reconnect, which it need never make.
func (s *Server) closeDevice(id string) {
	if id == "" {
		return
	}

	s.liveMu.Lock()
	var doomed []*conn
	for c := range s.live {
		if c.deviceID == id {
			doomed = append(doomed, c)
		}
	}
	s.liveMu.Unlock()

	for _, c := range doomed {
		_ = c.ws.Close(websocket.StatusPolicyViolation, "device revoked")
	}

	// A revoked phone must not keep an interactive shell, attached or not.
	s.termEndDevice(id)
}

func withCORS(h http.Handler, allowAny bool) http.Handler {
	if !allowAny {
		return h
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		h.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// writeSized is writeJSON for a response whose size is worth logging: it
// returns how many bytes went out.
func writeSized(w http.ResponseWriter, v any) int {
	payload, err := json.Marshal(v)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return 0
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(payload)
	return len(payload)
}

// orEmpty keeps an empty list a list on the wire rather than null.
func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// access builds the endpoint list. It is nil when no builder was supplied,
// which keeps the server usable in tests that do not care about networking.
func (s *Server) access(ctx context.Context) *endpoints.Set {
	if s.endpoints == nil {
		return nil
	}
	set := s.endpoints.Build(ctx)
	return &set
}

// setHTTPS turns `tailscale serve` on or off.
//
// This mutates the user's machine — the mapping persists across reboots — so
// it is only ever reached by an explicit action in the UI, never as a side
// effect of starting up. What it buys is a secure context (home-screen
// install, notifications); the tailnet is already encrypted without it.
func (s *Server) setHTTPS(ctx context.Context, enable bool) (any, error) {
	if s.endpoints == nil {
		return nil, errors.New("endpoint discovery is not configured")
	}

	set := s.endpoints.Build(ctx)
	if !set.Overlay.Running {
		return nil, errors.New("Tailscale is not running on this machine")
	}

	cli := overlay.FindCLI()
	if cli == "" {
		return nil, errors.New("the Tailscale CLI could not be found, so serve cannot be configured from here")
	}

	var args []string
	if enable {
		args = overlay.ServeCommand(cli, s.endpoints.Port())
	} else {
		args = overlay.ServeOffCommand(cli)
	}

	runCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	out, err := exec.CommandContext(runCtx, args[0], args[1:]...).CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("%s: %s", err, strings.TrimSpace(string(out)))
	}

	// Tell the guard at once rather than waiting for the periodic check. While
	// serve is on, every tailnet request reaches us from 127.0.0.1, so trusting
	// loopback would hand the whole tailnet an unpaired way in.
	s.guard.SetProxied(enable)

	updated := s.endpoints.Build(ctx)
	return map[string]any{
		"access": updated,
		// Worth saying plainly: enabling this changes the rules for local
		// browsers too, and the user is about to notice.
		"note": httpsNote(enable),
	}, nil
}

func httpsNote(enabled bool) string {
	if enabled {
		return "HTTPS is on. Because Tailscale now proxies every request through this machine's loopback address, browsers on this machine must pair too — pair once from the banner code."
	}
	return "HTTPS is off. Browsers on this machine no longer need to pair."
}
