package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/asiraky/omniplex/internal/adapter"
	"github.com/asiraky/omniplex/internal/attachment"
	"github.com/asiraky/omniplex/internal/ephemeral"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
	"github.com/asiraky/omniplex/internal/userconfig"
)

// conn is one presenter connection. It holds no thread state of its own —
// everything a UI needs is reconstructible from the log.
type conn struct {
	srv *Server
	ws  *websocket.Conn
	id  string
	ctx context.Context

	// deviceID is the device that authorised the upgrade, so the connection
	// can be cut when that device is revoked.
	deviceID string

	wmu sync.Mutex

	// listMu serialises reading the thread list and sending it, so a row
	// read before another can never be sent after it. welcomed is set once
	// the welcome has carried the whole list: changes before then are in it,
	// and a delta sent ahead of it would land on the list of the previous
	// connection. listSub is this connection's subscription to the list's
	// changes. Guarded by listMu.
	listMu   sync.Mutex
	welcomed bool
	listSub  string

	amu      sync.Mutex
	attached map[string]context.CancelFunc

	// flows are the authentication flows this connection began. Flow narration
	// goes only to this socket, so when the socket dies the flows die with it —
	// nobody else could ever answer their prompts.
	flowMu sync.Mutex
	flows  map[string]bool

	// visible and viewing are the last presence the client reported: is its
	// page on screen, and which thread it shows. Guarded by srv.liveMu.
	visible bool
	viewing string
}

func (s *Server) handleWS(ws *websocket.Conn, ctx context.Context, deviceID string) {
	c := &conn{
		srv:      s,
		ws:       ws,
		id:       uuid.NewString(),
		ctx:      ctx,
		deviceID: deviceID,
		attached: map[string]context.CancelFunc{},
		flows:    map[string]bool{},
	}
	defer c.detachAll()
	defer c.cancelFlows()

	// Thread-list changes push the rows that changed. Subscribed before the
	// hello can arrive, and before the socket is registered, so nothing
	// changes unheard between the welcome's read and the first delta.
	listID, listCh := s.mgr.SubscribeListChanges()
	defer s.mgr.UnsubscribeList(listID)
	c.listSub = listID

	// Authorisation is checked once, at upgrade. A socket therefore outlives
	// the credential that opened it unless something closes it, which is what
	// this registration is for: revoking a stolen device has to cut the
	// connection it already holds, not merely refuse the next one.
	s.register(c)
	defer s.unregister(c)

	// Harness changes push the harness list on its own. A model catalogue is
	// read from the harness in the background, so it can land seconds after
	// the welcome frame — a client that only ever learned the list at connect
	// would show the fallback until it reconnected.
	harnessID, harnessCh := s.mgr.SubscribeHarnesses()
	defer s.mgr.UnsubscribeHarnesses(harnessID)

	// The project registry is machine-level and shared across paired devices,
	// so adding, editing or removing one pushes the whole list to every
	// connection rather than waiting for each to reconnect.
	projectsID, projectsCh := s.mgr.SubscribeProjects()
	defer s.mgr.UnsubscribeProjects(projectsID)

	// Quota changes push the whole cached list the same way: a live
	// rate-limit event from a running thread lands on the Limits page of
	// every paired device, not just the one that asked.
	quotaID, quotaCh := s.mgr.SubscribeQuota()
	defer s.mgr.UnsubscribeQuota(quotaID)

	// Agents are shared across devices like projects, and their list carries
	// live state (thread, epoch, the prompt a restart is waiting to apply),
	// so every change pushes the whole list.
	agentsID, agentsCh := s.mgr.SubscribeAgents()
	defer s.mgr.UnsubscribeAgents(agentsID)

	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-listCh:
				c.sendListChanges()
			case <-harnessCh:
				c.send(serverFrame{Type: "harnesses", Harnesses: s.mgr.Harnesses(ctx)})
			case <-projectsCh:
				c.sendProjects()
			case <-quotaCh:
				c.send(serverFrame{Type: "quotas", Quotas: s.mgr.Quotas()})
			case <-agentsCh:
				c.sendAgents()
			}
		}
	}()

	for {
		typ, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		if typ != websocket.MessageText {
			continue
		}
		var f clientFrame
		if err := json.Unmarshal(data, &f); err != nil {
			c.send(serverFrame{Type: "error", Error: "malformed frame"})
			continue
		}
		c.dispatch(f)
	}
}

func (c *conn) dispatch(f clientFrame) {
	switch f.Type {
	case "hello":
		c.listMu.Lock()
		defer c.listMu.Unlock()
		// Whatever changed before this read is in it; whatever changes after
		// is marked again and goes out as a delta behind the welcome.
		c.srv.mgr.TakeListChanges(c.listSub)
		threads, _ := c.srv.mgr.List(c.ctx)
		projects, _ := c.srv.mgr.Projects(c.ctx)
		agents, _ := c.srv.mgr.Agents(c.ctx)
		c.welcomed = true
		c.send(serverFrame{
			Type:      "welcome",
			ServerID:  c.srv.id,
			Build:     c.srv.web.BuildID(),
			Threads:   threads,
			Harnesses: c.srv.mgr.Harnesses(c.ctx),
			Projects:  projects,
			Agents:    agents,
			Quotas:    c.srv.mgr.Quotas(),
			Access:    c.srv.access(c.ctx),
		})

	case "attach":
		c.attach(f)

	case "detach":
		c.detach(f.ThreadID)

	case "command":
		// Off the read loop: creating a thread spawns a harness process and
		// a prompt can wait on the actor, neither of which may stall the
		// connection's other frames. Acks carry their commandId, so order
		// does not matter.
		go c.command(f)

	case "presence":
		c.srv.setPresence(c, f.Visible, f.ThreadID)

	case "ping":
		c.send(serverFrame{Type: "pong"})
	}
}

// sendListChanges sends the rows that changed since the last list frame, in
// one "threads_delta" frame: an upsert for a row that is there, a remove for
// one that is gone. When the manager could not keep the ids it sends the
// whole list instead, as a "threads" frame. Only this connection's list
// goroutine calls it, so its frames go out in the order they were read.
func (c *conn) sendListChanges() {
	c.listMu.Lock()
	defer c.listMu.Unlock()
	if !c.welcomed {
		return // the welcome reads them all
	}
	ids, all := c.srv.mgr.TakeListChanges(c.listSub)
	if all {
		threads, err := c.srv.mgr.List(c.ctx)
		if err != nil {
			return
		}
		c.send(serverFrame{Type: "threads", Threads: threads})
		return
	}
	ops := make([]listOp, 0, len(ids))
	for _, id := range ids {
		row, err := c.srv.mgr.Row(c.ctx, id)
		switch {
		case errors.Is(err, store.ErrNotFound):
			ops = append(ops, listOp{Op: "remove", ID: id})
		case err == nil:
			ops = append(ops, listOp{Op: "upsert", Thread: &row})
		}
	}
	if len(ops) > 0 {
		c.send(serverFrame{Type: "threads_delta", Ops: ops})
	}
}

func (c *conn) sendProjects() {
	projects, err := c.srv.mgr.Projects(c.ctx)
	if err != nil {
		return
	}
	c.send(serverFrame{Type: "projects", Projects: projects})
}

// attach implements the ordering the spec calls load-bearing: subscribe first,
// then read history, then mark synchronized, then drain what buffered. Every
// attach naming a thread is answered by exactly one "synchronized" or one
// "error" carrying that thread id, and no other error carries one: the client
// counts answers to know when its replay is over (web/src/client.ts).
func (c *conn) attach(f clientFrame) {
	started := time.Now()
	if f.ThreadID == "" {
		c.send(serverFrame{Type: "error", Error: "attach requires threadId"})
		return
	}
	c.detach(f.ThreadID) // re-attach is idempotent

	after := int64(0)
	hasCursor := f.AfterSeq != nil
	if hasCursor {
		after = *f.AfterSeq
	}

	var (
		actor           *thread.Actor
		sub             *thread.Subscriber
		res             thread.AttachResult
		restoreDuration time.Duration
	)
	for retried := false; ; retried = true {
		var err error
		if actor, err = c.srv.mgr.View(c.ctx, f.ThreadID); err != nil {
			c.send(serverFrame{Type: "error", ThreadID: f.ThreadID, Error: err.Error()})
			return
		}
		restoreDuration = time.Since(started)

		// 1. Subscribe first, so nothing can land in the gap between the read
		//    below and the start of live delivery.
		sub = actor.Subscribe()

		if res, err = actor.Attach(c.ctx, after, hasCursor, SnapshotItems); err == nil {
			break
		}
		actor.Unsubscribe(sub)
		// An actor that stopped under the read is replaced by the next View.
		// The client does not try again after an error, so this does.
		if !retried && errors.Is(err, thread.ErrClosed) {
			continue
		}
		c.send(serverFrame{Type: "error", ThreadID: f.ThreadID, Error: err.Error()})
		return
	}

	payloadBytes := 0
	switch res.Kind {
	case thread.AttachSnapshot:
		// Already windowed, the same as the HTTP snapshot: this branch is the
		// fallback for exactly the threads too big to replay.
		payloadBytes += c.send(serverFrame{Type: "snapshot", ThreadID: f.ThreadID, Seq: res.Seq, State: res.Snapshot})
	default:
		// One frame for the whole catch-up, so the client applies it in one
		// go rather than rendering once per event.
		if len(res.Events) > 0 {
			payloadBytes += c.send(serverFrame{Type: "replay", ThreadID: f.ThreadID, Seq: res.Seq, Events: res.Events})
		}
	}
	payloadBytes += c.send(serverFrame{Type: "synchronized", ThreadID: f.ThreadID, Seq: res.Seq})
	// A turn status is not in the log, so the catch-up above cannot carry
	// it: a phone joining mid-retry would otherwise see a turn that looks hung.
	if st := actor.TurnStatus(); st != nil {
		payloadBytes += c.send(serverFrame{Type: "turn_status", ThreadID: f.ThreadID, TurnStatus: st})
	}
	c.srv.logf("thread_attach thread=%s duration_ms=%d restore_ms=%d payload_bytes=%d kind=%s seq=%d events=%d",
		f.ThreadID, time.Since(started).Milliseconds(), restoreDuration.Milliseconds(), payloadBytes, res.Kind, res.Seq, len(res.Events))

	ctx, cancel := context.WithCancel(c.ctx)
	c.amu.Lock()
	c.attached[f.ThreadID] = func() {
		cancel()
		actor.Unsubscribe(sub)
	}
	c.amu.Unlock()

	// 2. Drain the live queue. Events at or below the catch-up point are
	//    dropped here; the client also discards seq <= lastApplied.
	go func() {
		defer actor.Unsubscribe(sub)
		for {
			select {
			case <-ctx.Done():
				return
			case <-sub.Resync:
				c.send(serverFrame{Type: "resync", ThreadID: f.ThreadID})
				return
			case <-sub.ComposerChanged:
				c.send(serverFrame{Type: "composer_items_changed", ThreadID: f.ThreadID})
			case <-sub.StatusChanged:
				c.send(serverFrame{Type: "turn_status", ThreadID: f.ThreadID, TurnStatus: actor.TurnStatus()})
			case ev, ok := <-sub.Ch:
				if !ok {
					// The actor stopped: its harness died, or its workspace is
					// being torn down. What happens to the thread next happens
					// on another actor, which this page has to attach to. Unless
					// the server is stopping: then the page reconnects anyway.
					if ctx.Err() == nil && !c.srv.mgr.ShuttingDown() {
						c.send(serverFrame{Type: "resync", ThreadID: f.ThreadID})
					}
					return
				}
				if ev.Seq <= res.Seq {
					continue
				}
				ev = projection.WireEvent(ev)
				c.send(serverFrame{Type: "event", ThreadID: f.ThreadID, Seq: ev.Seq, Event: &ev})
			}
		}
	}()
}

func (c *conn) detach(threadID string) {
	c.amu.Lock()
	cancel, ok := c.attached[threadID]
	delete(c.attached, threadID)
	c.amu.Unlock()
	if ok {
		cancel()
	}
}

// ownsFlow reports whether this connection began the flow. Prompt answers may
// carry secrets and cancellation kills the flow, so both are refused for a
// flow some other connection is running — flows are connection-scoped by
// contract, not just by delivery.
func (c *conn) ownsFlow(id string) bool {
	c.flowMu.Lock()
	defer c.flowMu.Unlock()
	return c.flows[id]
}

func (c *conn) cancelFlows() {
	c.flowMu.Lock()
	ids := make([]string, 0, len(c.flows))
	for id := range c.flows {
		ids = append(ids, id)
	}
	c.flowMu.Unlock()
	for _, id := range ids {
		c.srv.mgr.CancelAuthFlow(id)
	}
}

func (c *conn) detachAll() {
	c.amu.Lock()
	all := c.attached
	c.attached = map[string]context.CancelFunc{}
	c.amu.Unlock()
	for _, cancel := range all {
		cancel()
	}
}

// commandTimeout bounds one command. Every command here either talks to a
// local process or reads the log, and one that has not answered in a minute is
// wedged.
const commandTimeout = 60 * time.Second

// fetchCommandTimeout is for the two commands that do go out to the network:
// fetching a skills source. It covers npx running out its own time and git
// then being tried instead.
const fetchCommandTimeout = 250 * time.Second

// cardCommandTimeout is for answering a card, which can install skills, check
// a server and connect it to a live session in one go, or publish a share,
// which has publishTimeout to itself and must still be recorded after.
const cardCommandTimeout = publishTimeout + time.Minute

// rewindCommandTimeout is for a rewind, which can restart the harness to fork
// its conversation (up to two minutes) and then wait behind the last turn's
// snapshot to put the files back (up to two more).
const rewindCommandTimeout = 5 * time.Minute

// restartCommandTimeout is for a restart, which stops the harness and starts
// a new one; a slow harness start alone can take a minute or more.
const restartCommandTimeout = 5 * time.Minute

// closeChildTimeout bounds a close_child teardown, which runs on after the
// command is acked: waiting on a worktree being made, then on each cleanup.
const closeChildTimeout = 10 * time.Minute

// delegated is the delegated thread a command's args name: one with a
// parent, as a parent's view of its work shows it.
func (s *Server) delegated(ctx context.Context, args json.RawMessage) (store.ThreadMeta, error) {
	var a threadArgs
	if err := json.Unmarshal(args, &a); err != nil {
		return store.ThreadMeta{}, err
	}
	meta, err := s.store.Thread(ctx, a.ThreadID)
	if err != nil {
		return meta, err
	}
	if meta.ParentID == "" {
		return meta, fmt.Errorf("thread %s was not delegated by another thread", a.ThreadID)
	}
	return meta, nil
}

func timeoutFor(command string) time.Duration {
	switch command {
	case "stage_skills", "stage_update":
		return fetchCommandTimeout
	case "resolve_card":
		return cardCommandTimeout
	case "rewind_thread":
		return rewindCommandTimeout
	// A new prompt restarts the agent's live thread; creating an agent or a
	// new thread for one can start a harness and send it the first message.
	case "restart_thread", "save_agent_revision", "create_agent", "agent_new_thread", "archive_agent":
		return restartCommandTimeout
	}
	return commandTimeout
}

// threadOfArgs reads the thread a command is about out of its arguments.
//
// Clients address a thread inside args rather than on the frame, so the
// stored command row would otherwise have no thread and survive that
// thread's deletion.
func threadOfArgs(args json.RawMessage) string {
	if len(args) == 0 {
		return ""
	}
	var a struct {
		ThreadID string `json:"threadId"`
		// Creating a private chat: there is no thread yet, but its record,
		// whose reply carries the new chat, must not reach the disk either.
		Private bool `json:"private"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return ""
	}
	if a.ThreadID == "" && a.Private {
		return ephemeral.Unborn
	}
	return a.ThreadID
}

// command executes an idempotent command. A repeated commandId replays the
// stored result rather than re-executing, so a retry after a dropped
// connection cannot double-send a prompt.
func (c *conn) command(f clientFrame) {
	if f.CommandID == "" {
		f.CommandID = uuid.NewString()
	}
	if f.ThreadID == "" {
		f.ThreadID = threadOfArgs(f.Args)
	}

	// The command ledger exists so that retrying a dropped mutation cannot
	// run it twice — it is a record of user operations. A poll is not one:
	// nothing is mutated, replaying it would return a stale answer rather
	// than protect anything, and a row per poll would grow the table for as
	// long as the tab stayed open. So a poll executes without a ledger entry.
	if pollingCommand(f.Command) || ephemeralCommand(f.Command) {
		ctx, cancel := context.WithTimeout(context.Background(), timeoutFor(f.Command))
		defer cancel()
		result, err := c.execute(ctx, f)
		c.ack(f.CommandID, result, err)
		return
	}

	// A command belongs to the user operation, not to the socket that happened
	// to carry it. Let it finish and persist its result after a disconnect so a
	// reconnect can recover the acknowledgement with the same command id.
	ctx, cancel := context.WithTimeout(context.Background(), timeoutFor(f.Command))
	defer cancel()

	for {
		stored, done, err := c.srv.store.ClaimCommand(ctx, f.CommandID, f.ThreadID)
		switch {
		case errors.Is(err, store.ErrCommandInProgress):
			select {
			case <-time.After(25 * time.Millisecond):
				continue
			case <-ctx.Done():
				c.ack(f.CommandID, nil, ctx.Err())
				return
			}
		case err != nil:
			c.ack(f.CommandID, nil, err)
			return
		case done:
			c.send(serverFrame{Type: "ack", CommandID: f.CommandID, Result: stored})
			return
		default:
			goto claimed
		}
	}

claimed:
	result, err := c.execute(ctx, f)
	if err != nil {
		// A failed command is not done; release the claim so retrying this exact
		// user operation can try again.
		_ = c.srv.store.ReleaseCommand(context.Background(), f.CommandID)
		c.ack(f.CommandID, nil, err)
		return
	}
	if err := c.srv.store.CompleteCommand(context.Background(), f.CommandID, result); err != nil {
		c.ack(f.CommandID, nil, fmt.Errorf("command ran but its result could not be persisted: %w", err))
		return
	}
	c.ack(f.CommandID, result, nil)
}

// pollingCommand reports whether a command is a pure read the client issues on
// a timer rather than a user issuing it once. Kept to exactly the commands that
// are polled: everything else, including every read a user's own click causes,
// keeps the replay guarantee it has always had. The usage reads belong here
// too: they are pure reads of provider or log state that changes on its own,
// so replaying a stored one would answer yesterday's question, and a ledger
// row per view switch would grow the table for as long as the page was open.
func pollingCommand(name string) bool {
	return name == "thread_pr" || name == "usage_report" || name == "quota_refresh"
}

// ephemeralCommand reports whether a command must bypass the command ledger.
// The auth-flow commands qualify twice over: an auth_respond may carry a
// secret, which must never touch a durable table even as a claimed row, and a
// flow is connection-scoped, so replaying any of these against a dead flow is
// meaningless. The overview and the model-settings read are live reads whose
// stored answers would only ever be stale.
func ephemeralCommand(name string) bool {
	switch name {
	case "auth_begin", "auth_respond", "auth_cancel", "provider_auth_overview", "provider_model_settings":
		return true
	// Skill reads are reads of files on disk that change underneath; a stored
	// answer would be stale. save_skill is idempotent (it writes the whole
	// file), so replaying it is harmless and skipping the ledger costs nothing.
	case "list_skills", "read_skill", "read_skill_file", "save_skill":
		return true
	// Previews out of a staging dir and the library's git status: reads of
	// disk again. The fetches that make a staging dir are not here: a retried
	// stage_skills gets the staging dir it already made, not a second fetch.
	case "read_staged_file", "read_update_file", "skills_git_status":
		return true
	// An answered card can carry the values the user typed into it, and a
	// repeated answer gets the stored outcome from the card book instead.
	case "resolve_card":
		return true
	// It carries the ElevenLabs key, and setting it twice is setting it once.
	case "set_elevenlabs_key":
		return true
	}
	if agentReadCommand(name) {
		return true
	}
	// Connections: reads of live state (a stored answer would be stale),
	// saves that carry credentials (which must not sit in a claimed row), and
	// writes that are idempotent or refuse a repeat on their own.
	return connectionCommands[name]
}

func (c *conn) execute(ctx context.Context, f clientFrame) (any, error) {
	if connectionCommands[f.Command] {
		return c.srv.connectionsCommand(ctx, f.Command, f.Args)
	}
	if agentCommands[f.Command] {
		return c.srv.agentCommand(ctx, f.Command, f.Args)
	}
	switch f.Command {
	case "create_thread":
		var a createArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		var actor *thread.Actor
		var err error
		switch {
		case a.Assistant:
			actor, err = c.srv.mgr.CreateAssistant(ctx, thread.AssistantOptions{Title: a.Title, Harness: a.Harness, Instance: a.Instance, Model: a.Model, Mode: a.Mode, Effort: a.Effort, ServiceTier: a.ServiceTier, Pinned: a.Pinned, Private: a.Private})
		case a.ProjectID == "":
			return nil, errors.New("a thread belongs to a project; choose one")
		default:
			actor, err = c.srv.mgr.CreateProject(ctx, thread.CreateProjectOptions{ProjectID: a.ProjectID, Title: a.Title, Harness: a.Harness, Instance: a.Instance, Model: a.Model, Mode: a.Mode, Effort: a.Effort, ServiceTier: a.ServiceTier, AgentSettingsExplicit: a.AgentSettingsExplicit, Branch: a.Branch, Workspace: a.Workspace, WorkspacePath: a.WorkspacePath, FolderID: a.FolderID, BaseRef: a.BaseRef, Pinned: a.Pinned})
		}
		if err != nil {
			return nil, err
		}
		if a.Text == "" {
			return map[string]any{"threadId": actor.ID}, nil
		}
		// The thread exists now, so failing the command would have a retry
		// make a second one. The message is handed back instead.
		if _, err := actor.PromptWith(ctx, a.Text, nil, proto.DeliveryDefault, proto.OriginHuman, f.CommandID, nil); err != nil {
			return map[string]any{"threadId": actor.ID, "promptError": err.Error()}, nil
		}
		c.srv.mgr.NotifyThread(actor.ID)
		return map[string]any{"threadId": actor.ID}, nil

	case "prompt", "schedule_prompt":
		var a promptArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		var actor *thread.Actor
		var err error
		if f.Command == "schedule_prompt" {
			actor, err = c.srv.mgr.View(ctx, a.ThreadID)
		} else {
			actor, err = c.srv.mgr.Get(ctx, a.ThreadID)
		}
		if err != nil {
			return nil, err
		}
		switch a.Delivery {
		case proto.DeliveryDefault, proto.DeliverySteer, proto.DeliveryQueue:
		default:
			return nil, fmt.Errorf("unknown delivery %q", a.Delivery)
		}
		images, err := c.promptImages(a.ThreadID, a.ImageIDs)
		if err != nil {
			return nil, err
		}
		if len(a.Files) > 0 {
			trailer, err := c.srv.attachedFiles(ctx, actor, a.Files)
			if err != nil {
				return nil, err
			}
			a.Text += trailer
		}
		if f.Command == "schedule_prompt" {
			_, err := actor.Schedule(ctx, proto.ScheduledPrompt{ID: a.ID, Revision: a.Revision, Prompt: a.Text, Images: images, DueAt: a.DueAt, TimeZone: a.TimeZone, Cron: a.Cron, Title: a.Title})
			if err != nil {
				return nil, err
			}
			c.srv.mgr.NotifyThread(a.ThreadID)
			return map[string]any{"scheduleId": a.ID}, nil
		}
		res, err := actor.PromptWith(ctx, a.Text, images, a.Delivery, proto.OriginHuman, f.CommandID, nil)
		if err != nil {
			return nil, err
		}
		c.srv.mgr.NotifyThread(a.ThreadID)
		return promptResult(res), nil

	case "cancel_schedule", "send_schedule":
		var a struct {
			ThreadID string `json:"threadId"`
			ID       string `json:"id"`
			Revision int    `json:"revision"`
		}
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.View(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.ScheduleAction(ctx, f.Command, a.ID, a.Revision); err != nil {
			return nil, err
		}
		c.srv.mgr.NotifyThread(a.ThreadID)
		return nil, nil
	case "dequeue_prompt":
		var a struct {
			ThreadID string `json:"threadId"`
			QueueID  string `json:"queueId"`
		}
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// View, not Get: taking a prompt back needs no harness, and activating
		// one would start the head of the queue before this could remove it.
		actor, err := c.srv.mgr.View(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.DequeuePrompt(ctx, a.QueueID); err != nil {
			return nil, err
		}
		return map[string]any{"status": "removed"}, nil

	case "edit_queued_prompt":
		var a editQueuedArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// View, for the same reason as dequeue_prompt: activating would start
		// the head of the queue before the edit could reach it.
		actor, err := c.srv.mgr.View(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		var images *[]proto.PromptImage
		if a.ImageIDs != nil {
			resolved, err := c.promptImages(a.ThreadID, *a.ImageIDs)
			if err != nil {
				return nil, err
			}
			images = &resolved
		}
		if err := actor.EditQueuedPrompt(ctx, a.QueueID, a.Text, images, nil); err != nil {
			return nil, err
		}
		return map[string]any{"status": "edited"}, nil

	case "send_queued_prompt":
		var a struct {
			ThreadID string `json:"threadId"`
			QueueID  string `json:"queueId"`
		}
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		res, err := actor.SendQueuedPrompt(ctx, a.QueueID)
		if err != nil {
			return nil, err
		}
		c.srv.mgr.NotifyThread(a.ThreadID)
		return promptResult(res), nil

	case "resume_queue":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.ResumeQueue(ctx); err != nil {
			return nil, err
		}
		return map[string]any{"status": "resumed"}, nil

	case "continue_thread":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		turnID, err := actor.Continue(ctx)
		if err != nil {
			return nil, err
		}
		c.srv.mgr.NotifyThread(a.ThreadID)
		return map[string]any{"turnId": turnID}, nil

	case "cancel":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// Stop stops what the thread delegated too, all the way down, whether
		// or not the thread itself is still running.
		if _, err := c.srv.stopDescendants(ctx, a.ThreadID); err != nil {
			return nil, err
		}
		actor, ok := c.srv.mgr.Peek(a.ThreadID)
		if !ok {
			return map[string]any{"status": "idle"}, nil
		}
		if err := actor.Cancel(ctx); err != nil {
			return nil, err
		}
		return map[string]any{"status": "cancelling"}, nil

	case "interrupt_child":
		// What the parent's own thread_interrupt does: the child and all it
		// delegated stop, and none of it is news, so the parent is not woken
		// with a stopped result and stops waiting on it. Unlike "cancel", a
		// child's own stop button, which leaves it owed.
		meta, err := c.srv.delegated(ctx, f.Args)
		if err != nil {
			return nil, err
		}
		n, err := c.srv.stopTree(ctx, meta.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"status": "stopped", "descendants": n}, nil

	case "close_child":
		// What the parent's own thread_close does. A teardown can wait
		// minutes on a worktree being made, so it is accepted once the tree
		// is stopped and runs on; the list shows it cleaning, then closed.
		meta, err := c.srv.delegated(ctx, f.Args)
		if err != nil {
			return nil, err
		}
		if _, err := c.srv.stopTree(ctx, meta.ID); err != nil {
			return nil, err
		}
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), closeChildTimeout)
			defer cancel()
			if _, err := c.srv.closeTree(ctx, meta); err != nil {
				c.srv.logf("close delegated thread %s: %v", meta.ID, err)
			}
		}()
		return map[string]any{"status": "closing"}, nil

	case "ack_work":
		var a markViewedArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.AckWork(ctx, a.ThreadID, a.Seq); err != nil {
			return nil, err
		}
		return map[string]any{"status": "acked"}, nil

	case "stop_job":
		var a jobArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, ok := c.srv.mgr.Peek(a.ThreadID)
		if !ok {
			return nil, errors.New("this thread's harness is not running")
		}
		if err := actor.StopJob(ctx, a.JobID); err != nil {
			return nil, err
		}
		return map[string]any{"status": "stopping"}, nil

	case "thread_job_output":
		var a jobOutputArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.View(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		return actor.JobOutput(ctx, a.JobID, a.Offset)

	case "set_mode":
		var a setModeArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.SetMode(ctx, a.Mode); err != nil {
			return nil, err
		}
		return map[string]any{"mode": a.Mode}, nil

	case "rewind_thread":
		var a rewindArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.Rewind(ctx, a.TurnID, a.RestoreFiles); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil

	case "set_model":
		var a setModelArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.SetModel(ctx, a.Model); err != nil {
			return nil, err
		}
		return map[string]any{"model": a.Model}, nil

	case "switch_account":
		var a switchAccountArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.SwitchAccount(ctx, a.ThreadID, a.Instance); err != nil {
			return nil, err
		}
		return map[string]any{"instance": a.Instance}, nil

	case "restart_thread":
		var a restartArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		pending, err := c.srv.mgr.RestartThread(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"pending": pending}, nil

	case "cancel_restart":
		var a restartArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.CancelRestart(ctx, a.ThreadID); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil

	case "set_effort":
		var a setEffortArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.SetEffort(ctx, a.Effort); err != nil {
			return nil, err
		}
		return map[string]any{"effort": a.Effort}, nil

	case "set_service_tier":
		var a setServiceTierArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		if err := actor.SetServiceTier(ctx, a.ServiceTier); err != nil {
			return nil, err
		}
		return map[string]any{"serviceTier": a.ServiceTier}, nil

	case "set_thread_pinned":
		var a setThreadPinnedArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.SetThreadPinned(ctx, a.ThreadID, a.Pinned); err != nil {
			return nil, err
		}
		return map[string]any{"pinned": a.Pinned}, nil

	case "rename_thread":
		var a renameThreadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		title, err := c.srv.mgr.RenameThread(ctx, a.ThreadID, a.Title)
		if err != nil {
			return nil, err
		}
		return map[string]any{"title": title}, nil

	case "set_thread_position":
		var a setThreadPositionArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.SetThreadPosition(ctx, a.ThreadID, a.Position); err != nil {
			return nil, err
		}
		return map[string]any{"position": a.Position}, nil

	case "mark_thread_viewed":
		var a markViewedArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.MarkThreadViewed(ctx, a.ThreadID, a.Seq); err != nil {
			return nil, err
		}
		return map[string]any{"status": "viewed"}, nil

	case "mark_thread_unread":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.MarkThreadUnread(ctx, a.ThreadID); err != nil {
			return nil, err
		}
		return map[string]any{"status": "unread"}, nil

	case "list_composer_items":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		items, err := actor.ComposerItems(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"items": items}, nil

	case "list_draft_composer_items":
		var a draftComposerItemsArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		items, err := c.srv.mgr.DraftComposerItems(ctx, a.Harness, a.Instance, a.ProjectID, a.FolderID, a.WorkspacePath)
		if err != nil {
			return nil, err
		}
		return map[string]any{"items": items}, nil

	case "run_composer_action":
		var a runComposerActionArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, err := c.srv.mgr.Get(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		return actor.RunComposerAction(ctx, a.Action, a.Args, a.Invocation)

	case "resolve_permission":
		var a resolveArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, ok := c.srv.mgr.Peek(a.ThreadID)
		if !ok {
			return nil, errors.New("thread is not live")
		}
		err := actor.ResolvePermission(ctx, a.RequestID, adapter.PermissionOutcome{
			Outcome: normaliseOutcome(a.Outcome), OptionID: a.OptionID,
		})
		if errors.Is(err, thread.ErrAlreadyResolved) {
			return map[string]any{"status": "already_resolved"}, nil
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"status": "resolved"}, nil

	case "resolve_elicitation":
		var a resolveElicitationArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		actor, ok := c.srv.mgr.Peek(a.ThreadID)
		if !ok {
			return nil, errors.New("thread is not live")
		}
		action := a.Action
		if action != "accept" && action != "decline" && action != "cancel" {
			action = "cancel"
		}
		err := actor.ResolveElicitation(ctx, a.RequestID, adapter.ElicitationResult{Action: action, Value: a.Value})
		if errors.Is(err, thread.ErrAlreadyResolved) {
			return map[string]any{"status": "already_resolved"}, nil
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"status": "resolved"}, nil

	case "resolve_card":
		a, err := decode[resolveCardArgs](f.Args)
		if err != nil {
			return nil, err
		}
		return c.srv.resolveCard(ctx, a)

	case "enable_https":
		return c.srv.setHTTPS(ctx, true)

	case "disable_https":
		return c.srv.setHTTPS(ctx, false)

	case "recheck_harnesses":
		c.srv.mgr.RecheckHarnesses()
		return map[string]any{"harnesses": c.srv.mgr.Harnesses(ctx)}, nil

	case "list_workspaces":
		var a listWorkspacesArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		spaces, err := c.srv.mgr.ListWorkspaces(ctx, a.ProjectID, a.FolderID)
		if err != nil {
			return nil, err
		}
		// Issues are fetched separately. They are advisory — they seed
		// branch-name suggestions — but `gh` can take twelve seconds to answer,
		// and the workspace list carries the warning that another thread is
		// already in a checkout. Making that warning wait on a network call is
		// making it arrive after the decision it exists to inform.
		return map[string]any{"workspaces": spaces}, nil

	case "list_issues":
		var a listWorkspacesArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		issues, issuesErr := c.srv.mgr.ListIssues(ctx, a.ProjectID, a.FolderID)
		return map[string]any{"issues": issues, "issuesError": issuesErr}, nil

	case "thread_pr":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// Shaped like list_issues: the pull request is advisory, `gh` can take
		// seconds to answer, and not knowing is an ordinary answer rather than
		// a failure — so the reason travels beside the result, not as an error.
		pr, prErr := c.srv.mgr.ThreadPR(ctx, a.ThreadID)
		return map[string]any{"pr": pr, "prError": prErr}, nil

	case "thread_changes":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		changes, err := c.srv.mgr.ThreadChanges(ctx, a.ThreadID, a.request())
		if err != nil {
			return nil, err
		}
		return map[string]any{"changes": changes}, nil

	case "thread_commits":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		commits, err := c.srv.mgr.ThreadCommits(ctx, a.ThreadID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"commits": commits}, nil

	case "thread_file_diff":
		var a fileDiffArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		opts := thread.PatchOptions{IgnoreWhitespace: a.IgnoreWhitespace, FullContext: a.FullContext}
		diff, err := c.srv.mgr.ThreadFileDiff(ctx, a.ThreadID, a.Path, a.request(), opts)
		if err != nil {
			return nil, err
		}
		return map[string]any{"diff": diff}, nil

	case "thread_diff_find":
		var a diffFindArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		paths, err := c.srv.mgr.ThreadDiffFind(ctx, a.ThreadID, a.Query, a.request())
		if err != nil {
			return nil, err
		}
		return map[string]any{"paths": paths}, nil

	case "thread_file_tree":
		var a fileTreeArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		tree, err := c.srv.mgr.ThreadFileTree(ctx, a.ThreadID, a.IncludeIgnored)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tree": tree}, nil

	case "list_skills", "read_skill", "read_skill_file", "save_skill", "create_skill",
		"set_skill_mode", "remove_skill", "set_claude_sync", "set_claude_bundled", "set_claude_builtin", "set_codex_bundled", "stage_skills", "read_staged_file", "install_staged", "discard_staged",
		"skills_git_status", "commit_skills", "stage_update", "read_update_file", "apply_update":
		var a skillArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return c.srv.skillCommand(ctx, f.Command, a)

	case "thread_read_file":
		var a readFileArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		file, err := c.srv.mgr.ThreadReadFile(ctx, a.ThreadID, a.Path)
		if err != nil {
			return nil, err
		}
		return map[string]any{"file": file}, nil

	case "usage_report":
		var a usageReportArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		report, err := c.srv.mgr.UsageReport(ctx, a.Range)
		if err != nil {
			return nil, err
		}
		return map[string]any{"report": report}, nil

	case "quota_refresh":
		var a quotaRefreshArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// One provider's failure is that provider's status to report, not the
		// command's: every instance is refreshed and every outcome travels in
		// its own row, so one provider failing never blanks another.
		if a.Instance != "" {
			status, err := c.srv.mgr.RefreshQuota(ctx, a.Instance)
			if err != nil {
				return nil, err
			}
			return map[string]any{"quotas": []thread.QuotaStatus{status}}, nil
		}
		for _, status := range c.srv.mgr.Quotas() {
			_, _ = c.srv.mgr.RefreshQuota(ctx, status.Instance)
		}
		return map[string]any{"quotas": c.srv.mgr.Quotas()}, nil

	case "get_user_config":
		cfg, err := userconfig.Load()
		if err != nil {
			return nil, err
		}
		// Provider instances are server-side configuration: their entries never
		// travel to a client, so no env value — secret or not — can leak
		// through the settings surface.
		cfg.Providers = nil
		return map[string]any{"userConfig": cfg, "hasElevenLabsKey": c.srv.speech.HasKey(), "defaultAssistantPrompt": userconfig.DefaultAssistantPrompt}, nil

	case "save_user_config":
		var a saveUserConfigArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		// Clients never see the providers, so a client echoing config back must
		// not be able to erase (or author) them; the on-disk entries win.
		// Update, not Load-then-Save: provider management writes the same file,
		// and interleaving would silently drop whichever half wrote first.
		if err := userconfig.CheckBranchFormat(a.Config.BranchFormat); err != nil {
			return nil, err
		}
		cfg, err := userconfig.Update(func(cur *userconfig.Config) error {
			a.Config.Providers = cur.Providers
			*cur = a.Config
			return nil
		})
		if err != nil {
			return nil, err
		}
		c.srv.mgr.UserConfigChanged()
		cfg.Providers = nil
		return map[string]any{"userConfig": cfg, "hasElevenLabsKey": c.srv.speech.HasKey(), "defaultAssistantPrompt": userconfig.DefaultAssistantPrompt}, nil

	case "set_elevenlabs_key":
		var a setElevenLabsKeyArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.speech.SetKey(ctx, a.Key); err != nil {
			return nil, err
		}
		c.srv.speechFailures.forget()
		return map[string]any{"hasElevenLabsKey": c.srv.speech.HasKey()}, nil

	case "add_provider_instance":
		var a saveProviderInstanceArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.AddProviderInstance(a.Spec); err != nil {
			return nil, err
		}
		return map[string]any{"status": "added"}, nil

	case "save_provider_instance":
		var a saveProviderInstanceArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.SaveProviderInstance(a.Spec); err != nil {
			return nil, err
		}
		return map[string]any{"status": "saved"}, nil

	case "delete_provider_instance":
		var a instanceArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.DeleteProviderInstance(a.InstanceID); err != nil {
			return nil, err
		}
		return map[string]any{"status": "deleted"}, nil

	case "use_shared_config":
		var a useSharedConfigArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		backup, err := c.srv.mgr.UseSharedConfig(a.InstanceID, a.Entry)
		if err != nil {
			return nil, err
		}
		return map[string]any{"backup": backup}, nil

	case "provider_model_settings":
		var a instanceArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		values, err := c.srv.mgr.ModelSettings(a.InstanceID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"modelSettings": values}, nil

	case "set_model_setting":
		var a modelSettingArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.SetModelSetting(a.InstanceID, a.ModelID, a.Value); err != nil {
			return nil, err
		}
		values, err := c.srv.mgr.ModelSettings(a.InstanceID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"modelSettings": values}, nil

	case "provider_auth_overview":
		var a instanceArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		auth, err := c.srv.mgr.AuthOverview(ctx, a.InstanceID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"auth": auth}, nil

	case "auth_begin":
		var a authBeginArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		flowID, events, err := c.beginFlow(a)
		if err != nil {
			return nil, err
		}
		c.flowMu.Lock()
		c.flows[flowID] = true
		c.flowMu.Unlock()
		// The pump sends narration only to this connection and never persists
		// it. The channel closes after the flow's final Done event; a dead
		// socket's flows are cancelled by cancelFlows, which is what unblocks
		// this goroutine.
		go func() {
			defer func() {
				c.flowMu.Lock()
				delete(c.flows, flowID)
				c.flowMu.Unlock()
			}()
			for ev := range events {
				e := ev
				c.send(serverFrame{Type: "auth_event", AuthFlow: &e})
			}
		}()
		return map[string]any{"flowId": flowID}, nil

	case "auth_respond":
		var a authRespondArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if !c.ownsFlow(a.FlowID) {
			return nil, fmt.Errorf("no running authentication flow %q on this connection", a.FlowID)
		}
		if err := c.srv.mgr.RespondAuthFlow(a.FlowID, a.PromptID, a.Value); err != nil {
			return nil, err
		}
		return map[string]any{"status": "ok"}, nil

	case "auth_cancel":
		var a authCancelArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if !c.ownsFlow(a.FlowID) {
			return nil, fmt.Errorf("no running authentication flow %q on this connection", a.FlowID)
		}
		c.srv.mgr.CancelAuthFlow(a.FlowID)
		return map[string]any{"status": "cancelled"}, nil

	case "logout_provider":
		var a logoutArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.LogoutInstance(ctx, a.InstanceID, a.MethodID); err != nil {
			return nil, err
		}
		return map[string]any{"status": "disconnected"}, nil

	case "create_project":
		var a thread.NewProjectOptions
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		p, err := c.srv.mgr.NewProject(ctx, a)
		if err != nil {
			return nil, err
		}
		return map[string]any{"project": p}, nil

	case "add_folder":
		var a addFolderArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		p, err := c.srv.mgr.AddFolder(ctx, a.ProjectID, a.AddFolderOptions)
		if err != nil {
			return nil, err
		}
		return map[string]any{"project": p}, nil

	case "remove_folder":
		var a removeFolderArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		p, err := c.srv.mgr.RemoveFolder(ctx, a.ProjectID, a.FolderID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"project": p}, nil

	case "list_github_repos":
		repos, err := c.srv.mgr.GitHubRepos(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"repos": repos}, nil

	case "save_project":
		var a saveProjectArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		p, err := c.srv.mgr.SaveProject(ctx, a.ProjectID, a.Name, a.Defaults)
		if err != nil {
			return nil, err
		}
		return map[string]any{"project": p}, nil

	case "save_folder":
		var a saveFolderArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		p, err := c.srv.mgr.SaveFolder(ctx, a.ProjectID, a.Folder)
		if err != nil {
			return nil, err
		}
		return map[string]any{"project": p}, nil

	case "delete_project":
		var a deleteProjectArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		if err := c.srv.mgr.DeleteProject(ctx, a.ProjectID); err != nil {
			return nil, err
		}
		// Its MCP servers go with it. The project is gone either way, so a
		// failure here is logged rather than reported.
		if c.srv.conns != nil {
			if err := c.srv.conns.RemoveProject(a.ProjectID); err != nil {
				c.srv.logf("mcp servers of deleted project %s: %v", a.ProjectID, err)
			}
		}
		return map[string]any{"status": "deleted"}, nil

	case "retry_provision":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return map[string]any{"status": "provisioning"}, c.srv.mgr.RetryProvision(ctx, a.ThreadID)

	case "cleanup_thread":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return map[string]any{"status": "cleaning"}, c.srv.mgr.Cleanup(ctx, a.ThreadID)

	case "close_thread":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return map[string]any{"status": "cleaning"}, c.srv.mgr.Cleanup(ctx, a.ThreadID)

	case "delete_thread":
		var a deleteThreadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return map[string]any{"status": "deleting"}, c.srv.mgr.Delete(ctx, a.ThreadID, a.RemoveWorktree)

	case "force_delete_thread":
		var a threadArgs
		if err := json.Unmarshal(f.Args, &a); err != nil {
			return nil, err
		}
		return map[string]any{"status": "deleted"}, c.srv.mgr.ForceDelete(ctx, a.ThreadID)

	default:
		return nil, fmt.Errorf("unknown command %q", f.Command)
	}
}

// promptImages turns uploaded image ids into what the harness reads, in the
// order given. No ids is no images.
func (c *conn) promptImages(threadID string, ids []string) ([]proto.PromptImage, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if c.srv.attachments == nil {
		return nil, errors.New("this server does not store attachments")
	}
	if len(ids) > attachment.MaxPerPrompt {
		return nil, fmt.Errorf("a message may carry at most %d attachments", attachment.MaxPerPrompt)
	}
	metas, paths, err := c.srv.attachments.Resolve(threadID, ids)
	if err != nil {
		return nil, err
	}
	images := make([]proto.PromptImage, len(metas))
	for i, m := range metas {
		images[i] = proto.PromptImage{ID: m.ID, MediaType: m.MediaType, Path: paths[i]}
	}
	return images, nil
}

// promptResult is the ack for anything that sends a prompt: the queue entry
// it became, or the turn it started.
func promptResult(res thread.PromptResult) map[string]any {
	if res.Queued() {
		return map[string]any{"queueId": res.QueueID}
	}
	return map[string]any{"turnId": res.TurnID}
}

func normaliseOutcome(o string) string {
	switch o {
	case proto.OutcomeAllowOnce, proto.OutcomeAllowAlways,
		proto.OutcomeRejectOnce, proto.OutcomeRejectAlways, proto.OutcomeCancelled:
		return o
	case "allow":
		return proto.OutcomeAllowOnce
	case "always":
		return proto.OutcomeAllowAlways
	default:
		return proto.OutcomeRejectOnce
	}
}

func (c *conn) ack(commandID string, result any, err error) {
	f := serverFrame{Type: "ack", CommandID: commandID}
	if err != nil {
		f.Error = err.Error()
	} else if result != nil {
		raw, _ := json.Marshal(result)
		f.Result = raw
	}
	c.send(f)
}

func (c *conn) send(f serverFrame) int {
	b, err := json.Marshal(f)
	if err != nil {
		return 0
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	ctx, cancel := context.WithTimeout(c.ctx, 10*time.Second)
	defer cancel()
	_ = c.ws.Write(ctx, websocket.MessageText, b)
	return len(b)
}
