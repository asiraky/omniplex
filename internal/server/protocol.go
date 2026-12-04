// Package server exposes the sync protocol over WebSocket plus a small HTTP
// API. Presenters never see JSON-RPC or a harness; they see this.
package server

import (
	"encoding/json"

	"github.com/asiraky/omniplex/internal/endpoints"
	"github.com/asiraky/omniplex/internal/mcp"
	"github.com/asiraky/omniplex/internal/project"
	"github.com/asiraky/omniplex/internal/projection"
	"github.com/asiraky/omniplex/internal/proto"
	"github.com/asiraky/omniplex/internal/provider"
	"github.com/asiraky/omniplex/internal/store"
	"github.com/asiraky/omniplex/internal/thread"
	"github.com/asiraky/omniplex/internal/userconfig"
)

// ProtocolVersion is bumped when the wire format changes incompatibly.
const ProtocolVersion = 1

// How much of the timeline travels at once. A snapshot carries the newest
// SnapshotItems top-level items — a few screenfuls past the fold — and each
// scroll-up fetch adds PageItems more. Sized for a phone on flaky 4G: big
// enough that paging is rare, small enough that opening a monster thread is
// not a multi-second download.
const (
	SnapshotItems = 100
	PageItems     = 100
)

// Client → server frames.
type clientFrame struct {
	Type string `json:"type"`

	// hello
	ProtocolVersion int    `json:"protocolVersion,omitempty"`
	ClientID        string `json:"clientId,omitempty"`

	// attach / detach / presence
	ThreadID string `json:"threadId,omitempty"`
	AfterSeq *int64 `json:"afterSeq,omitempty"`

	// presence: whether the page is visible. With ThreadID, the thread it
	// shows ("" for none).
	Visible bool `json:"visible,omitempty"`

	// command
	CommandID string          `json:"commandId,omitempty"`
	Command   string          `json:"command,omitempty"`
	Args      json.RawMessage `json:"args,omitempty"`
}

// Server → client frames.
type serverFrame struct {
	Type string `json:"type"`

	ServerID string `json:"serverId,omitempty"`
	// Build identifies the UI bundle this server holds. A client running a
	// different one is stale and reloads itself.
	Build   string             `json:"build,omitempty"`
	Threads []store.ThreadMeta `json:"threads,omitempty"`
	// Ops ride "threads_delta" frames: the rows that changed since the last
	// list frame, after the welcome carried the whole list.
	Ops       []listOp          `json:"ops,omitempty"`
	Harnesses []thread.Harness  `json:"harnesses,omitempty"`
	Projects  []project.Project `json:"projects,omitempty"`
	// Agents is every agent not archived, whole, on welcome and in an
	// "agents" frame on any change. No bodies: prompts are fetched on demand.
	Agents []store.Agent `json:"agents,omitempty"`
	// Quotas is every provider instance's cached usage limits, sent on
	// welcome and re-sent whole whenever a live push or a refresh changes one
	// — the whole list, because one provider moving must never blank another.
	Quotas []thread.QuotaStatus `json:"quotas,omitempty"`
	// Access travels on welcome, after the gate, so an unpaired caller
	// learns nothing about how else this machine can be reached.
	Access *endpoints.Set `json:"access,omitempty"`

	ThreadID string            `json:"threadId,omitempty"`
	Seq      int64             `json:"seq,omitempty"`
	State    *projection.State `json:"state,omitempty"`
	Event    *proto.Event      `json:"event,omitempty"`
	// Events is a whole catch-up ("replay" frames), already capped for the
	// wire like a live event.
	Events []proto.Event `json:"events,omitempty"`
	// TurnStatus rides "turn_status" frames: why the running turn has gone
	// quiet. Never in the log; nil clears it.
	TurnStatus *proto.TurnStatusPayload `json:"turnStatus,omitempty"`

	CommandID string          `json:"commandId,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     string          `json:"error,omitempty"`

	// AuthFlow narrates a running authentication flow ("auth_event" frames).
	// These travel only to the connection that began the flow and are never
	// persisted: their traffic sits next to secrets.
	AuthFlow *thread.AuthFlowEvent `json:"authFlow,omitempty"`
}

// listOp is one row of a "threads_delta" frame: an upsert carries the row
// whole, a remove only its id.
type listOp struct {
	Op     string            `json:"op"`
	Thread *store.ThreadMeta `json:"thread,omitempty"`
	ID     string            `json:"id,omitempty"`
}

// Command argument shapes.
type createArgs struct {
	// Title names the thread up front; empty leaves it to the first prompt.
	Title   string `json:"title"`
	Harness string `json:"harness"`
	// Instance names the provider instance to run under; empty means the
	// harness's primary account.
	Instance  string `json:"instance"`
	ProjectID string `json:"projectId"`
	Branch    string `json:"branch"`
	Workspace string `json:"workspace"`
	// WorkspacePath attaches to a checkout that already exists rather than
	// provisioning one; empty means the usual create-a-worktree path.
	WorkspacePath string `json:"workspacePath"`
	// FolderID scopes the thread to one folder; empty is the project's only
	// folder, or the whole project when it has several.
	FolderID string `json:"folderId"`
	// BaseRef is the ref a new worktree branches from; empty defers to the
	// folder's base branch.
	BaseRef string `json:"baseRef"`
	Model   string `json:"model"`
	Mode    string `json:"mode"`
	Effort  string `json:"effort"`
	// ServiceTier is a harness service-tier id, such as a model's fastTier;
	// empty is standard speed.
	ServiceTier string `json:"serviceTier"`
	// AgentSettingsExplicit distinguishes a current UI sending "use the
	// harness default" as an empty value from an older client omitting agent
	// fields and asking the server to inherit the project profile.
	AgentSettingsExplicit bool `json:"agentSettingsExplicit"`
	// Text is the first message. It waits in the new thread's queue while the
	// workspace is prepared, so starting a thread is one round trip.
	Text string `json:"text"`
	// Pinned starts the thread in the sidebar's Pinned section. The draft
	// decides, from the user's default and the toggle beside the composer.
	Pinned bool `json:"pinned"`
	// Assistant starts an assistant chat: no project, the user's assistant
	// prompt in place of Omniplex's. ProjectID and the workspace fields are
	// ignored.
	Assistant bool `json:"assistant"`
	// Private makes an assistant chat one that is never written to disk.
	Private bool `json:"private"`
}

// deleteThreadArgs carries the user's answer to the confirmation dialog's
// checkbox. Absent — an older client — means false, which is the safe reading:
// nothing on disk is removed unless somebody asked for it.
type deleteThreadArgs struct {
	ThreadID       string `json:"threadId"`
	RemoveWorktree bool   `json:"removeWorktree"`
}

type listWorkspacesArgs struct {
	ProjectID string `json:"projectId"`
	FolderID  string `json:"folderId"`
}

// draftComposerItemsArgs names what a thread would be created with, for the
// catalogue its composer shows before it exists.
type draftComposerItemsArgs struct {
	Harness   string `json:"harness"`
	Instance  string `json:"instance"`
	ProjectID string `json:"projectId"`
	FolderID  string `json:"folderId"`
	// WorkspacePath is the existing copy the thread would attach to, if any.
	WorkspacePath string `json:"workspacePath"`
}

type saveUserConfigArgs struct {
	Config userconfig.Config `json:"config"`
}

// setElevenLabsKeyArgs carries the key in; it never comes back out. Empty
// deletes the stored key.
type setElevenLabsKeyArgs struct {
	Key string `json:"key"`
}

type addFolderArgs struct {
	ProjectID string `json:"projectId"`
	thread.AddFolderOptions
}
type removeFolderArgs struct {
	ProjectID string `json:"projectId"`
	FolderID  string `json:"folderId"`
}
type saveProjectArgs struct {
	ProjectID string           `json:"projectId"`
	Name      string           `json:"name"`
	Defaults  project.Defaults `json:"defaults"`
}
type saveFolderArgs struct {
	ProjectID string         `json:"projectId"`
	Folder    project.Folder `json:"folder"`
}

// deleteProjectArgs carries only the id: deleting a project removes the
// registry entry and nothing else, so there is no "and also remove…" to ask
// about the way a thread delete has one.
type deleteProjectArgs struct {
	ProjectID string `json:"projectId"`
}

type promptArgs struct {
	ID       string `json:"id"`
	Revision int    `json:"revision"`
	DueAt    int64  `json:"dueAt"`
	TimeZone string `json:"timeZone"`
	// Cron and Title are a schedule's: a repeating one's 5-field expression,
	// read in TimeZone, and its name.
	Cron     string `json:"cron,omitempty"`
	Title    string `json:"title,omitempty"`
	ThreadID string `json:"threadId"`
	Text     string `json:"text"`
	// ImageIDs names images already uploaded to this thread, in the order
	// they were attached. The bytes are not on this path: a prompt frame is
	// stored for idempotent retry, and inlining a screenshot would put a
	// megabyte in the command log and on every reconnect that replays it.
	ImageIDs []string `json:"imageIds,omitempty"`
	// Files names artefacts uploaded to this thread that the message
	// carries. The agent is told where each one is on disk.
	Files []promptFile `json:"files,omitempty"`
	// Delivery is what a message sent mid-turn should do: "steer" hands it
	// to the running turn, "queue" waits for the turn to end, and absent
	// lets the server steer whenever the harness can.
	Delivery string `json:"delivery,omitempty"`
}

// editQueuedArgs rewrites a queued prompt. ImageIDs absent keeps the
// attachments it has; present, even empty, is the whole new set.
type editQueuedArgs struct {
	ThreadID string    `json:"threadId"`
	QueueID  string    `json:"queueId"`
	Text     string    `json:"text"`
	ImageIDs *[]string `json:"imageIds,omitempty"`
}

type promptFile struct {
	ArtefactID string `json:"artefactId"`
}

type skillArgs struct {
	ThreadID    string `json:"threadId"`
	ProjectID   string `json:"projectId"`
	Dir         string `json:"dir"`
	Path        string `json:"path"`
	Content     string `json:"content"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Mode        string `json:"mode"` // set_skill_mode
	On          bool   `json:"on"`   // set_claude_sync, set_claude_bundled, set_claude_builtin, set_codex_bundled
	// Installing: what was pasted, the staging dir a fetch made, and what to
	// take out of it.
	Source string   `json:"source"`
	ID     string   `json:"id"`
	Skill  string   `json:"skill"`
	Skills []string `json:"skills"`
	// Destination is the folder create_skill and install_staged write
	// into, one of list_skills' destinations; "" is the personal library.
	Destination string `json:"destination"`
	// Committing the library, and applying an update.
	Names   []string `json:"names"`
	Message string   `json:"message"`
	Dirs    []string `json:"dirs"`
}

type threadArgs struct {
	ThreadID   string `json:"threadId"`
	Comparison string `json:"comparison,omitempty"`
	// TurnID picks the turn a "turn" comparison is taken over.
	TurnID string `json:"turnId,omitempty"`
	// From and To are the oldest and newest commits a "commit" comparison
	// covers, as full object ids.
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
}

func (a threadArgs) request() thread.DiffRequest {
	return thread.DiffRequest{Mode: a.Comparison, TurnID: a.TurnID, From: a.From, To: a.To}
}

// diffReadArgs names a comparison plus the range the client's list resolved
// it to, which every read against that list carries.
type diffReadArgs struct {
	ThreadID   string `json:"threadId"`
	Comparison string `json:"comparison,omitempty"`
	TurnID     string `json:"turnId,omitempty"`
	From       string `json:"from,omitempty"`
	To         string `json:"to,omitempty"`
	Base       string `json:"base,omitempty"`
	Head       string `json:"head,omitempty"`
}

func (a diffReadArgs) request() thread.DiffRequest {
	return thread.DiffRequest{Mode: a.Comparison, TurnID: a.TurnID, From: a.From, To: a.To, Base: a.Base, Head: a.Head}
}

type fileDiffArgs struct {
	diffReadArgs
	Path             string `json:"path"`
	IgnoreWhitespace bool   `json:"ignoreWhitespace,omitempty"`
	FullContext      bool   `json:"fullContext,omitempty"`
}

type diffFindArgs struct {
	diffReadArgs
	Query string `json:"query"`
}

type fileTreeArgs struct {
	ThreadID string `json:"threadId"`
	// IncludeIgnored turns the .gitignore filter off for the listing.
	IncludeIgnored bool `json:"includeIgnored"`
}

type readFileArgs struct {
	ThreadID string `json:"threadId"`
	Path     string `json:"path"`
}

type jobArgs struct {
	ThreadID string `json:"threadId"`
	JobID    string `json:"jobId"`
}

// jobOutputArgs reads a job's output file from Offset; the reply's offset is
// where to read from next, so a client polls a growing file in small chunks.
type jobOutputArgs struct {
	ThreadID string `json:"threadId"`
	JobID    string `json:"jobId"`
	Offset   int64  `json:"offset"`
}

type setModeArgs struct {
	ThreadID string `json:"threadId"`
	Mode     string `json:"mode"`
}

// rewindArgs cuts a thread back to just before TurnID ("Edit from here"),
// putting the checkout back to that turn's start too when RestoreFiles.
type rewindArgs struct {
	ThreadID     string `json:"threadId"`
	TurnID       string `json:"turnId"`
	RestoreFiles bool   `json:"restoreFiles"`
}

// restartArgs names the thread restart_thread and cancel_restart are about.
type restartArgs struct {
	ThreadID string `json:"threadId"`
}

type switchAccountArgs struct {
	ThreadID string `json:"threadId"`
	Instance string `json:"instance"`
}

type setModelArgs struct {
	ThreadID string `json:"threadId"`
	Model    string `json:"model"`
}

type setEffortArgs struct {
	ThreadID string `json:"threadId"`
	Effort   string `json:"effort"`
}

// setServiceTierArgs switches a thread's service tier; "" turns it off.
type setServiceTierArgs struct {
	ThreadID    string `json:"threadId"`
	ServiceTier string `json:"serviceTier"`
}

// setThreadPinnedArgs pins a thread to the top of the sidebar, or unpins it.
type setThreadPinnedArgs struct {
	ThreadID string `json:"threadId"`
	Pinned   bool   `json:"pinned"`
}

// renameThreadArgs names a thread. The server normalises the title to one
// line; a title that is empty once normalised is refused.
type renameThreadArgs struct {
	ThreadID string `json:"threadId"`
	Title    string `json:"title"`
}

// setThreadPositionArgs moves a thread in the sidebar order. The client
// works out the midpoint of its new neighbours, so the frame is one id and
// one number whatever the list's length.
type setThreadPositionArgs struct {
	ThreadID string  `json:"threadId"`
	Position float64 `json:"position"`
}

// markViewedArgs records how far the user has actually read: seq is the head
// the client had rendered when it reported, not the server's — events landing
// mid-report stay unread.
type markViewedArgs struct {
	ThreadID string `json:"threadId"`
	Seq      int64  `json:"seq"`
}

type runComposerActionArgs struct {
	ThreadID   string `json:"threadId"`
	Action     string `json:"action"`
	Args       string `json:"args"`
	Invocation string `json:"invocation"`
}

type resolveArgs struct {
	ThreadID  string `json:"threadId"`
	RequestID string `json:"requestId"`
	Outcome   string `json:"outcome"`
	OptionID  string `json:"optionId"`
}

type resolveElicitationArgs struct {
	ThreadID  string          `json:"threadId"`
	RequestID string          `json:"requestId"`
	Action    string          `json:"action"`
	Value     json.RawMessage `json:"value"`
}

// usageReportArgs asks for the historical usage aggregate over one range.
// The range ids are the usage package's: 24h | 7d | 30d | 90d.
type usageReportArgs struct {
	Range string `json:"range"`
}

// quotaRefreshArgs re-reads one provider instance's usage limits. An empty
// instance refreshes every instance; each one's outcome — snapshot or error —
// travels in its own status, so one provider failing never blanks another.
type quotaRefreshArgs struct {
	Instance string `json:"instance"`
}

// saveProviderInstanceArgs carries a full instance spec. A sensitive env value
// travels here exactly once, on its way to the secret store; it is never
// echoed back, and the command's args are not persisted anywhere.
type saveProviderInstanceArgs struct {
	Spec provider.Spec `json:"spec"`
}

type instanceArgs struct {
	InstanceID string `json:"instanceId"`
}

// useSharedConfigArgs names one shared configuration entry an account holds
// its own copy of, to give up for the user's.
type useSharedConfigArgs struct {
	InstanceID string `json:"instanceId"`
	Entry      string `json:"entry"`
}

// authBeginArgs starts one of three kinds of sign-in: a provider instance's
// method, an MCP server's OAuth (MCPServer, in project MCPProject or
// everywhere, with the browser's Origin, which decides where the
// authorization server sends it back), or a CLI account.
type authBeginArgs struct {
	InstanceID string `json:"instanceId"`
	MethodID   string `json:"methodId"`
	MCPServer  string `json:"mcpServer"`
	MCPProject string `json:"mcpProject"`
	Origin     string `json:"origin"`
	CLI        string `json:"cli"`
	Account    string `json:"account"`
}

// authRespondArgs answers one prompt of a running flow. Value may be a secret;
// this command bypasses the command ledger entirely so it is never written to
// disk, and its ack carries no payload.
type authRespondArgs struct {
	FlowID   string `json:"flowId"`
	PromptID string `json:"promptId"`
	Value    string `json:"value"`
}

type authCancelArgs struct {
	FlowID string `json:"flowId"`
}

// modelSettingArgs stores one model's harness-level setting for an instance.
// The value is the harness's own config JSON, not a credential — it is
// deliberately readable back, so the box a user pasted into shows what is
// actually in effect.
type modelSettingArgs struct {
	InstanceID string `json:"instanceId"`
	ModelID    string `json:"modelId"`
	Value      string `json:"value"`
}

type logoutArgs struct {
	InstanceID string `json:"instanceId"`
	MethodID   string `json:"methodId"`
}

// saveMCPServerArgs carries a server with its env and header values. They
// travel here on their way to the secret store and are never echoed back.
type saveMCPServerArgs struct {
	Server       mcp.Draft `json:"server"`
	PreviousName string    `json:"previousName"`
}

// listConnectionsArgs scopes the listing to one project; empty lists all.
type listConnectionsArgs struct {
	ProjectID string `json:"projectId"`
}

// mcpServerArgs names a server: Project is its project, or empty for one
// that goes everywhere.
type mcpServerArgs struct {
	Name    string `json:"name"`
	Project string `json:"project"`
}

type setMCPServerOffArgs struct {
	Name    string   `json:"name"`
	Project string   `json:"project"`
	Off     []string `json:"off"`
}

// setMCPServerProjectOffArgs keeps a server that goes everywhere out of one
// project, or lets it back in.
type setMCPServerProjectOffArgs struct {
	Name      string `json:"name"`
	ProjectID string `json:"projectId"`
	Off       bool   `json:"off"`
}

type parseMCPServerArgs struct {
	Text string `json:"text"`
}

type addFoundServerArgs struct {
	Harness string `json:"harness"`
	Name    string `json:"name"`
	// Where is the server's URL or command, which tells apart same-named
	// servers in two instances' configs.
	Where string `json:"where"`
	// Project is set for a server found in that project's folders, which
	// is added to the project.
	Project string `json:"project"`
}

type saveCLIArgs struct {
	CLI        mcp.CLI `json:"cli"`
	PreviousID string  `json:"previousId"`
}

type cliArgs struct {
	ID      string `json:"id"`
	Account string `json:"account"`
}

// threadMCPArgs names a thread and one of its servers. Project is what the
// client believes the server's project is; the thread's own project decides.
type threadMCPArgs struct {
	ThreadID string `json:"threadId"`
	Name     string `json:"name"`
	Project  string `json:"project"`
}
