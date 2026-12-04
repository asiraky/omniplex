// Package proto defines the canonical event vocabulary that every harness
// adapter normalises into. It is the boundary of the system: adapters emit
// these, the log stores them, projections fold them, and UIs render them.
package proto

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Event types. Lifecycle, content, and human interaction.
const (
	PromptScheduled     = "prompt.scheduled"
	ThreadCreated       = "thread.created"
	ThreadConfigChanged = "thread.config_changed"
	ThreadClosed        = "thread.closed"
	// ThreadAccountChanged marks the point where a thread moved to another
	// account of the same harness. It changes who the next turn is billed to,
	// not the conversation, so it is a line in the timeline and nothing more.
	ThreadAccountChanged = "thread.account_changed"
	// ThreadRestartRequested is a restart asked for while the thread was busy:
	// it waits for the turn, and whatever else the process is in the middle
	// of, to end. ThreadRestartCancelled takes it back before it happens.
	ThreadRestartRequested = "thread.restart_requested"
	ThreadRestartCancelled = "thread.restart_cancelled"
	// ThreadRestarted marks the point where the harness process was replaced
	// by a new one on the same conversation, which picks up the thread's
	// current setup: system prompt, MCP servers, skills. Like an account
	// change it is a line in the timeline; it also ends a requested restart,
	// whether it worked or not.
	ThreadRestarted = "thread.restarted"
	// ThreadAgentStarted is the first line of an agent's thread: the prompt
	// and compaction instructions revisions it started on, its epoch 0. It
	// is written once, when the agent starts the thread; a resume or a
	// restart of the thread writes none.
	ThreadAgentStarted = "thread.agent_started"
	// ThreadRewound cuts the thread back to just before a turn: that turn and
	// everything after it leave the transcript, and the harness has already
	// forgotten them by the time this is written.
	ThreadRewound = "thread.rewound"

	TurnStarted  = "turn.started"
	TurnFinished = "turn.finished"
	// TurnLimitReset is the reset a turn that finished on a usage limit did
	// not know when it finished: the harness learned it afterwards. It
	// changes nothing in the transcript; the server arms the turn's
	// continuation from it.
	TurnLimitReset = "turn.limit_reset"
	// PromptQueued is a prompt sent while a turn was running. It waits in the
	// log, not in a connection. When the harness can take a message mid-turn
	// the prompt is handed over at once, and PromptSent follows once the
	// harness has taken it; the harness then reads it at its next step —
	// PromptInjected — or, if the turn ends first, starts a turn with it
	// (turn.started naming the queue id). A hand-over that fails leaves it
	// queued as if none had been tried, and it starts its own turn once the
	// thread is idle. PromptDequeued removes it: because a human took it
	// back, or because the running turn was interrupted.
	PromptQueued   = "prompt.queued"
	PromptDequeued = "prompt.dequeued"
	// PromptSent marks a queued prompt as one the harness now holds. The
	// hand-over is a round trip to the harness, so it is recorded when the
	// harness answers rather than with the prompt.queued it follows.
	PromptSent = "prompt.sent"
	// PromptInjected is a sent prompt the harness read inside the running
	// turn. From here on it is part of that turn's transcript.
	PromptInjected = "prompt.injected"
	// PromptEdited rewrites a queued prompt that is still waiting. It carries
	// the whole resulting text and attachment set, so folding it needs nothing
	// from the edit that asked for it.
	PromptEdited = "prompt.edited"
	// PromptHeld pauses queued prompts so they wait for a human rather than
	// the thread going idle. A restart holds whatever was queued: a prompt
	// written before the server went down may no longer be what anyone
	// wants sent. So does a queued prompt the harness refused to start: the
	// rest would be refused for the same reason. PromptReleased lets them
	// run again.
	PromptHeld     = "prompt.held"
	PromptReleased = "prompt.released"
	// TurnDiff reports what one turn changed on disk. It arrives after
	// turn.finished, because it is measured by snapshotting the checkout once
	// the harness has stopped writing to it.
	TurnDiff = "turn.diff"
	// TurnSuggested is the harness's guess at the human's next prompt, made
	// after a turn ended normally. It arrives after turn.finished, names the
	// turn it follows, and is offered only while that turn is still the
	// latest: the next turn.started clears it.
	TurnSuggested = "turn.suggested"

	MessageChunk    = "message.chunk"
	ToolCallStarted = "tool_call.started"
	ToolCallUpdated = "tool_call.updated"
	PlanUpdated     = "plan.updated"
	UsageUpdated    = "usage.updated"
	// ContextCompacted marks a point where the harness compressed the
	// conversation to reclaim context window. It carries the token counts
	// either side of the boundary so the transcript can show what happened.
	ContextCompacted = "context.compacted"
	// TurnStatus is the harness saying why a running turn has gone quiet: it
	// is retrying a failed model request, or compacting context. It is
	// transient: the actor keeps only the latest one in memory and pushes it
	// to attached clients, and it never reaches the log. A payload with no
	// State clears it, and so does the harness moving on (see
	// clearsTurnStatus in internal/thread).
	TurnStatus = "turn.status"
	// CompactionDetail is what a harness can say about a compaction after the
	// fact: the summary the next epoch starts from and what the harness
	// attached beside it. It is transient like TurnStatus and never reaches
	// the log: the actor files it on the thread's compaction record, when the
	// thread belongs to an agent, and drops it otherwise. Start marks the
	// detail of the conversation's first request (epoch 0) rather than of a
	// compaction. Either part may come alone, in more than one emission.
	CompactionDetail = "context.compaction_detail"

	// Jobs are work that runs beside the conversation rather than as part of
	// it: a subagent, a background shell, a monitor. One entity, several kinds
	// — see JobPayload. Every job event carries the whole linkage bundle, so a
	// consumer that missed the start can still reconstruct the job.
	JobStarted  = "job.started"
	JobUpdated  = "job.updated"
	JobFinished = "job.finished"

	PermissionRequested  = "permission.requested"
	PermissionResolved   = "permission.resolved"
	ElicitationRequested = "elicitation.requested"
	ElicitationResolved  = "elicitation.resolved"

	WorkspaceRequested       = "workspace.requested"
	WorkspaceHookStarted     = "workspace.hook_started"
	WorkspaceHookOutput      = "workspace.hook_output"
	WorkspaceHookFinished    = "workspace.hook_finished"
	WorkspaceReady           = "workspace.ready"
	WorkspaceFailed          = "workspace.failed"
	WorkspaceCleanupStarted  = "workspace.cleanup_started"
	WorkspaceCleanupFinished = "workspace.cleanup_finished"
	WorkspaceCleanupFailed   = "workspace.cleanup_failed"
	WorkspaceReleased        = "workspace.released"

	// ArtefactShown is a file or folder in the project put in front of the
	// user: the agent showing what it made, or a human uploading one. The
	// file stays where it is and is read live; showing the same path again
	// is the same artefact, revised.
	ArtefactShown = "artefact.shown"

	// ExtensionNotified is a harness extension telling the user something
	// (pi's ctx.ui.notify): a toast, and a transcript note when it is a
	// warning or an error.
	ExtensionNotified = "extension.notified"
	// ExtensionStatus sets or clears one status line an extension keeps in
	// the thread header (pi's ctx.ui.setStatus). It lives as long as the
	// process that set it, so the thread clears it once it sees that process
	// gone: on exit, on resume, on an account switch, on a Stop that kills
	// it, and on close.
	ExtensionStatus = "extension.status"

	// SignalRaised is a thread telling the person something worth their
	// attention: a request of theirs is done, the agent asked them something,
	// a turn failed, or there is a substantive update. The end of a turn alone
	// is not one. See SignalPayload.
	SignalRaised = "signal.raised"
)

// SignalKind is what a SignalRaised tells the person.
type SignalKind string

// Signal kinds for SignalRaised.
const (
	// SignalDone: a human request has settled. Nothing spawned for it is
	// still running and no delegated result is on its way.
	SignalDone SignalKind = "done"
	// SignalAsk: the thread wants the person. A turn's final message ended
	// with a question to them, or the agent called notify (Notify set).
	SignalAsk SignalKind = "ask"
	// SignalFailed: a turn ended in error and the thread was not already
	// failing. Once per failure episode, not once per turn.
	SignalFailed SignalKind = "failed"
	// SignalUpdate: a turn ended with a final message worth reading, but
	// nothing anyone is waiting on. Quieter than the other three.
	SignalUpdate SignalKind = "update"
	// SignalStopped: a human request settled with its last turn stopped by
	// the person. It owes nothing more and tells nobody: whoever stopped it
	// already knows.
	SignalStopped SignalKind = "stopped"
)

// SignalPayload is the body of SignalRaised. Text is the question paragraph
// or the notify body for an ask and the error for a failure; empty otherwise.
// Notify marks an ask the agent raised with notify: its text is a message
// written for the person, where a question paragraph is the tail of a reply.
type SignalPayload struct {
	Kind   SignalKind `json:"kind"`
	Text   string     `json:"text,omitempty"`
	Notify bool       `json:"notify,omitempty"`
}

// Origins say who started a turn or sent a prompt. Only a human-origin
// request makes a thread owe a done signal; everything else is the thread
// carrying on by itself, which may settle an owed done but never starts one.
type Origin string

const (
	OriginHuman Origin = "human"
	// OriginScheduled: a schedule a human made, firing.
	OriginScheduled Origin = "scheduled"
	// OriginWakeup: a turn the harness started itself, such as a loop or cron
	// wakeup or an auto-continuation, and anything else nobody classified.
	OriginWakeup Origin = "wakeup"
	// OriginTask: a turn the harness started for a background task or an
	// in-harness subagent's result.
	OriginTask Origin = "task"
	// OriginChildResult: Omniplex waking a parent with its delegated threads'
	// news.
	OriginChildResult Origin = "child_result"
	// OriginRecovery: a continuation after a restart or a usage limit.
	OriginRecovery Origin = "recovery"
	// OriginKickoff: a parent's message to a thread it delegated to, or an
	// agent's automatic first message.
	OriginKickoff Origin = "kickoff"
)

// Extension notification levels. Anything else a harness sends is info.
const (
	NotifyInfo    = "info"
	NotifyWarning = "warning"
	NotifyError   = "error"
)

// Stop reasons for turn.finished.
const (
	StopEndTurn   = "end_turn"
	StopMaxTokens = "max_tokens"
	StopRefusal   = "refusal"
	StopCancelled = "cancelled"
	StopError     = "error"
)

// Tool call kinds and statuses.
const (
	KindRead    = "read"
	KindEdit    = "edit"
	KindDelete  = "delete"
	KindMove    = "move"
	KindSearch  = "search"
	KindExecute = "execute"
	KindThink   = "think"
	// KindAgent is a call that spawns a subagent (Task, Agent). Its own kind
	// rather than a thought: the work it stands for is a job, not reasoning.
	KindAgent = "agent"
	KindFetch = "fetch"
	KindOther = "other"

	StatusPending    = "pending"
	StatusInProgress = "in_progress"
	StatusCompleted  = "completed"
	StatusFailed     = "failed"
	// StatusCancelled marks a call that was still in flight when its turn
	// ended — interrupted, not broken. It is deliberately not "failed": a
	// stopped agent did not fail, and painting it red was a lie the UI told.
	StatusCancelled = "cancelled"
	// StatusDeclined marks a call the user refused, so it never ran. Not
	// "failed" for the same reason as cancelled, and not "completed": a
	// declined command shown as done claims work that did not happen.
	StatusDeclined = "declined"
)

// ToolDone reports whether a tool call's status is terminal: the call has
// stopped running, one way or another.
func ToolDone(status string) bool {
	switch status {
	case StatusCompleted, StatusFailed, StatusCancelled:
		return true
	}
	return false
}

// Job kinds. Classified once, at ingestion, by ClassifyJob; every consumer
// reads the stamp rather than re-deriving it.
const (
	// JobAgent: a subagent — an LLM working on its own thread.
	JobAgent = "agent"
	// JobShell: a background shell command.
	JobShell = "shell"
	// JobMonitor: something watching for a condition (a Monitor tool, an MCP
	// subscription). Long-lived and calm: it is not "working".
	JobMonitor = "monitor"
	// JobInert: housekeeping the harness runs for itself (a plan, a dream).
	// Listed, never counted as live work.
	JobInert = "inert"
)

// Job statuses. Terminal ones are completed, failed, stopped, interrupted.
const (
	JobRunning   = "running"
	JobPaused    = "paused"
	JobCompleted = "completed"
	JobFailed    = "failed"
	// JobStopped: killed on purpose — a per-job stop, or the harness reaping
	// it when the turn ended.
	JobStopped = "stopped"
	// JobInterrupted: the process that ran it went away (a server restart, a
	// harness crash) before it finished. Nobody chose this.
	JobInterrupted = "interrupted"
)

// monitorTaskTypes and inertTaskTypes are the denylists ClassifyJob reads.
// Copied from t3code, which learned them the hard way: the SDK's names for
// agent-flavoured tasks drift (subagent, local_agent, local_workflow, …), and
// an allowlist silently dropped real subagents when local_agent appeared.
// Unknown or absent types are agents. Mirrored in web/src/lib/jobs.ts.
var (
	shellTaskTypes   = map[string]bool{"local_bash": true, "shell": true}
	monitorTaskTypes = map[string]bool{"monitor": true, "monitor_mcp": true}
	inertTaskTypes   = map[string]bool{"plan": true, "dream": true}
)

// ClassifyJob maps a harness's task type onto a job kind.
func ClassifyJob(taskType string) string {
	switch {
	case shellTaskTypes[taskType]:
		return JobShell
	case monitorTaskTypes[taskType]:
		return JobMonitor
	case inertTaskTypes[taskType]:
		return JobInert
	default:
		return JobAgent
	}
}

// ToolRunning reports whether a tool call's status is unsettled: still
// running, or yet to start.
func ToolRunning(status string) bool { return status == StatusInProgress || status == StatusPending }

// JobDone reports whether a job status is terminal.
func JobDone(status string) bool {
	switch status {
	case JobCompleted, JobFailed, JobStopped, JobInterrupted:
		return true
	}
	return false
}

// Permission outcomes.
const (
	OutcomeAllowOnce    = "allow_once"
	OutcomeAllowAlways  = "allow_always"
	OutcomeRejectOnce   = "reject_once"
	OutcomeRejectAlways = "reject_always"
	OutcomeCancelled    = "cancelled"
)

// Event is one durable fact about a thread. seq is a per-thread monotonic
// integer assigned at append time; there is no global sequence.
type Event struct {
	ThreadID  string          `json:"threadId"`
	Seq       int64           `json:"seq"`
	Timestamp int64           `json:"timestamp"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

// Emission is an event before it has been sequenced. Adapters emit these; the
// thread actor stamps seq and timestamp at append.
type Emission struct {
	Type    string
	Payload any
}

func Emit(typ string, payload any) Emission { return Emission{Type: typ, Payload: payload} }

// NowMillis is the timestamp unit used throughout.
func NowMillis() int64 { return time.Now().UnixMilli() }

// ---- Payloads ----

type ThreadCreatedPayload struct {
	Cwd         string `json:"cwd"`
	Harness     string `json:"harness"`
	Model       string `json:"model,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Effort      string `json:"effort,omitempty"`
	ServiceTier string `json:"serviceTier,omitempty"`
	Title       string `json:"title,omitempty"`
}

type WorkspaceRequestedPayload struct {
	ProjectID   string `json:"projectId,omitempty"`
	ProjectRoot string `json:"projectRoot"`
	Mode        string `json:"mode"`
	Branch      string `json:"branch,omitempty"`
	BaseRef     string `json:"baseRef,omitempty"`
}

type WorkspaceHookStartedPayload struct {
	RunID   string `json:"runId"`
	Hook    string `json:"hook"`
	Command string `json:"command"`
}

type WorkspaceHookOutputPayload struct {
	RunID  string `json:"runId"`
	Hook   string `json:"hook"`
	Stream string `json:"stream"`
	Chunk  string `json:"chunk"`
}

type WorkspaceHookFinishedPayload struct {
	RunID      string `json:"runId"`
	Hook       string `json:"hook"`
	ExitCode   int    `json:"exitCode"`
	DurationMs int64  `json:"durationMs"`
}

type WorkspaceReadyPayload struct {
	Cwd       string         `json:"cwd"`
	Branch    string         `json:"branch,omitempty"`
	Resources map[string]any `json:"resources,omitempty"`
}

type WorkspaceFailedPayload struct {
	Hook     string `json:"hook"`
	Error    string `json:"error"`
	ExitCode int    `json:"exitCode,omitempty"`
}

type ThreadConfigChangedPayload struct {
	ReplaceSettings bool   `json:"replaceSettings,omitempty"`
	Model           string `json:"model,omitempty"`
	Mode            string `json:"mode,omitempty"`
	// Effort is a pointer because "" is a value it can be set to, not just
	// the absence of one: an empty effort hands the choice back to the
	// harness, and a plain string with omitempty cannot say that — the field
	// vanishes and a projection reads it as "this event did not touch
	// effort", leaving the old level in place forever.
	Effort *string `json:"effort,omitempty"`
	// ServiceTier is a pointer for the same reason as Effort: "" turns Fast
	// off, which is a change and not the absence of one.
	ServiceTier *string `json:"serviceTier,omitempty"`
	Title       string  `json:"title,omitempty"`
	// HarnessSessionID is the harness's own identifier for this conversation,
	// which is what a restart needs in order to resume with context intact.
	HarnessSessionID string `json:"harnessSessionId,omitempty"`
}

// ThreadAccountChangedPayload names both accounts by id and by the name the
// human knew them by at the time, so the timeline still reads right after an
// account is renamed or removed.
type ThreadAccountChangedPayload struct {
	From     string `json:"from"`
	To       string `json:"to"`
	FromName string `json:"fromName,omitempty"`
	ToName   string `json:"toName,omitempty"`
}

// ThreadRestartRequestedPayload carries nothing: the request is the event.
type ThreadRestartRequestedPayload struct{}

// ThreadRestartCancelledPayload carries nothing: the cancel is the event.
type ThreadRestartCancelledPayload struct{}

// ThreadRestartedPayload is empty for a restart that worked. Error is why one
// failed: the old process is gone either way, and the next command that needs
// a harness resumes the conversation the ordinary way.
type ThreadRestartedPayload struct {
	Error string `json:"error,omitempty"`
	// PromptRev is, on an agent's thread, the prompt revision the restart
	// moved it onto; 0 when it kept the same prompt, on any other thread, or
	// on a failed restart.
	PromptRev int `json:"promptRev,omitempty"`
}

// ThreadAgentStartedPayload is the revisions an agent's thread started on.
// CompactRev is 0 for a harness that never reads compaction instructions.
type ThreadAgentStartedPayload struct {
	PromptRev  int `json:"promptRev"`
	CompactRev int `json:"compactRev,omitempty"`
}

type ThreadClosedPayload struct {
	Reason string `json:"reason"`
}

// ArtefactShownPayload describes an artefact as it was when shown. Path is
// absolute on the server; one path is always one artefact id.
type ArtefactShownPayload struct {
	ArtefactID string `json:"artefactId"`
	Path       string `json:"path"`
	Name       string `json:"name"`
	Dir        bool   `json:"dir,omitempty"`
	MediaType  string `json:"mediaType"`
	Size       int64  `json:"size"`
	Entry      string `json:"entry"`
	Files      int    `json:"files"`
	ModifiedAt int64  `json:"modifiedAt"`
	// Source is who showed it: the agent, or a human uploading.
	Source string `json:"source"`
	Note   string `json:"note,omitempty"`
	// TurnID is the turn it was shown in, when there was one.
	TurnID string `json:"turnId,omitempty"`
	// Inline is set when the agent asked for an HTML page to render in the
	// conversation rather than as a card. It is never set on anything but
	// HTML.
	Inline bool `json:"inline,omitempty"`
}

const (
	ArtefactFromAgent  = "agent"
	ArtefactFromUpload = "upload"
)

// PromptImage is one image or PDF a human attached to a prompt. The name and
// the wire field ("images") predate PDFs; MediaType says which it is.
//
// The bytes stay in the attachment store: this is the reference a presenter
// resolves back to a picture through the attachment endpoint, so replaying a
// long transcript on a phone costs the same as it did before images existed.
type PromptImage struct {
	ID        string `json:"id"`
	MediaType string `json:"mediaType"`
	// Path is where the bytes are on the host running the harness. It is
	// deliberately not serialised: it is how the adapter reaches the file, and
	// nothing a client is told.
	Path string `json:"-"`
}

// AttachmentTitle names a prompt that was nothing but attachments, so a
// thread sent from a phone with one screenshot and no words still reads as
// something in the sidebar.
func AttachmentTitle(attachments []PromptImage) string {
	pdfs := 0
	for _, a := range attachments {
		if a.MediaType == "application/pdf" {
			pdfs++
		}
	}
	n := len(attachments)
	noun := "attachment"
	switch pdfs {
	case 0:
		noun = "image"
	case n:
		noun = "PDF"
	}
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

type PromptQueuedPayload struct {
	QueueID string        `json:"queueId"`
	Prompt  string        `json:"prompt"`
	Images  []PromptImage `json:"images,omitempty"`
	// Held means it waits for a human to resume the queue, because it was
	// queued behind a prompt that is held.
	Held bool `json:"held,omitempty"`
	// CommandID is the client command frame that sent the prompt; absent on
	// prompts the server or harness originates.
	CommandID string `json:"commandId,omitempty"`
	// Origin is who sent it (one of the Origin values). The turn it starts,
	// or the injection that reads it, takes it from here.
	Origin Origin `json:"origin,omitempty"`
	// Threads lists the delegated threads a child_result prompt reports on,
	// so the transcript can name each one without parsing the prompt.
	Threads []PromptThread `json:"threads,omitempty"`
}

// PromptThread is one delegated thread a child_result prompt reports on.
type PromptThread struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"` // the wake's status words: completed, failed, stopped, needs approval, needs answer, working
}

type PromptSentPayload struct {
	QueueID string `json:"queueId"`
}

type PromptEditedPayload struct {
	QueueID string        `json:"queueId"`
	Prompt  string        `json:"prompt"`
	Images  []PromptImage `json:"images,omitempty"`
	// Threads replaces the queue entry's when set: a wake that grew while it
	// waited. A human's edit sends none and the entry keeps its own.
	Threads []PromptThread `json:"threads,omitempty"`
}

type PromptHeldPayload struct {
	QueueIDs []string `json:"queueIds"`
}

type PromptReleasedPayload struct {
	QueueIDs []string `json:"queueIds"`
}

// Deliveries a prompt sent mid-turn may ask for. The default steers when the
// harness can take a message mid-turn and queues when it cannot; queue waits
// for the turn to end even on a harness that could steer.
const (
	DeliveryDefault = ""
	DeliverySteer   = "steer"
	DeliveryQueue   = "queue"
)

type PromptInjectedPayload struct {
	QueueID string `json:"queueId"`
	TurnID  string `json:"turnId"`
	// Origin is who sent the prompt. Empty means the queue entry's.
	Origin Origin `json:"origin,omitempty"`
}

type PromptDequeuedPayload struct {
	QueueID string `json:"queueId"`
	// Reason is removed (a human took it back) or cancelled (the turn it
	// waited on was interrupted). A prompt that started is not dequeued by
	// this event but by the turn.started that names it.
	Reason string `json:"reason"`
}

// Reasons for PromptDequeued.
const (
	DequeueRemoved   = "removed"
	DequeueCancelled = "cancelled"
)

type TurnStartedPayload struct {
	TurnID string `json:"turnId"`
	Prompt string `json:"prompt"`
	// Images the prompt carried, in the order they were attached.
	Images []PromptImage `json:"images,omitempty"`
	// Recovery is set only on a turn that continues work an earlier turn left
	// unfinished — after a restart, or because a human asked. It is absent on
	// every ordinary prompt.
	Recovery *TurnRecovery `json:"recovery,omitempty"`
	// QueueID names the queued prompt this turn started from. Starting is
	// what takes a prompt out of the queue: one event, so a crash cannot
	// leave the log with neither the queued prompt nor its turn.
	QueueID string `json:"queueId,omitempty"`
	// CommandID is the client command frame that sent the prompt; absent on
	// prompts the server or harness originates.
	CommandID string `json:"commandId,omitempty"`
	// Origin is who started the turn (one of the Origin values). Empty on a
	// turn from a queued prompt means the queue entry's, and on a log written
	// before origins existed means nobody knows.
	Origin Origin `json:"origin,omitempty"`
	// Threads is the delegated threads a child_result turn reports on. Empty
	// on a turn from a queued prompt means the queue entry's.
	Threads []PromptThread `json:"threads,omitempty"`
}

// TurnRecovery describes a turn started to continue work an earlier turn did
// not finish. Attempt counts consecutive recoveries so a thread that dies on
// every resume stops rather than restarting itself forever.
type TurnRecovery struct {
	ResumeOf string `json:"resumeOf"`
	Attempt  int    `json:"attempt"`
	// Cause says what left the earlier turn unfinished. A restart is the
	// server's own doing and worth announcing; a turn that failed on its own
	// is not, and saying "the server restarted" about one is simply untrue.
	Cause string `json:"cause,omitempty"`
}

// Causes for TurnRecovery.
const (
	// RecoveryRestart: the server died mid-turn, or while background work the
	// agent was waiting on was running, and picked the work back up.
	RecoveryRestart = "restart"
	// RecoveryContinue: a human asked to continue a turn that ended in error.
	RecoveryContinue = "continue"
	// RecoveryThreadRestart: the thread's harness process was replaced — a
	// saved prompt, the thread menu's Restart — and background work the agent
	// was waiting on died with the old one. The server did not restart.
	RecoveryThreadRestart = "thread_restart"
)

// ChangedFile is one path a change set touched, aggregated over the whole set:
// a file edited five times appears once.
type ChangedFile struct {
	Path string `json:"path"`
	// OldPath is set for a rename, and is the name the file had before it.
	OldPath string `json:"oldPath,omitempty"`
	// Status is one of added, modified, deleted, renamed, copied.
	Status    string `json:"status"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	// Binary files have no line counts, so the UI must not print +0 / -0.
	Binary bool `json:"binary,omitempty"`
	// Untracked marks a file Git has never seen, which needs --no-index to diff.
	Untracked bool `json:"untracked,omitempty"`
}

// SkippedFile is an untracked file a snapshot left out for its size.
type SkippedFile struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// TurnDiffPayload is what one turn changed, measured between the snapshots
// bracketing it rather than read out of the tool calls: a formatter or a codemod
// changes files without ever going through a tool we parse.
type TurnDiffPayload struct {
	TurnID    string        `json:"turnId"`
	Files     []ChangedFile `json:"files"`
	Additions int           `json:"additions"`
	Deletions int           `json:"deletions"`
	Truncated bool          `json:"truncated,omitempty"`
	// Skipped are untracked files over the snapshot size cap that the turn
	// created or changed. Snapshots leave them out, so they have no diff, and
	// without this a turn that only wrote one would look like it did nothing.
	Skipped []SkippedFile `json:"skipped,omitempty"`
	// Error explains a turn whose changes could not be measured. An empty list
	// and a failed snapshot are otherwise indistinguishable.
	Error string `json:"error,omitempty"`
}

type TurnFinishedPayload struct {
	TurnID     string `json:"turnId"`
	StopReason string `json:"stopReason"`
	Error      string `json:"error,omitempty"`
	// Failure classifies the error for anyone who has to decide what to offer
	// the human. A presenter that reads the message instead ends up matching
	// on English, which is how a login failure came to be reported as a server
	// restart. Empty means unclassified: show the message and nothing more.
	Failure string `json:"failure,omitempty"`
	// ResetAt is when a FailureLimit's window reopens, in epoch ms. Zero means
	// the harness did not say, or the failure is not a limit.
	ResetAt int64 `json:"resetAt,omitempty"`
	// HarnessRef is the adapter's own anchor for this turn in the harness's
	// history, opaque to everything but that adapter: what it needs to rewind
	// the conversation to this turn. It stays in the log and never goes over
	// the wire; clients see only Rewindable.
	HarnessRef string `json:"harnessRef,omitempty"`
	// Rewindable is set on wire copies only, in place of HarnessRef: the turn
	// carries an anchor, so the thread can be rewound to before it.
	Rewindable bool `json:"rewindable,omitempty"`
}

// ThreadRewoundPayload is a rewind that has happened. At is the index in the
// thread's full item list of the first item removed; TurnID is the turn the
// thread was cut back to before, which is removed with everything after it.
type ThreadRewoundPayload struct {
	TurnID        string `json:"turnId"`
	At            int    `json:"at"`
	RestoredFiles bool   `json:"restoredFiles,omitempty"`
}

// TurnSuggestedPayload is a suggested next prompt; see TurnSuggested.
type TurnSuggestedPayload struct {
	TurnID string `json:"turnId"`
	Text   string `json:"text"`
}

// MaxSuggestion caps a suggested prompt, in runes. It is one line above the
// composer, and a long one is the harness ignoring its brief.
const MaxSuggestion = 200

// Suggested builds the payload for a suggestion the harness produced: the
// text folded onto one line and cut to at most MaxSuggestion runes. ok is false
// when nothing is left, and then there is nothing to emit.
func Suggested(turnID, text string) (p TurnSuggestedPayload, ok bool) {
	text = strings.Join(strings.Fields(text), " ")
	if r := []rune(text); len(r) > MaxSuggestion {
		text = strings.TrimSpace(string(r[:MaxSuggestion]))
	}
	if turnID == "" || text == "" {
		return TurnSuggestedPayload{}, false
	}
	return TurnSuggestedPayload{TurnID: turnID, Text: text}, true
}

// TurnLimitResetPayload back-fills TurnFinishedPayload.ResetAt for a limit
// turn that finished with it zero.
type TurnLimitResetPayload struct {
	TurnID  string `json:"turnId"`
	ResetAt int64  `json:"resetAt"`
}

// Failure kinds for turn.finished.
const (
	// FailureAuth: the harness has no usable credentials. Retrying is
	// pointless until someone logs in.
	FailureAuth = "auth"
	// FailureRestart: the server died while the turn was running.
	FailureRestart = "restart"
	// FailureLimit: the account hit a plan usage limit. Retrying on the same
	// account fails until the window resets; another account can take over.
	FailureLimit = "limit"
)

// MessageChunkPayload carries a delta of assistant (or replayed user) content.
// BlockID groups deltas belonging to one content block so a projection can
// append without needing an index space shared across harnesses.
type MessageChunkPayload struct {
	TurnID  string `json:"turnId"`
	Role    string `json:"role"` // user | agent
	Kind    string `json:"kind"` // text | thought
	BlockID string `json:"blockId"`
	Delta   string `json:"delta"`
	// ParentToolCallID names the tool call (a Task/Agent spawn) this chunk was
	// produced inside, when the harness reports one. Empty means the top-level
	// conversation.
	ParentToolCallID string `json:"parentToolCallId,omitempty"`
}

// ToolContent is one piece of what a tool call produced. A diff carries a
// unified patch in Text. An image never carries its bytes: the adapter stores
// them and the content names the URL a presenter loads them from, with the
// pixel size so a thumbnail can hold its place before it arrives. ThumbURL,
// when set, names a small JPEG of the same picture: what a presenter draws a
// thumbnail from, so a strip of screenshots does not cost their full size.
type ToolContent struct {
	Type string `json:"type"` // text | diff | image
	Text string `json:"text,omitempty"`
	Path string `json:"path,omitempty"`
	Old  string `json:"oldText,omitempty"`
	New  string `json:"newText,omitempty"`

	URL       string `json:"url,omitempty"`
	ThumbURL  string `json:"thumbUrl,omitempty"`
	MediaType string `json:"mediaType,omitempty"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
}

type ToolCallStartedPayload struct {
	TurnID     string          `json:"turnId"`
	ToolCallID string          `json:"toolCallId"`
	Kind       string          `json:"kind"`
	Title      string          `json:"title"`
	Status     string          `json:"status"`
	RawInput   json.RawMessage `json:"rawInput,omitempty"`
	// ParentToolCallID links a call made by a subagent to the Task/Agent call
	// that spawned it. Empty means the top-level conversation.
	ParentToolCallID string `json:"parentToolCallId,omitempty"`
	// Truncated is set only on the copy sent to a client, when RawInput was
	// capped for the wire. The log never holds it.
	Truncated bool `json:"truncated,omitempty"`
}

type ToolCallUpdatedPayload struct {
	ToolCallID       string          `json:"toolCallId"`
	Status           string          `json:"status,omitempty"`
	Title            string          `json:"title,omitempty"`
	Content          []ToolContent   `json:"content,omitempty"`
	RawInput         json.RawMessage `json:"rawInput,omitempty"`
	ParentToolCallID string          `json:"parentToolCallId,omitempty"`
	// OutputDelta is output a running call has printed since its last update
	// — a command's stdout and stderr as they arrive. Only the new text, never
	// the output so far: the projection keeps a short tail of it for the
	// running row and drops that tail when the call finishes, because the
	// final output arrives as Content.
	OutputDelta string `json:"outputDelta,omitempty"`
	// Truncated is set only on the copy sent to a client, when Content or
	// RawInput was capped for the wire. The log never holds it.
	Truncated bool `json:"truncated,omitempty"`
}

// Plan step statuses. One vocabulary for every harness: each adapter maps its
// own (codex's inProgress, Claude's in_progress) onto running.
const (
	PlanPending   = "pending"
	PlanRunning   = "running"
	PlanCompleted = "completed"
)

type PlanStep struct {
	Text   string `json:"text"`
	Status string `json:"status"`
}

// PlanUpdatedPayload is the agent's task list as it stands now — the whole
// list, never a delta.
type PlanUpdatedPayload struct {
	TurnID string `json:"turnId"`
	// ToolCallID is set when the list came from a tool call (Claude's
	// TodoWrite): every call is a list of its own, and the newest supersedes
	// the ones before it. Empty means the harness's plan for the turn
	// (codex), revised in place as the turn goes.
	ToolCallID string `json:"toolCallId,omitempty"`
	// Explanation is why the plan changed, when the harness says (codex).
	Explanation string     `json:"explanation,omitempty"`
	Steps       []PlanStep `json:"steps"`
}

type UsageUpdatedPayload struct {
	Input      int64   `json:"input"`
	Output     int64   `json:"output"`
	CacheRead  int64   `json:"cacheRead"`
	CacheWrite int64   `json:"cacheWrite"`
	Cost       float64 `json:"cost"`
	// ContextPct is how full the context window is, and is deliberately NOT
	// clamped to 100: an over-limit reading is a real signal (compaction is
	// imminent or overdue), and clamping it in the adapter is what let a
	// broken occupancy calculation masquerade as a full window.
	ContextPct float64 `json:"contextPct,omitempty"`
	// Raw context readings behind ContextPct, so the UI can say
	// "12k / 200k tokens" and scale with the model's window. ContextWindow is
	// the window occupancy is measured against — the resolved auto-compaction
	// window, which on a 1M model may be the 200k compaction boundary.
	ContextUsed   int64 `json:"contextUsed,omitempty"`
	ContextWindow int64 `json:"contextWindow,omitempty"`
	// ContextLimit is the model's full context window, which ContextWindow may
	// be smaller than when auto-compaction runs against a tighter boundary.
	// When it exceeds ContextWindow, the difference is the room past the
	// compaction threshold, and the UI draws that threshold as a marker.
	ContextLimit int64 `json:"contextLimit,omitempty"`
	// AutoCompact reports whether the harness will compact automatically as the
	// window fills. When false the window is a hard limit rather than a
	// compaction boundary, and the UI must not promise a compaction.
	AutoCompact bool `json:"autoCompact,omitempty"`
	// AutoCompactThreshold is the token count at which auto-compaction triggers,
	// when the harness reports it — the marker the UI draws on the bar.
	AutoCompactThreshold int64 `json:"autoCompactThreshold,omitempty"`
	// ContextCategories is the per-category breakdown of what occupies the
	// window (system prompt, tools, messages, …), for a segmented bar. It is
	// present only when the harness reports it.
	ContextCategories []ContextCategory `json:"contextCategories,omitempty"`
}

// ContextCategory is one row of the context-window occupancy breakdown.
type ContextCategory struct {
	Name   string `json:"name"`
	Tokens int64  `json:"tokens"`
}

// ContextCompactedPayload reports one compaction boundary. Trigger is "auto"
// when the harness compacted on its own to stay under the window, or "manual"
// when a human asked for it.
type ContextCompactedPayload struct {
	Trigger    string `json:"trigger,omitempty"`
	PreTokens  int64  `json:"preTokens,omitempty"`
	PostTokens int64  `json:"postTokens,omitempty"`
	// DurationMs is how long the compaction took, when the harness says.
	DurationMs int64 `json:"durationMs,omitempty"`
	// Epoch and CompactionID are filled by the host, never an adapter, on a
	// thread that belongs to an agent: the compaction's number in the
	// thread's log (1 for the first) and the id of its record there.
	Epoch        int   `json:"epoch,omitempty"`
	CompactionID int64 `json:"compactionId,omitempty"`
}

// CompactionDetailPayload is the CompactionDetail event. Summary is the text
// the harness carried across the boundary; Attachments are the other things
// it put in front of the model with it (re-read files, skills, CLAUDE.md).
// Start says this is the conversation's first request rather than a
// compaction. Empty fields mean the harness did not say, not that there was
// nothing.
type CompactionDetailPayload struct {
	Start       bool                   `json:"start,omitempty"`
	Summary     string                 `json:"summary,omitempty"`
	Attachments []CompactionAttachment `json:"attachments,omitempty"`
}

// CompactionAttachment is one thing a harness attached at the start of an
// epoch. Kind is a short harness-neutral label: "file" (a re-read file),
// "skill", "instructions" (CLAUDE.md and the like), "skills" (the skill
// listing), "task", or the harness's own name for anything else. Name says
// which one; Chars is the size of Body, the text as the harness attached it.
type CompactionAttachment struct {
	Kind  string `json:"kind"`
	Name  string `json:"name"`
	Chars int    `json:"chars"`
	Body  string `json:"body,omitempty"`
}

// Turn status states. The empty state clears the status.
const (
	TurnRetrying   = "retrying"
	TurnCompacting = "compacting"
)

// TurnStatusPayload is the latest transient status of a running turn.
// Attempt and Max are 1-based and zero when the harness does not say; Reason
// is the harness's short cause ("overloaded", "rate limit"); RetryAt is when
// the next attempt is due, in Unix milliseconds, zero when unknown.
type TurnStatusPayload struct {
	State   string `json:"state,omitempty"`
	Attempt int    `json:"attempt,omitempty"`
	Max     int    `json:"max,omitempty"`
	Reason  string `json:"reason,omitempty"`
	RetryAt int64  `json:"retryAt,omitempty"`
}

// ExtensionNotifiedPayload is one extension notification. Level is NotifyInfo,
// NotifyWarning or NotifyError; the adapter normalises anything else to info.
type ExtensionNotifiedPayload struct {
	Level   string `json:"level"`
	Message string `json:"message"`
}

// ExtensionStatusPayload sets the status line under Key, the extension's own
// name for it. An empty Text clears the key.
type ExtensionStatusPayload struct {
	Key  string `json:"key"`
	Text string `json:"text,omitempty"`
}

// JobUsage is what a job has cost so far.
type JobUsage struct {
	TotalTokens int64   `json:"totalTokens,omitempty"`
	ToolUses    int64   `json:"toolUses,omitempty"`
	DurationMs  int64   `json:"durationMs,omitempty"`
	Cost        float64 `json:"cost,omitempty"`
}

// JobPayload is the body of every job event. The identity fields are repeated
// on every row — started, updated, finished — on purpose: a client that folds
// events can reconstruct the job even when the start row is out of reach, and
// a late-arriving update never has to be paired with anything.
//
// Fields an update did not touch are left empty; the projection merges rather
// than replaces, so a usage tick cannot blank the description.
type JobPayload struct {
	JobID string `json:"jobId"`
	// ToolCallID is the tool call (Task, Bash) that spawned this job, when the
	// harness says so. It is what links the job to its transcript item, and
	// what a subagent's inner items point at through ParentToolCallID.
	ToolCallID string `json:"toolCallId,omitempty"`
	// ParentJobID is the job this one runs inside — a shell a subagent
	// started, an agent an agent spawned. Empty at the top level.
	ParentJobID string `json:"parentJobId,omitempty"`
	// Kind is one of JobAgent, JobShell, JobMonitor, JobInert. Stamped once by
	// the adapter (ClassifyJob); only set on the start row.
	Kind string `json:"kind,omitempty"`
	// TaskType is the harness's own type name, kept for the record.
	TaskType string `json:"taskType,omitempty"`
	// Name is what the job is doing, in the harness's words.
	Name string `json:"name,omitempty"`
	// Role is the agent flavour (general-purpose, Explore, …) for an agent.
	Role string `json:"role,omitempty"`
	// WorkflowName names the workflow script for a workflow run.
	WorkflowName string `json:"workflowName,omitempty"`
	Status       string `json:"status,omitempty"`
	// Activity is the latest thing the job was seen doing: the last tool
	// name, or the harness's own one-line summary.
	Activity string    `json:"activity,omitempty"`
	Usage    *JobUsage `json:"usage,omitempty"`
	// Error explains a failed job, when the harness said why.
	Error string `json:"error,omitempty"`
	// OutputFile is where a shell's output is written on the host, verbatim
	// from the harness. Reachable through the server, never a client path.
	OutputFile string `json:"outputFile,omitempty"`
	// Backgrounded is true once the harness reports this job as running in
	// the background — that is, the turn no longer blocks on it.
	Backgrounded *bool `json:"backgrounded,omitempty"`
	// Hidden marks a job the harness says to keep out of the transcript; it
	// still appears in the jobs surface.
	Hidden bool `json:"hidden,omitempty"`
	// ExitCode is a finished shell's or monitor's exit status, when the
	// harness reports one.
	ExitCode *int `json:"exitCode,omitempty"`
}

// summaryExitCode reads the exit status off the end of a harness's one-line
// summary of a finished command. Claude says it three ways:
//
//	Background command "…" completed (exit code 0)
//	Background command "…" failed with exit code 144
//	Monitor "…" script failed (exit 144)
//
// Anchored at the end, so a quoted command that itself says "exit 1" is not
// read as the status.
var summaryExitCode = regexp.MustCompile(`\bexit(?: code)? (-?\d+)\)?\.?\s*$`)

// ExitCodeFromSummary is the exit status a summary ends by stating, or nil.
// Mirrored in web/src/lib/jobDerive.ts.
func ExitCodeFromSummary(summary string) *int {
	m := summaryExitCode.FindStringSubmatch(summary)
	if m == nil {
		return nil
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return nil
	}
	return &n
}

type PermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"` // allow_once | allow_always | reject_once | reject_always
}

type PermissionRequestedPayload struct {
	RequestID  string             `json:"requestId"`
	TurnID     string             `json:"turnId"`
	ToolCallID string             `json:"toolCallId"`
	ToolName   string             `json:"toolName"`
	Title      string             `json:"title"`
	RawInput   json.RawMessage    `json:"rawInput,omitempty"`
	Options    []PermissionOption `json:"options"`
}

type PermissionResolvedPayload struct {
	RequestID string `json:"requestId"`
	Outcome   string `json:"outcome"`
	OptionID  string `json:"optionId,omitempty"`
}

type ElicitationRequestedPayload struct {
	RequestID string          `json:"requestId"`
	TurnID    string          `json:"turnId,omitempty"`
	Prompt    string          `json:"prompt"`
	Schema    json.RawMessage `json:"schema"`
	// Card is set when the agent raised this through omniplex's own tools: a
	// proposal (an MCP server, a skill, a sign-in) the user saves, edits or
	// declines. It is not tied to the turn and never holds a secret value.
	Card json.RawMessage `json:"card,omitempty"`
}

type ElicitationResolvedPayload struct {
	RequestID string `json:"requestId"`
	Action    string `json:"action"` // accept | decline | cancel
	// Value is the answer; for a card, its outcome. Never a secret value.
	Value json.RawMessage `json:"value,omitempty"`
}

// DefaultPermissionOptions is the option set offered when a harness does not
// supply its own.
func DefaultPermissionOptions() []PermissionOption {
	return []PermissionOption{
		{OptionID: "allow_once", Name: "Allow once", Kind: OutcomeAllowOnce},
		{OptionID: "allow_always", Name: "Always allow this tool", Kind: OutcomeAllowAlways},
		{OptionID: "reject_once", Name: "Reject", Kind: OutcomeRejectOnce},
	}
}

// ScheduledPrompt is a durable one-shot instruction. Revision guards edits from
// stale devices. The provider account remains the thread's account.
type ScheduledPrompt struct {
	ID          string        `json:"id"`
	Revision    int           `json:"revision"`
	Prompt      string        `json:"prompt"`
	Images      []PromptImage `json:"images,omitempty"`
	DueAt       int64         `json:"dueAt"`
	TimeZone    string        `json:"timeZone"`
	Model       string        `json:"model"`
	Mode        string        `json:"mode"`
	Effort      string        `json:"effort"`
	ServiceTier string        `json:"serviceTier"`
	Status      string        `json:"status"`
	Error       string        `json:"error,omitempty"`
	TurnID      string        `json:"turnId,omitempty"`
	// Kind is empty for a prompt a human scheduled. ScheduleLimit marks the
	// continuation the server arms when a turn stops at a usage limit.
	Kind string `json:"kind,omitempty"`
	// Title is shown in lists; a target-new run is titled "<title> · <date>".
	Title string `json:"title,omitempty"`
	// Cron is a 5-field expression read in TimeZone; "" is a one-off. A
	// repeating schedule is pending (DueAt is its next firing), ready or
	// cancelled, never sent or missed: Last* say how its firings went.
	Cron string `json:"cron,omitempty"`
	// Target is where a firing goes: "" or ScheduleTargetThis sends the
	// prompt into this thread, ScheduleTargetNew starts a delegated thread.
	Target string `json:"target,omitempty"`
	// Run is what each target-new run starts with.
	Run *ScheduleRun `json:"run,omitempty"`
	// By is ScheduleByAgent when an agent made it with the tool; "" a human.
	By string `json:"by,omitempty"`
	// LastFiredAt is the due time of the last firing, whatever came of it.
	LastFiredAt int64 `json:"lastFiredAt,omitempty"`
	// LastOutcome: sent | started | skipped | missed | failed. Error has the
	// reason for missed and failed.
	LastOutcome string `json:"lastOutcome,omitempty"`
	// LastThreadID is the last target-new run's thread.
	LastThreadID string `json:"lastThreadId,omitempty"`
	// Runs are target-new run threads not yet closed, oldest first.
	Runs []string `json:"runs,omitempty"`
}

// ScheduleRun is how a target-new firing's run starts, as delegate_task
// takes it.
type ScheduleRun struct {
	Harness   string `json:"harness,omitempty"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	Mode      string `json:"mode,omitempty"`
	Workspace string `json:"workspace,omitempty"` // worktree | shared | "" as delegate_task
	Branch    string `json:"branch,omitempty"`
	Base      string `json:"base,omitempty"`
}

// ScheduleLimit is the ScheduledPrompt.Kind of a usage-limit continuation.
const ScheduleLimit = "limit"

const (
	ScheduleTargetThis = "this"
	ScheduleTargetNew  = "new"
	ScheduleByAgent    = "agent"
)
