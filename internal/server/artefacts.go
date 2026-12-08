package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/asiraky/omniplex/internal/artefact"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/publicshare"
	"github.com/asiraky/omniplex/internal/thread"
)

const (
	previewTTL = time.Hour
	// sandboxCSP makes a served document its own opaque origin: its scripts
	// run, but cannot read the app's cookies, storage or API.
	sandboxCSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads"
	// rewriteLimit caps the HTML and CSS the token routes will read into
	// memory to add the bridge and point root-relative URLs at the artefact.
	// Anything larger is served as it is.
	rewriteLimit = 8 << 20
)

func (s *Server) routeArtefacts(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/threads/{id}/artefacts", s.handleUploadArtefact)
	mux.HandleFunc("GET /api/threads/{id}/artefacts/{aid}/f/{path...}", s.handleRawArtefact)
	mux.HandleFunc("POST /api/threads/{id}/artefacts/{aid}/preview", s.handlePreviewArtefact)
	mux.HandleFunc("GET /api/threads/{id}/artefacts/{aid}/share", s.handleShareStatus)
	mux.HandleFunc("POST /api/threads/{id}/artefacts/{aid}/share", s.handleShareArtefact)
	mux.HandleFunc("DELETE /api/threads/{id}/artefacts/{aid}/share", s.handleUnshareArtefact)
	// Public: each carries its own signed token, checked by its handler.
	mux.HandleFunc("GET /p/{token}/{path...}", s.handlePreviewToken)
	mux.HandleFunc("GET /s/{token}/{path...}", s.handleShareToken)
	mux.HandleFunc("GET /s/{token}", s.handleShareToken)
	mux.HandleFunc("POST /api/agent/artefacts", s.handleAgentShow)
	mux.HandleFunc("POST /api/agent/tools/{name}", s.handleAgentTool)
}

// artefactPublicPath says whether a path carries its own token and so skips
// the device gate.
func artefactPublicPath(p string) bool {
	if strings.HasPrefix(p, "/api/agent/") {
		// Everything under it takes an agent token; a path that cleans to
		// somewhere else is not under it.
		return path.Clean(p) == p
	}
	return strings.HasPrefix(p, "/p/") || strings.HasPrefix(p, "/s/")
}

func (s *Server) artefactsOff(w http.ResponseWriter) bool {
	if s.artefacts == nil || s.signer == nil {
		writeError(w, http.StatusNotImplemented, "this server does not have artefacts")
		return true
	}
	return false
}

// artefactErrStatus is the status and message an artefact error answers
// with, on the API and to the agent alike.
func artefactErrStatus(err error) (int, string) {
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge), errors.Is(err, artefact.ErrTooLarge):
		return http.StatusRequestEntityTooLarge, "too large: at most 200 MB and 2000 files"
	case errors.Is(err, artefact.ErrEmpty), errors.Is(err, artefact.ErrBadPath):
		return http.StatusBadRequest, err.Error()
	case errors.Is(err, artefact.ErrNotFound), errors.Is(err, thread.ErrNoArtefact):
		return http.StatusNotFound, err.Error()
	}
	return http.StatusInternalServerError, err.Error()
}

func writeArtefactError(w http.ResponseWriter, err error) {
	code, msg := artefactErrStatus(err)
	writeError(w, code, msg)
}

// artefactOf finds an artefact a thread has shown.
func (s *Server) artefactOf(ctx context.Context, threadID, id string) (projection.Artefact, error) {
	actor, err := s.mgr.View(ctx, threadID)
	if err != nil {
		return projection.Artefact{}, thread.ErrNoArtefact
	}
	return actor.Artefact(ctx, id)
}

func artefactFromPayload(p proto.ArtefactShownPayload) projection.Artefact {
	return projection.Artefact{
		ID: p.ArtefactID, Name: p.Name, Path: p.Path, Dir: p.Dir, MediaType: p.MediaType, Size: p.Size,
		Entry: p.Entry, Files: p.Files, ModifiedAt: p.ModifiedAt, Source: p.Source, Note: p.Note,
		TurnID: p.TurnID, ShownAt: proto.NowMillis(), Inline: p.Inline,
	}
}

// handleUploadArtefact takes one file a human dropped into the composer, of
// any type. The body is the file itself. It is saved into the project's
// uploads folder, where the agent can read it, and shown straight away, so
// the upload is paid for while the message is still being typed.
func (s *Server) handleUploadArtefact(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	threadID := r.PathValue("id")
	actor, err := s.mgr.View(r.Context(), threadID)
	if err != nil {
		writeError(w, http.StatusNotFound, "no such thread")
		return
	}
	home, _, err := s.mgr.ArtefactRoots(r.Context(), threadID)
	if err != nil || home == "" {
		writeError(w, http.StatusConflict, "this thread has no folder to save uploads in")
		return
	}
	p, err := artefact.SaveUpload(filepath.Join(home, "uploads"), r.URL.Query().Get("name"), http.MaxBytesReader(w, r.Body, artefact.MaxBytes+1))
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	info, err := artefact.Describe(p)
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	shown, err := actor.ShowArtefact(r.Context(), thread.Show{Path: p, Info: info, Source: proto.ArtefactFromUpload})
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	writeJSON(w, map[string]any{"artefact": artefactFromPayload(shown)})
}

// handleRawArtefact serves an artefact's live file to the app. Behind the
// device gate, so an <img>, <audio> or fetch gets it with the cookie and
// nothing else.
func (s *Server) handleRawArtefact(w http.ResponseWriter, r *http.Request) {
	a, err := s.artefactOf(r.Context(), r.PathValue("id"), r.PathValue("aid"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	p, err := artefact.Resolve(a.Path, a.Dir, r.PathValue("path"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveArtefactFile(w, r, p, "")
}

// handlePreviewArtefact mints a short-lived URL for the in-app viewer. The
// iframe it goes in is sandboxed without allow-same-origin, so it sends no
// cookie: the token in the path is what lets it, and every file it links to
// relatively, load.
func (s *Server) handlePreviewArtefact(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	threadID, id := r.PathValue("id"), r.PathValue("aid")
	a, err := s.artefactOf(r.Context(), threadID, id)
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	info, err := artefact.Describe(a.Path)
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	exp := time.Now().Add(previewTTL).UnixMilli()
	tok := s.signer.Mint(artefact.Claims{Kind: artefact.KindPreview, Thread: threadID, Artefact: id, ExpiresAt: exp})
	writeJSON(w, map[string]any{"url": "/p/" + tok + "/" + escapePath(info.Entry), "expiresAt": exp})
}

// shareStatus is what the app is told about a share.
type shareStatus struct {
	URL       string `json:"url"`
	SharedAt  int64  `json:"sharedAt"`
	ExpiresAt int64  `json:"expiresAt"`
	// Public is true when URL opens for anyone, off the tailnet.
	Public bool `json:"public"`
}

const (
	// publishTimeout bounds one publish: copying the artefact and uploading
	// up to 200 MB over the machine's uplink.
	publishTimeout = 15 * time.Minute
	// stopTimeout bounds stopping a share, which deletes its public copy.
	stopTimeout = time.Minute
	// rollbackTimeout bounds tidying up a public upload that failed.
	rollbackTimeout = 15 * time.Second
)

// shareStatusOf describes sh. A share live on the connected host is its
// public link, with the dates of the revision the host serves; any other is
// its tailnet link, on origin. That includes one published to a host since
// disconnected: Omniplex can no longer update or stop it there, so it is not
// offered as the link.
func (s *Server) shareStatusOf(origin, threadID, id string, sh artefact.Share) shareStatus {
	if c := s.sharePublisher(); livePublic(c, sh.Public, time.Now()) {
		p := sh.Public
		return shareStatus{URL: p.URL, SharedAt: p.SharedAt, ExpiresAt: p.ExpiresAt, Public: true}
	}
	tok := s.signer.Mint(artefact.Claims{Kind: artefact.KindShare, Thread: threadID, Artefact: id, Nonce: sh.Nonce})
	return shareStatus{URL: origin + "/s/" + tok, SharedAt: sh.SharedAt, ExpiresAt: sh.ExpiresAt}
}

// shareReply is every share route's answer: the share, or null, and whether
// sharing now would make a public link.
func (s *Server) shareReply(w http.ResponseWriter, st *shareStatus) {
	writeJSON(w, map[string]any{"share": st, "publicSharing": s.sharePublisher() != nil})
}

// hostError is a share host failing a publish or a stop.
type hostError struct{ err error }

func (e *hostError) Error() string {
	msg := e.err.Error()
	if errors.Is(e.err, publicshare.ErrUnauthorized) {
		msg += "; reconnect Cloudflare in Settings → Public sharing"
	}
	return "the public link: " + msg
}

func (e *hostError) Unwrap() error { return e.err }

func writeShareError(w http.ResponseWriter, err error) {
	var he *hostError
	switch {
	case errors.Is(err, publicshare.ErrFileTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
	case errors.As(err, &he):
		writeError(w, http.StatusBadGateway, err.Error())
	default:
		writeArtefactError(w, err)
	}
}

// handleShareStatus says whether an artefact is shared, and where. An expired
// share reads as not shared.
func (s *Server) handleShareStatus(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	threadID, id := r.PathValue("id"), r.PathValue("aid")
	sh, err := s.artefacts.Share(threadID, id)
	if err != nil || sh.Expired(time.Now()) {
		s.shareReply(w, nil)
		return
	}
	st := s.shareStatusOf(requestOrigin(r), threadID, id, sh)
	s.shareReply(w, &st)
}

// handleShareArtefact copies the artefact as it is now and returns a link to
// the copy. Sharing again updates the copy behind the same link, so the
// colleague sent it on Monday sees Wednesday's revision only once someone
// chose to send it.
//
// The upload runs to the end even if the phone that asked drops off on the
// way: a flaky connection must not leave a share half published.
func (s *Server) handleShareArtefact(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	// public is what the button said it would make. Public sharing connected
	// or disconnected since, so the share would not be what was asked for:
	// a file meant for the tailnet would go public, or the other way round.
	if want := r.URL.Query().Get("public"); want != "" && (want == "1") != (s.sharePublisher() != nil) {
		msg := "Public sharing was disconnected since this opened, so the link would only open on your tailnet. Check it and try again."
		if want == "0" {
			msg = "Public sharing was connected since this opened, so the link would be public. Check it and try again."
		}
		writeError(w, http.StatusConflict, msg)
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), publishTimeout)
	defer cancel()
	st, err := s.publishShare(ctx, r.PathValue("id"), r.PathValue("aid"), requestOrigin(r))
	if err != nil {
		writeShareError(w, err)
		return
	}
	s.shareReply(w, &st)
}

// handleUnshareArtefact deletes the copy. The link stops working at once.
func (s *Server) handleUnshareArtefact(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), stopTimeout)
	defer cancel()
	if err := s.stopShare(ctx, r.PathValue("id"), r.PathValue("aid")); err != nil {
		writeShareError(w, err)
		return
	}
	s.shareReply(w, nil)
}

// publishShare snapshots the artefact and, when a share host is connected,
// publishes the snapshot there behind the share's public link: the same
// link and the next revision when it already has one, a new link otherwise.
// origin is where a tailnet link points.
//
// A host failing a first publish undoes the share, so the user is never left
// holding a link that opens for nobody. Failing an update leaves the public
// link on the revision it had, which is still live.
func (s *Server) publishShare(ctx context.Context, threadID, artefactID, origin string) (shareStatus, error) {
	a, err := s.artefactOf(ctx, threadID, artefactID)
	if err != nil {
		return shareStatus{}, err
	}
	defer s.shareLocks.lock(threadID + "/" + artefactID)()
	now := time.Now()
	prev, err := s.artefacts.Share(threadID, artefactID)
	fresh := err != nil || prev.Expired(now)
	sh, err := s.artefacts.Snapshot(threadID, artefactID, a.Path, now)
	if err != nil {
		return shareStatus{}, err
	}
	c := s.sharePublisher()
	if c == nil {
		return s.shareStatusOf(origin, threadID, artefactID, sh), nil
	}
	pub := artefact.Public{ID: publicshare.NewID(), Rev: 1}
	if livePublic(c, sh.Public, now) {
		pub = artefact.Public{ID: sh.Public.ID, Rev: sh.Public.Rev + 1}
	}
	pub.URL = c.LinkURL(pub.ID)
	pub.SharedAt, pub.ExpiresAt = sh.SharedAt, sh.ExpiresAt
	// rollback deletes a copy nothing will point at.
	rollback := func(id string) {
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rollbackTimeout)
		defer cancel()
		c.Delete(rctx, id)
	}
	files, err := s.publicFiles(threadID, artefactID, pub.ID, sh.Entry)
	if err == nil {
		err = c.Publish(ctx, pub.ID, publicshare.Manifest{V: 1, Rev: pub.Rev, Entry: sh.Entry, ExpiresAt: sh.ExpiresAt}, files)
		if err != nil {
			err = &hostError{err}
		}
	}
	if err != nil {
		if fresh {
			s.artefacts.Unshare(threadID, artefactID)
		}
		if pub.Rev == 1 {
			// Whatever of a new link made it up before the failure; without
			// a manifest it opens for nobody, but it should not sit in the
			// bucket.
			rollback(pub.ID)
		}
		return shareStatus{}, err
	}
	replaced := sh.Public
	sh, err = s.artefacts.SetPublic(threadID, artefactID, sh.Nonce, &pub)
	if errors.Is(err, artefact.ErrNotFound) {
		// The share went while this uploaded (its thread was deleted), so
		// nothing would ever stop the copy just made.
		rollback(pub.ID)
	}
	if err != nil {
		return shareStatus{}, err
	}
	if onHost(c, replaced) && replaced.ID != pub.ID {
		// A copy that had run out, replaced by the new link: it was dead,
		// and now nothing points at it.
		rollback(replaced.ID)
	}
	return s.shareStatusOf(origin, threadID, artefactID, sh), nil
}

// publicFiles is the share's snapshot as a host stores it. HTML and CSS are
// rewritten here, as the tailnet share route does when it serves them,
// because the host serves bytes as they are.
func (s *Server) publicFiles(threadID, artefactID, publicID, entry string) ([]publicshare.File, error) {
	shared, err := s.artefacts.SharedFiles(threadID, artefactID)
	if err != nil {
		return nil, err
	}
	root := siteRoot("/"+publicID, entry)
	files := make([]publicshare.File, 0, len(shared))
	for _, f := range shared {
		mediaType := artefact.MediaType(f.Abs)
		html, css := strings.HasPrefix(mediaType, "text/html"), strings.HasPrefix(mediaType, "text/css")
		file := publicshare.File{Path: f.Path, ContentType: mediaType, Size: f.Size}
		if (html || css) && f.Size <= rewriteLimit {
			body, err := os.ReadFile(f.Abs)
			if err != nil {
				return nil, err
			}
			if html {
				body = injectBridge(rootURLsHTML(body, root))
			} else {
				body = rootURLsCSS(body, root)
			}
			file.Size = int64(len(body))
			file.Open = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
		} else {
			abs := f.Abs
			file.Open = func() (io.ReadCloser, error) { return os.Open(abs) }
		}
		files = append(files, file)
	}
	return files, nil
}

// stopShare deletes the share. A public copy on the connected host is
// deleted first, and a host failing that keeps the share, so the user can
// try again rather than lose the way to stop a link that still works. One
// on a host since disconnected cannot be reached; it dies at its expiry,
// which the host enforces itself.
func (s *Server) stopShare(ctx context.Context, threadID, artefactID string) error {
	defer s.shareLocks.lock(threadID + "/" + artefactID)()
	sh, err := s.artefacts.Share(threadID, artefactID)
	if c := s.sharePublisher(); err == nil && onHost(c, sh.Public) {
		if err := c.Delete(ctx, sh.Public.ID); err != nil {
			return &hostError{err}
		}
	}
	return s.artefacts.Unshare(threadID, artefactID)
}

const deadLink = "This link has expired or is not valid."

// handlePreviewToken serves the in-app viewer's live files.
func (s *Server) handlePreviewToken(w http.ResponseWriter, r *http.Request) {
	if s.artefacts == nil || s.signer == nil {
		http.NotFound(w, r)
		return
	}
	c, err := s.signer.Check(r.PathValue("token"), artefact.KindPreview, time.Now())
	if err != nil {
		http.Error(w, deadLink, http.StatusNotFound)
		return
	}
	a, err := s.artefactOf(r.Context(), c.Thread, c.Artefact)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveTokenPath(w, r, "/p/"+r.PathValue("token"), a.Entry, func(rel string) (string, error) {
		return artefact.Resolve(a.Path, a.Dir, rel)
	})
}

// handleShareToken serves a share's snapshot to whoever holds the link.
func (s *Server) handleShareToken(w http.ResponseWriter, r *http.Request) {
	if s.artefacts == nil || s.signer == nil {
		http.NotFound(w, r)
		return
	}
	c, err := s.signer.Check(r.PathValue("token"), artefact.KindShare, time.Now())
	if err != nil {
		http.Error(w, deadLink, http.StatusNotFound)
		return
	}
	sh, err := s.artefacts.Share(c.Thread, c.Artefact)
	if err != nil || sh.Nonce != c.Nonce || sh.Expired(time.Now()) {
		http.Error(w, deadLink, http.StatusNotFound)
		return
	}
	serveTokenPath(w, r, "/s/"+r.PathValue("token"), sh.Entry, func(rel string) (string, error) {
		return s.artefacts.OpenShared(c.Thread, c.Artefact, rel)
	})
}

// serveTokenPath serves a path on a token route, under prefix ("/p/<token>").
// The page is the site there, so paths resolve as a web server would: the
// bare root opens the entry, a folder its index.html, and a folder named
// without its trailing slash gets one, so the page's relative URLs resolve
// inside it.
func serveTokenPath(w http.ResponseWriter, r *http.Request, prefix, entry string, resolve func(rel string) (string, error)) {
	rel := r.PathValue("path")
	query := ""
	if r.URL.RawQuery != "" {
		query = "?" + r.URL.RawQuery
	}
	if rel == "" {
		http.Redirect(w, r, prefix+"/"+escapePath(entry)+query, http.StatusFound)
		return
	}
	if strings.HasSuffix(rel, "/") {
		rel += "index.html"
	}
	p, err := resolve(rel)
	if err != nil {
		if _, ierr := resolve(rel + "/index.html"); ierr == nil {
			http.Redirect(w, r, prefix+"/"+escapePath(rel)+"/"+query, http.StatusFound)
			return
		}
		http.NotFound(w, r)
		return
	}
	serveArtefactFile(w, r, p, siteRoot(prefix, entry))
}

// siteRoot is the URL a page's root-relative links ("/style.css") are
// served from: the folder its entry is in, under the token. A folder whose
// index.html is in dist/ is a site rooted at dist/.
func siteRoot(prefix, entry string) string {
	if dir := path.Dir(entry); dir != "." {
		return prefix + "/" + escapePath(dir) + "/"
	}
	return prefix + "/"
}

// serveArtefactFile writes one file. The raw route is same-origin with the
// app, so a document served there is sandboxed with no scripts at all; the
// token routes let scripts run in an opaque origin. root is where a token
// route serves the page's site from, and empty on the raw route; on a token
// route HTML gets the viewer bridge, and HTML and CSS have their root-relative
// URLs pointed at root.
func serveArtefactFile(w http.ResponseWriter, r *http.Request, p string, root string) {
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	mediaType := artefact.MediaType(p)
	h := w.Header()
	h.Set("Content-Type", mediaType)
	h.Set("X-Content-Type-Options", "nosniff")
	// The files are live: the agent revises them in place. Revalidate every
	// time; an unchanged file costs a 304.
	h.Set("Cache-Control", "private, no-cache")
	tokenised := root != ""
	if tokenised {
		// The token is the whole credential: a link out of the page must not
		// carry it to another site in the Referer.
		h.Set("Referrer-Policy", "no-referrer")
		// The page runs in an opaque origin, so its module scripts and
		// fetches of its own files are cross-origin requests. The token is
		// the whole credential and no cookie rides along, so any origin may
		// read what the link already gives.
		h.Set("Access-Control-Allow-Origin", "*")
	}
	if activeContent(mediaType) {
		if tokenised {
			h.Set("Content-Security-Policy", sandboxCSP)
		} else {
			h.Set("Content-Security-Policy", "sandbox")
		}
	}
	if r.URL.Query().Get("download") == "1" {
		h.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(p)}))
	}
	html, css := strings.HasPrefix(mediaType, "text/html"), strings.HasPrefix(mediaType, "text/css")
	if tokenised && (html || css) && info.Size() <= rewriteLimit {
		body, err := io.ReadAll(f)
		if err == nil {
			if html {
				body = injectBridge(rootURLsHTML(body, root))
			} else {
				body = rootURLsCSS(body, root)
			}
			http.ServeContent(w, r, "", info.ModTime(), bytes.NewReader(body))
			return
		}
	}
	http.ServeContent(w, r, "", info.ModTime(), f)
}

// activeContent is what a browser would run script in if it opened it: HTML,
// SVG, XML. PDFs are left alone because Chrome will not render a PDF inside a
// sandboxed document at all.
func activeContent(mediaType string) bool {
	mt, _, _ := mime.ParseMediaType(mediaType)
	switch {
	case mt == "text/html", mt == "application/xhtml+xml", mt == "image/svg+xml", strings.HasSuffix(mt, "+xml"), mt == "text/xml", mt == "application/xml":
		return true
	}
	return false
}

// bridgeScript runs first in every HTML page on the token routes.
//
// The sandbox gives the page an opaque origin, so localStorage and
// sessionStorage throw, and a prototype that saves its state dies on load. The
// script swaps in an in-memory store that lasts as long as the page does.
//
// When framed by the viewer it also carries the browser chrome across the
// sandbox boundary: the page reports where it is and what it logged, and takes
// back and forward from the parent, and reports its height whenever that
// changes, so a page drawn inline in the conversation can be sized to fit
// instead of scrolling inside its frame.
//
// The height is where the body's content ends, not the document's height:
// agent pages lean on html, body { height: 100% } and body { min-height:
// 100vh }, which make the document at least as tall as its frame whatever it
// holds, so a page could only ever grow. And a page that sizes itself to the
// frame (a chart at 100vh plus the body's margin) grows by exactly as much as
// the frame does: once a resize of the frame moves the height by the same
// amount, the page is following the frame rather than its content, and the
// new height is not reported, or the two would chase each other to the cap.
// The body's children are watched as well as the body, and children added
// later too: in a body held at 100vh, content can come and go without the body
// itself changing size.
const bridgeScript = `<script>(function(){
function mem(){var d={};return{getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d={}},key:function(i){var ks=Object.keys(d);return i<ks.length?ks[i]:null},get length(){return Object.keys(d).length}}}
["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(e2){}}});
var P=window.parent;if(P===window)return;
function send(m){try{P.postMessage(m,"*")}catch(e){}}
if(typeof ResizeObserver==="function"){var H=-1,V=innerHeight,D=document.documentElement;
function px(s,p){return parseFloat(s[p])||0}
function measure(){var B=document.body;if(!B)return Math.ceil(D.getBoundingClientRect().height);var r=document.createRange(),s=getComputedStyle(B);r.selectNodeContents(B);return Math.ceil(r.getBoundingClientRect().bottom+scrollY+px(s,"paddingBottom")+px(s,"borderBottomWidth")+px(s,"marginBottom"))}
function report(){var h=measure(),v=innerHeight,follows=H>=0&&v!==V&&h-H===v-V;V=v;if(h===H)return;H=h;if(!follows)send({omniplex:"size",height:h})}
var R=new ResizeObserver(report);R.observe(D);
var M=typeof MutationObserver==="function"&&new MutationObserver(function(){watch();report()});
function watch(){var B=document.body;if(!B)return;R.observe(B);if(M)M.observe(B,{childList:true});for(var c=B.firstElementChild;c;c=c.nextElementSibling)R.observe(c)}
addEventListener("DOMContentLoaded",watch);addEventListener("load",function(){watch();report()});addEventListener("resize",report)}
function nav(){send({omniplex:"nav",url:location.pathname+location.search+location.hash,title:document.title})}
addEventListener("load",nav);addEventListener("popstate",nav);addEventListener("hashchange",nav);
function fmt(a){if(typeof a==="string")return a;try{return JSON.stringify(a)}catch(e){return String(a)}}
["log","info","warn","error"].forEach(function(l){var o=console[l];console[l]=function(){send({omniplex:"console",level:l,text:Array.prototype.map.call(arguments,fmt).join(" ")});return o.apply(console,arguments)}});
addEventListener("error",function(e){send({omniplex:"console",level:"error",text:String(e.message)+(e.filename?" ("+e.filename.split("/").pop()+":"+e.lineno+")":"")})});
addEventListener("unhandledrejection",function(e){send({omniplex:"console",level:"error",text:"Unhandled rejection: "+fmt(e.reason)})});
addEventListener("message",function(e){if(e.source!==P||!e.data)return;if(e.data.omniplex==="back")history.back();if(e.data.omniplex==="forward")history.forward()});
})();</script>`

// viewportMeta is added to a page that has none. Without it a phone lays the
// page out 980px wide and shrinks it to fit, so a shared link opens as a
// postage stamp. In the viewer's frame it changes nothing: a frame is already
// as wide as it is drawn.
const viewportMeta = `<meta name="viewport" content="width=device-width, initial-scale=1">`

var hasViewport = regexp.MustCompile(`<meta[^>]*name\s*=\s*["']?viewport`)

// injectBridge puts the bridge first in the document's head, so it hooks the
// console before the page's own scripts run.
func injectBridge(doc []byte) []byte {
	head := bytes.ToLower(doc[:min(len(doc), 16384)])
	if i := bytes.Index(head, []byte("</head")); i >= 0 {
		head = head[:i]
	}
	inject := bridgeScript
	if !hasViewport.Match(head) {
		inject += viewportMeta
	}
	lower := head[:min(len(head), 4096)]
	at := 0
	if i := bytes.Index(lower, []byte("<head")); i >= 0 {
		if j := bytes.IndexByte(doc[i:], '>'); j >= 0 {
			at = i + j + 1
		}
	} else if i := bytes.Index(lower, []byte("<html")); i >= 0 {
		if j := bytes.IndexByte(doc[i:], '>'); j >= 0 {
			at = i + j + 1
		}
	}
	out := make([]byte, 0, len(doc)+len(inject))
	out = append(out, doc[:at]...)
	out = append(out, inject...)
	return append(out, doc[at:]...)
}

func escapePath(p string) string {
	parts := strings.Split(p, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return strings.Join(parts, "/")
}

// requestOrigin is the origin the request was addressed to, which is the one
// a shared link has to use to be reachable by whoever it is sent to.
func requestOrigin(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	host := r.Host
	if fh := r.Header.Get("X-Forwarded-Host"); fh != "" {
		host = fh
	}
	return scheme + "://" + host
}

// handleAgentShow is where the omniplex MCP server a harness runs sends a
// file the agent wants to show. The path has to be inside the thread's
// project: its home folder, its working directory or the project's root.
func (s *Server) handleAgentShow(w http.ResponseWriter, r *http.Request) {
	if s.artefactsOff(w) {
		return
	}
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	c, err := s.signer.Check(tok, artefact.KindAgent, time.Now())
	if err != nil {
		writeError(w, http.StatusUnauthorized, "bad agent token")
		return
	}
	var body struct {
		Path   string `json:"path"`
		Title  string `json:"title"`
		Note   string `json:"note"`
		Inline bool   `json:"inline"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	actor, err := s.mgr.View(r.Context(), c.Thread)
	if err != nil {
		writeError(w, http.StatusNotFound, "no such thread")
		return
	}
	home, roots, err := s.mgr.ArtefactRoots(r.Context(), c.Thread)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !filepath.IsAbs(body.Path) {
		writeError(w, http.StatusBadRequest, "path must be absolute")
		return
	}
	p, err := filepath.EvalSymlinks(filepath.Clean(body.Path))
	if err != nil {
		writeError(w, http.StatusNotFound, "no such file: "+body.Path)
		return
	}
	if !insideAny(roots, p) {
		writeError(w, http.StatusForbidden, "that is outside this project. Move it into "+home+" and show it from there.")
		return
	}
	info, err := artefact.Describe(p)
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	shown, err := actor.ShowArtefact(r.Context(), thread.Show{
		Path: p, Name: strings.TrimSpace(body.Title), Note: strings.TrimSpace(body.Note), Info: info, Source: proto.ArtefactFromAgent,
		Inline: body.Inline,
	})
	if err != nil {
		writeArtefactError(w, err)
		return
	}
	writeJSON(w, shown)
}

// insideAny reports whether p is inside one of roots, with the roots' own
// symlinks resolved the way p's were.
func insideAny(roots []string, p string) bool {
	for _, root := range roots {
		if root == "" {
			continue
		}
		real, err := filepath.EvalSymlinks(root)
		if err != nil {
			continue
		}
		if artefact.Within(real, p) {
			return true
		}
	}
	return false
}
