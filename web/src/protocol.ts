// Wire types for the sync protocol. These mirror the Go definitions in
// internal/proto and internal/server; the protocol is the contract between
// them, and no language owns it.

import type { Artefact } from "./lib/artefacts";
export type { Artefact } from "./lib/artefacts";

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "refusal"
  | "cancelled"
  | "error";

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled" | "declined";

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "agent"
  | "fetch"
  | "other";

export type PermissionOutcome =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | "cancelled";

/** One piece of what a tool call produced. A diff carries a unified patch in
    `text` (possibly hunks only). An image never carries its bytes: `url` is a
    same-origin path to load them from, and `width`/`height` (0 or absent when
    unknown) let a thumbnail hold its place before they arrive. */
export interface ToolContent {
  type: "text" | "diff" | "image";
  text?: string;
  path?: string;
  oldText?: string;
  newText?: string;
  url?: string;
  /** A small JPEG of the same image, for a thumbnail; absent when the image is
      already thumbnail-sized. */
  thumbUrl?: string;
  mediaType?: string;
  width?: number;
  height?: number;
}

/** One image a human attached to a prompt. The bytes are read back from the
    attachment endpoint, so a transcript replayed on another device shows the
    picture without it ever having been in the event log. */
export interface PromptImage {
  id: string;
  mediaType: string;
}

/** Who sent a prompt. Mirrors proto.Origin. */
export type Origin = "human" | "scheduled" | "wakeup" | "task" | "child_result" | "recovery" | "kickoff";

/** One delegated thread a child_result prompt reports on. `status` is the
    server's word for it: completed, failed, stopped, needs approval, needs
    answer, working. */
export interface PromptThread {
  id: string;
  title: string;
  status: string;
}

export interface Item {
  id: string;
  kind: "message" | "tool" | "notice" | "artefact" | "card" | "plan" | "approval" | "question";
  turnId?: string;
  /** The Task/Agent tool call this item's work happened inside, for subagents. */
  parentId?: string;
  /** On a parent (Task/Agent) tool call: how many of its child items the
      snapshot left out. A settled parent's narration is not sent at all and a
      running one's only its tail; all of it is at
      /api/threads/{id}/items/{itemId}/children. */
  childrenBefore?: number;
  /** When the item's first event landed, in millis. Display metadata only. */
  receivedAt?: number;
  role?: "user" | "agent";
  contentKind?: "text" | "thought";
  text?: string;
  /** Images on a user message. */
  images?: PromptImage[];
  /** On a user message: the client command that sent it, which is what the
      sender's own drawing of it (the outbox) is matched against. */
  commandId?: string;
  /** On a user message Omniplex sent rather than a human: who did. Absent
      means a human typed it, or the log is older than origins. */
  origin?: Origin;
  /** On a child_result message: the delegated threads it reports on. */
  threads?: PromptThread[];
  toolKind?: ToolKind;
  title?: string;
  /** A tool's status; for a card "pending" until answered, then its result;
      for a question "pending" until answered, then how it ended. */
  status?: ToolStatus | CardResult | QuestionStatus;
  /** On a tool call, or a standalone "approval" item: the permission it was
      asked to clear and how that went. A standalone item stands in for a
      request whose tool call this projection does not hold; its `title` is
      the request's. */
  approval?: Approval;
  input?: unknown;
  content?: ToolContent[];
  /** The last lines a running tool has printed, until it finishes and
      `content` carries the output (a preview when `truncated`). */
  tail?: string;
  /** A tool's content or input is a head/tail preview: some text, or whole
      entries, were cut. The full content and input are at
      /api/threads/{id}/items/{itemId}/content. */
  truncated?: boolean;
  // notice
  noticeKind?: "compaction" | "account" | "model" | "notify" | "restart" | "schedule" | "started";
  /** For a model notice: the model and effort the thread switched to. */
  model?: string;
  effort?: string;
  /** For a model notice: what the turn before ran on. An alias and the id
      it resolves to can differ here and still be one model. */
  from?: TurnSettings;
  /** For a notify or schedule notice: how bad it is. An extension's info never
      lands as an item, only as a toast; `text` carries the message. */
  level?: "warning" | "error";
  /** For a compaction notice: whether the harness ("auto") or a human triggered it. */
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  /** For a compaction notice on an agent's thread: the compaction's number
      in the agent's log (1 for the first), for the Inspect link. */
  epoch?: number;
  /** For a restart notice on an agent's thread: the prompt revision the
      restart moved it onto, for the View change link. Absent when the
      restart kept the same prompt. For a started notice: the revision the
      agent's thread started on. */
  promptRev?: number;
  /** For a started notice: the compaction instructions revision the thread
      started on; absent for a harness that never reads them. */
  compactRev?: number;
  // artefact: title is its name
  artefactId?: string;
  mediaType?: string;
  size?: number;
  /** This showing asked for the page to be drawn in the transcript rather
      than as a card. Only ever set on HTML; the server drops it otherwise. */
  inline?: boolean;
  // card: what the agent proposed, and once answered, what happened
  card?: Card;
  outcome?: CardOutcome;
  // plan: the whole task list as it stands, never a delta
  steps?: PlanStep[];
  explanation?: string;
  /** A TodoWrite list a later one replaced. Codex turn plans never are. */
  superseded?: boolean;
  // question: what the harness asked, and once answered, what was said
  questions?: QuestionAnswer[];
}

/** How a permission request went, recorded on the item it was raised for. */
export type Approval = "pending" | "allowed" | "allowed_always" | "denied" | "cancelled";

/** A question item's status: pending until answered, then how it ended. A
    question its turn finished on, or withdrawn, is cancelled. */
export type QuestionStatus = "pending" | "answered" | "declined" | "cancelled";

/** One question of a question item, and its answer once given. */
export interface QuestionAnswer {
  /** The schema field it is; "" for a prompt with no fields. */
  key: string;
  /** The field's title, else its description, else the request's prompt. */
  question: string;
  /** The answer as text, capped at 280 characters. Absent until answered,
      and always on a secret field. */
  answer?: string;
  /** A masked field (format "password", or writeOnly): the record says only
      that something was provided, never what. */
  secret?: boolean;
}

/** One task in an agent's plan. */
export interface PlanStep {
  text: string;
  status: "pending" | "running" | "completed";
}

/** One file the thread changed, aggregated across the whole thread. */
export interface ChangedFile {
  path: string;
  /** The name the file had at the base, for a rename. */
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  additions: number;
  deletions: number;
  binary?: boolean;
  untracked?: boolean;
}

/** The PR-style file list for a thread's checkout, measured by Git itself. */
export interface ThreadChanges {
  root: string;
  branch?: string;
  mode: DiffComparison;
  baseRef?: string;
  base?: string;
  head?: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  truncated?: boolean;
  /** The turn a `turn` comparison measured, between its two snapshots. */
  turnId?: string;
  /** A `commit` comparison's oldest and newest included commits, echoed back. */
  from?: string;
  to?: string;
  /** Why the list is empty, when the reason is not "nothing changed". */
  warning?: string;
}

export type DiffComparison = "uncommitted" | "branch" | "pull_request" | "turn" | "commit";

/**
 * What a change list measures: `thread_changes`' arguments, less the thread.
 * `turnId` is set only for a `turn`; `from` and `to` only for a `commit`, as
 * the oldest and newest commit included (the same sha for one commit).
 */
export interface DiffScope {
  comparison: DiffComparison;
  turnId?: string;
  from?: string;
  to?: string;
}

/** One commit on a thread's branch, for the diff panel's commit scope. */
export interface BranchCommit {
  sha: string;
  subject: string;
}

/** The branch's own commits since its base, newest first, capped. */
export interface BranchCommits {
  commits: BranchCommit[];
  baseRef?: string;
  truncated?: boolean;
  /** Why the list is empty, when the reason is not "no commits yet". */
  warning?: string;
}

/** The turn a `turn` comparison is of: its id, and its 1-based place in the thread. */
export interface DiffTurn {
  id: string;
  number: number;
  /**
   * What the turn's card measured, from the same snapshots. The panel lists it
   * at once, so the files are on screen before the server's answer arrives.
   */
  diff?: TurnDiff;
}

/** Every path under a thread's checkout, relative to its root. */
export interface FileTree {
  root: string;
  files: string[];
  truncated?: boolean;
  /** Why the list is empty, when the reason is not "an empty checkout". */
  warning?: string;
}

/** One file's bytes, for the read-only viewer. */
export interface FileContent {
  path: string;
  content: string;
  size: number;
  binary?: boolean;
  truncated?: boolean;
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: string;
  patch: string;
  binary?: boolean;
  truncated?: boolean;
}

/** One provider-native composer completion, normalized by the live adapter. */
export interface ComposerItem {
  id: string;
  name: string;
  description?: string;
  kind: "command" | "skill";
  trigger: string;
  insertText: string;
  argsHint?: string;
  origin?: "personal" | "repo" | "project" | "plugin" | "system" | "built-in" | "other";
  behavior: "prompt" | "client-action" | "adapter-action";
  action?: string;
  aliases?: string[];
  /** The harness acts on the token wherever it sits in a prompt, not only as
      the first thing in it. */
  inline?: boolean;
}

/** A file left out of a turn's snapshots for its size. */
export interface SkippedFile {
  path: string;
  /** Bytes. */
  size: number;
}

/**
 * What one turn changed on disk, measured between the snapshots bracketing it.
 * A turn that changed nothing has none: the server does not report an empty
 * list, because "0 files changed" is noise on every turn that was a question.
 */
export interface TurnDiff {
  turnId: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  truncated?: boolean;
  /** Why the turn's changes could not be measured, when they could not be. */
  error?: string;
  /**
   * Untracked files over the size cap that this turn created or changed. They
   * are left out of the snapshots, so the card lists them without a diff.
   */
  skipped?: SkippedFile[];
}

export interface TurnRecovery {
  resumeOf: string;
  attempt: number;
  /**
   * What left the earlier turn unfinished: "restart" when the server died
   * under it, "continue" when a human asked to carry on from an error,
   * "thread_restart" when the thread's own process was replaced (a saved
   * prompt, the menu's Restart) and took work the agent was waiting on with
   * it. Only "restart" may be described as the server restarting.
   */
  cause?: "restart" | "continue" | "thread_restart";
}

export interface Turn {
  id: string;
  prompt: string;
  images?: PromptImage[];
  stopReason?: StopReason;
  error?: string;
  /**
   * What kind of failure `error` describes, when the server could say: "auth"
   * (no usable credentials — retrying is pointless until someone logs in) or
   * "restart" (the server died mid-turn), or "limit" (the account hit a plan
   * usage limit — another account of the same harness can take over). Absent
   * means unclassified; show the
   * message and nothing more. Branch on this rather than on the wording.
   */
  failure?: "auth" | "restart" | "limit";
  done: boolean;
  // Present only on a turn that continues work an earlier turn left
  // unfinished — after a restart, or because a human asked.
  recovery?: TurnRecovery;
  // What the turn changed on disk. Absent until the turn has finished and been
  // measured, and on any turn that changed nothing.
  diff?: TurnDiff;
  // When the turn started and finished, from the event log's own clock
  // (epoch milliseconds). The fold over a finished turn is labelled
  // "Worked for 34s" from these.
  startedAt?: number;
  finishedAt?: number;
  /**
   * The turn carries the harness's own anchor for it, so the thread can be cut
   * back to before it. Absent on turns from before anchors existed and on
   * turns the server closed itself.
   */
  rewindable?: boolean;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOutcome;
}

export interface PendingPermission {
  requestId: string;
  toolCallId: string;
  toolName: string;
  title: string;
  input?: unknown;
  options: PermissionOption[];
  /** The turn that asked, when the harness said; that turn's finish settles it. */
  turnId?: string;
  /** The subagent job whose tool call asked; absent when the thread's own
      turn did. Derived from the tool call's parent (see apply.ts). */
  jobId?: string;
}

export interface PendingElicitation {
  requestId: string;
  prompt: string;
  schema: {
    type?: string;
    properties?: Record<string, Record<string, any>>;
    required?: string[];
    "x-url"?: string;
  };
  /** The turn that asked, when the harness said; that turn's finish settles it
      unless this is a card. */
  turnId?: string;
  /** Set when the agent raised this through Omniplex's own tools: a change to
      Omniplex itself, answered with resolve_card rather than as a question. */
  card?: Card;
}

// ---- cards: changes an agent proposes through `omniplex mcp` ----
//
// A card is an elicitation with a `card`. It never carries a secret value: a
// value the agent passed is held in the server's memory with the pending card,
// and the card says only that one is held.

export type CardKind =
  | "add_mcp_server"
  | "remove_mcp_server"
  | "install_skill"
  | "create_skill"
  | "remove_skill"
  | "add_sign_in"
  | "add_account"
  | "prompt_edit"
  | "share_file";

export type CardScope = "project" | "everywhere";

/** An env var or header the server needs. Held: the agent passed a value. */
export interface CardSecret {
  name: string;
  held: boolean;
}

export interface CardServer {
  name: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: CardSecret[];
  headers?: CardSecret[];
}

export interface CardStagedSkill {
  name: string;
  description: string;
  files: { path: string; size: number }[];
  picked?: boolean;
  problem?: string;
}

/** Where a skill can go; the same shape as the Skills page's destinations. */
export interface CardDestination {
  kind: "project" | "repo" | "personal";
  /** "" for personal. */
  folder: string;
  label: string;
  main?: boolean;
}

/** A sign-in definition as the agent proposed it. */
export interface CardCli {
  id?: string;
  name: string;
  statusCommand: string;
  signedInPattern?: string;
  signInCommand: string;
  prepareCommand?: string;
  accountEnv?: Record<string, string>;
  accounts?: string[];
}

export interface Card {
  kind: CardKind;
  /** The thread's project; "" when it has none, and only everywhere is possible. */
  projectId?: string;
  projectName?: string;
  // add_mcp_server
  scope?: CardScope;
  server?: CardServer;
  /** A server of that name already exists in the proposed scope. */
  replaces?: boolean;
  /** Who gets it. */
  harnesses?: { id: string; name: string }[];
  // remove_mcp_server, remove_skill
  remove?: { name: string; detail?: string; scope?: string };
  // install_skill
  staged?: { id: string; source: string; skills: CardStagedSkill[] };
  // create_skill
  skill?: { name: string; description: string; content: string };
  // install_skill, create_skill: a destination's folder, "" for personal
  destination?: string;
  destinations?: CardDestination[];
  // add_sign_in
  cli?: CardCli;
  // add_account
  account?: { cli: string; cliName?: string; name: string };
  // prompt_edit: an agent's proposed change to its own prompt or compaction
  // instructions. before is the current revision's body, after the proposal;
  // fromRev is the revision number it changes (r<fromRev> or c<fromRev>).
  promptEdit?: {
    agentId: string;
    agentName: string;
    kind: AgentTextKind;
    fromRev: number;
    before: string;
    after: string;
    /** The user's words that asked for it, as the agent quoted them. */
    reason: string;
  };
  // share_file: an artefact the agent wants to publish on the public link
  // host. updates: it already has a public link, and that link starts
  // showing it as it is now.
  share?: {
    artefactId: string;
    name: string;
    path: string;
    dir?: boolean;
    entry: string;
    files: number;
    size: number;
    updates?: boolean;
  };
}

export type CardResult = "pending" | "saved" | "declined" | "cancelled";

/** What became of a card: resolve_card's reply, and the stored resolution. */
export interface CardOutcome {
  result: Exclude<CardResult, "pending">;
  edited?: boolean;
  summary?: string;
  server?: { name: string; project?: string };
  /** A remote server that signs in with OAuth: offer Sign in. */
  needsSignIn?: boolean;
  /** A sign-in or account was saved: offer Sign in on each account. */
  cli?: { id: string; name?: string; accounts: string[] };
  skills?: string[];
  destination?: string;
  live?: "now" | "next_turn" | "next_session" | "after_sign_in";
  /** A server saved everywhere that this project's own server of the same name stands in for here. */
  shadowed?: boolean;
  /** prompt_edit: the revision it saved (r<n> or c<n>). */
  revision?: number;
  /** share_file: the public link it published, and when it stops working (ms). */
  url?: string;
  expiresAt?: number;
}

/** resolve_card's edits: only what the user changed. Values are never echoed back. */
export interface CardEdits {
  scope?: CardScope;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  skills?: string[];
  destination?: string;
  cli?: Partial<CardCli>;
  name?: string;
  /** prompt_edit: the whole text to save instead of the agent's proposal. */
  body?: string;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** How full the context window is, 0–100+ (unclamped). Absent when the harness cannot say. */
  contextPct?: number;
  /** Tokens currently in the context window. */
  contextUsed?: number;
  /** The window occupancy is measured against — the auto-compaction window. */
  contextWindow?: number;
  /** The model's full context window, when it is larger than contextWindow
   *  (i.e. auto-compaction runs against a tighter boundary). */
  contextLimit?: number;
  /** Whether the harness compacts automatically as the window fills. When
   *  false, the window is a hard limit and no compaction will happen. */
  autoCompact?: boolean;
  /** The token count at which auto-compaction triggers, when reported. */
  autoCompactThreshold?: number;
  /** Per-category breakdown of what occupies the window, for a segmented bar. */
  contextCategories?: { name: string; tokens: number }[];
}

/** The model and effort a turn runs on. */
export interface TurnSettings {
  model: string;
  effort: string;
}

export interface ThreadState {
  threadId: string;
  seq: number;
  cwd: string;
  harness: string;
  model: string;
  mode: string;
  effort: string;
  /** The harness's service tier: "" is standard speed, otherwise a tier id such as Codex's "priority". */
  serviceTier: string;
  title: string;
  phase: "creating" | "provisioning" | "provision_failed" | "idle" | "turn" | "cleaning" | "cleanup_failed" | "closed";
  closed: boolean;
  workspace: WorkspaceState;
  items: Item[];
  /** How many items sit above `items` on the server: snapshots carry only the
      tail of a long timeline, and this doubles as the cursor for fetching the
      page above (GET /api/threads/{id}/items?before=N). Zero or absent means
      the timeline is complete. */
  itemsBefore?: number;
  turns: Turn[];
  /** The model and effort the latest turn started on, which the next turn
      is measured against to mark a switch. Absent until a turn has started. */
  ranWith?: TurnSettings;
  /** Snapshots carry live jobs, failures not yet dismissed (finishedSeq past
      the row's workAckSeq), jobs finished since the reader last looked (the
      newest 20) and those the window's items spawned, not the whole history. */
  jobs: Job[];
  /** How many finished jobs the snapshot left out of `jobs`; they are paged
      from GET /api/threads/{id}/work/history. Zero or absent means none. */
  historyCount?: number;
  usage: Usage;
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
  /** Prompts sent while a turn was running, oldest first. Each starts its own
      turn once the thread is idle; until then it can be taken back. */
  queuedPrompts: QueuedPrompt[];
  scheduledPrompts?: ScheduledPrompt[];
  /** Everything the thread produced or was given, never windowed. Absent
      on states from before artefacts existed. */
  artefacts?: Artefact[];
  /** Status lines harness extensions keep in the thread header, one per key,
      in the order the keys first appeared. Absent on states cached by an
      older page. */
  extensionStatuses?: ExtensionStatus[];
  /** The harness's guess at the human's next prompt, for the latest turn
      only. Cleared when the next turn starts. */
  suggestion?: TurnSuggested;
  /** A restart was asked for while a turn ran; the thread restarts its
      harness when the turn ends, unless cancelled. Absent means none. */
  restartPending?: boolean;
}

/** Wire payload of turn.suggested: the harness's guess at the next prompt
    after a turn ended. The text is trimmed, non-empty and at most 200
    characters. */
export interface TurnSuggested {
  turnId: string;
  text: string;
}

/** One extension status line, under the extension's own key. */
export interface ExtensionStatus {
  key: string;
  text: string;
}

export interface QueuedPrompt {
  queueId: string;
  prompt: string;
  images?: PromptImage[];
  queuedAt?: number;
  // The harness holds it and reads it at its next step; it cannot be taken
  // back.
  sent?: boolean;
  /** Waiting for the person to resume the queue, which the server stops
      after a restart or a start it refused, so a prompt they may have
      forgotten does not fire on its own. Never sent while held. */
  held?: boolean;
  /** The client command that sent it, if a client did. */
  commandId?: string;
  /** Who sent it; absent or "human" for a person. */
  origin?: Origin;
  /** On a child_result wake: the delegated threads it reports on. */
  threads?: PromptThread[];
}

/** How a prompt sent mid-turn reaches the harness: read into the running turn
    at its next step, or queued for a turn of its own. Absent on the command
    means the harness's default. */
export type Delivery = "steer" | "queue";

export type JobKind = "agent" | "shell" | "monitor" | "inert";
export type JobStatus = "running" | "paused" | "completed" | "failed" | "stopped" | "interrupted";

export interface JobUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  cost?: number;
}

/** Work running beside the conversation: a subagent, a background shell, a
    monitor. Mirrors projection.Job in Go. */
export interface Job {
  id: string;
  toolCallId?: string;
  parentJobId?: string;
  depth: number;
  kind: JobKind;
  taskType?: string;
  name?: string;
  role?: string;
  workflowName?: string;
  status: JobStatus;
  activity?: string;
  usage: JobUsage;
  error?: string;
  outputFile?: string;
  backgrounded?: boolean;
  hidden?: boolean;
  turnId?: string;
  startedAt?: number;
  finishedAt?: number;
  /** Seq of the event that finished it; cleared when it runs again. Compared
      with the thread's lastViewedSeq ("since you last looked") and
      workAckSeq (failures dismissed). */
  finishedSeq?: number;
  /** Unix ms of the job's latest event; the quiet state is measured from it. */
  lastActivityAt?: number;
  /** A finished shell's or monitor's exit status, when the harness says. */
  exitCode?: number;
}

/** Wire payload of job.started / job.updated / job.finished. Every field but
    jobId is optional and merged, never replaced. */
export interface JobPayload {
  jobId: string;
  toolCallId?: string;
  parentJobId?: string;
  kind?: JobKind;
  taskType?: string;
  name?: string;
  role?: string;
  workflowName?: string;
  status?: JobStatus;
  activity?: string;
  usage?: JobUsage;
  error?: string;
  outputFile?: string;
  backgrounded?: boolean;
  hidden?: boolean;
  exitCode?: number;
}

/** The ack of `thread_job_output {threadId, jobId, offset}`: the output past
    `offset`, and where the job stands now. */
export interface JobOutputResult {
  text: string;
  /** The offset to ask from next. */
  offset: number;
  /** The job has finished and every byte of its output has been read. */
  done: boolean;
  status?: JobStatus;
  exitCode?: number;
  finishedAt?: number;
  lastActivityAt?: number;
  /** The job has no output file: `text` is the whole of what its call shows,
      in place of what was read before. Offset is 0. */
  replace?: boolean;
}

/** GET /api/threads/{id}/work: what a thread's Work view shows without its
    history. Same window as the snapshot's jobs. */
export interface WorkPayload {
  /** Live, failed-and-not-dismissed, and finished since lastViewedSeq (newest 20). */
  jobs: Job[];
  /** The thread's pending permissions, each with the job that asked. */
  pending: PendingPermission[];
  /** Finished jobs not in `jobs`. */
  historyCount: number;
  lastViewedSeq: number;
  workAckSeq: number;
}

/** One turn's finished jobs in a history page. A turn can straddle a page
    boundary: the client merges by turnId. */
export interface WorkHistoryTurn {
  /** Empty for jobs started outside any turn. */
  turnId: string;
  turnSeq?: number;
  jobs: Job[];
}

/** GET /api/threads/{id}/work/history?before=&limit=: finished jobs, newest
    first, grouped by turn. */
export interface WorkHistoryPage {
  turns: WorkHistoryTurn[];
  /** The `before` for the next (older) page; absent on the last one. */
  nextBefore?: number;
}

/** A thread's own running work, never its children's: running agents,
    shells and monitors, requests waiting on the user, and failed jobs not
    yet dismissed. Each count is absent when zero, the whole thing when all are. */
export interface ThreadWork {
  a?: number;
  s?: number;
  m?: number;
  w?: number;
  f?: number;
}

/** One change to the thread list, in a `threads_delta` frame. */
export type ThreadDeltaOp = { op: "upsert"; thread: ThreadMeta } | { op: "remove"; id: string };

export interface WorkspaceState {
  phase: string;
  projectId?: string;
  projectRoot?: string;
  mode?: string;
  effort?: string;
  branch?: string;
  baseRef?: string;
  hook?: string;
  command?: string;
  output?: string;
  error?: string;
  exitCode?: number;
  startedAt?: number;
  durationMs?: number;
  resources?: Record<string, unknown>;
  deleteAfterCleanup?: boolean;
}

/** What a new thread in a project starts with. */
export interface ProjectDefaults {
  harness?: string;
  harnesses?: Record<string, { model?: string; effort?: string; mode?: string }>;
  workspace?: string;
  /** The ElevenLabs voice this project's messages are read in. Empty defers to the user's. */
  voice?: string;
}

/** One directory a project points at. `git` is worked out by the server, by looking. */
export interface Folder {
  id: string;
  path: string;
  git: boolean;
  baseBranch?: string;
  /** Where copies (worktrees) of this folder go, relative to it. */
  copiesDir: string;
  provision?: string;
  deprovision?: string;
  provisionTimeoutSeconds: number;
  deprovisionTimeoutSeconds: number;
}

export interface Project {
  id: string;
  name: string;
  /** Where Omniplex puts new things for the project; empty until first needed. */
  home?: string;
  defaults: ProjectDefaults;
  folders: Folder[];
  createdAt: number;
  updatedAt: number;
}

/** One checkout a thread could run in: the project root, or any worktree Git knows about. */
export interface Workspace {
  path: string;
  branch?: string;
  /** Short commit, for a detached worktree that has no branch. */
  head?: string;
  isRoot?: boolean;
  /** A live thread already holds this checkout. Selectable anyway; the picker warns. */
  busy?: boolean;
  busyThreadId?: string;
  busyTitle?: string;
  locked?: boolean;
}

/** A `gh issue list` row, passed through verbatim so the user's own format function decides what matters. */
export interface Issue {
  number: number;
  title: string;
  url?: string;
  labels?: { name: string }[];
  assignees?: unknown;
}

/**
 * The pull request for a thread's branch, as `gh pr view` reports it. Fetched
 * on demand and never stored: it stops being true the moment someone merges.
 */
export interface PullRequest {
  number: number;
  title?: string;
  url?: string;
  /** gh's own word: OPEN, MERGED or CLOSED. */
  state?: string;
  /** Both a merged state and a merge timestamp; neither alone is trusted. */
  merged?: boolean;
  mergedAt?: string;
  /** The commit the branch pointed at when it merged; a branch that has moved
   *  past it has unmerged work, and is not reported as merged. */
  headRefOid?: string;
  baseRefName?: string;
  baseRefOid?: string;
}

/**
 * Per-machine preferences, kept in ~/.omniplex/config.json rather than the repo:
 * branchFormat is the operator's own naming habit, not the project's.
 */
export interface UserConfig {
  version: number;
  /** A branch name template with {number} and {title} placeholders, filled in here. */
  branchFormat?: string;
  suggestIssues?: boolean;
  /** Where new projects' home folders go. Empty means ~/Omniplex. */
  projectsDir?: string;
  /** What a project's first thread runs on; empty defers to a ready account. */
  defaultInstance?: string;
  defaultModel?: string;
  /** The permission level a project's first thread starts on. */
  defaultLevel?: PermissionLevel | "";
  /** The ElevenLabs voice id messages are read aloud in, unless a project picks its own. */
  voice?: string;
  /** Whether the new-thread composer starts with its pin on. Absent means on. */
  pinNewThreads?: boolean;
  /** Whether the harness offers a suggested next prompt after a turn. Absent means on. */
  suggestPrompts?: boolean;
  /** Whether the server keeps harness CLIs up to date in the background. Absent means on. */
  autoUpdateHarnesses?: boolean;
  /** Whether the server tidies a dictated transcript (punctuation, filler
      words) with a model before it reaches the composer. Absent means off. */
  dictationCleanup?: boolean;
  /** The system prompt assistant chats run on. Empty means the built-in one. */
  assistantPrompt?: string;
}

/**
 * What `get_user_config` and `save_user_config` answer with. Whether an
 * ElevenLabs key is stored rides along; the key itself never leaves the server.
 */
export interface UserConfigReply {
  userConfig: UserConfig;
  hasElevenLabsKey: boolean;
  /** The built-in assistant prompt, what an empty `assistantPrompt` means. */
  defaultAssistantPrompt?: string;
}

/** One ElevenLabs voice, as `/api/tts/voices` lists it. */
export interface Voice {
  id: string;
  name: string;
  /** ElevenLabs' own kind: "premade", "cloned", "generated", "professional". */
  category: string;
  description?: string;
  /** Free-form tags such as accent, gender, age. */
  labels?: Record<string, string>;
  previewUrl?: string;
}

/** A GitHub repository the signed-in user owns, collaborates on, or sees through an organisation. */
export interface GitHubRepo {
  /** owner/repo */
  name: string;
  description?: string;
  private?: boolean;
}

export interface ThreadMeta {
  scheduledCount?: number;
  id: string;
  /**
   * A private assistant chat: held in the server's memory only, gone once
   * closed and on restart.
   */
  private?: boolean;
  cwd: string;
  harness: string;
  /**
   * The provider instance (account) the thread was created under. Absent on
   * threads from before instances existed; those resolve to the default
   * instance of their harness.
   */
  providerInstance?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  headSeq: number;
  phase: string;
  /**
   * The derived whose-turn-is-it signal, filled by the server from the live
   * projection: working | needs_permission | needs_answer | needs_prompt |
   * failed | background | closed. This — not phase — is what the sidebar
   * indicators and anything routing on thread state should read.
   * `background`: no turn open, but a subagent or monitor still runs. A live
   * shell alone does not count.
   */
  attention?:
    | "working"
    | "needs_permission"
    | "needs_answer"
    | "needs_prompt"
    | "failed"
    | "background"
    | "closed";
  /**
   * The thread's latest turn ended in an error. Absent when it did not, so a
   * `needs_prompt` thread can say whether it finished or failed.
   */
  turnFailed?: boolean;
  /**
   * How far the user has read, as a head seq, synced across paired devices.
   * headSeq beyond it means something happened that nobody has looked at —
   * the sidebar's unread signal. Absent (or 0) means never viewed.
   */
  lastViewedSeq?: number;
  /**
   * The log seq at which the thread last settled a request the person sent:
   * idle, with nothing spawned for it (delegated threads, subagents, a recent
   * background shell) still running. A turn nobody asked for never moves it on
   * its own. Absent until the first. Raises the "finished" toast and `new`.
   */
  doneSeq?: number;
  /**
   * The log seq at which the thread last asked for the person: a turn that
   * ended on a question in prose (each distinct question once, never on a
   * delegated thread), or the agent calling `notify`. Raises the "question"
   * toast and `new`.
   */
  askSeq?: number;
  /**
   * What the latest `notify` said: the message, clipped short by the server
   * since every thread list carries it. A prose question after it leaves it,
   * as what the thread still wants. Absent until a notify, and once the
   * person sends anything.
   */
  notifyText?: string;
  /**
   * The log seq at which the thread last started failing: once per episode,
   * which a successful turn ends. Raises the "failed" toast and `new`.
   */
  failSeq?: number;
  /**
   * The log seq of the latest turn that ended with something substantive to
   * say (not "No change", not a repeat of the last). Only a quiet `unread`:
   * no toast, no badge.
   */
  updateSeq?: number;
  /**
   * The user's own sidebar order, smallest first, synced across paired
   * devices. New threads land on top; after that only the user moves one —
   * activity never does. Fractional: a move takes the midpoint of its new
   * neighbours, so it rewrites one thread and nothing else.
   */
  position: number;
  projectId?: string;
  /** The folder the thread is scoped to; absent means the whole project. */
  folderId?: string;
  /** The thread that delegated this one; absent for a thread the user started. */
  parentId?: string;
  branch?: string;
  model?: string;
  mode?: string;
  workspaceMode?: string;
  /**
   * Pinned to the top of the sidebar, synced across paired devices. Absent
   * means not pinned.
   */
  pinned?: boolean;
  /** The agent this thread runs for. Agent threads are listed under their
      agent, never in the sidebar's thread list. */
  agentId?: string;
  /** The thread's own running work (see ThreadWork); absent when there is none.
      Its children's is summed on the client (lib/work.ts). */
  work?: ThreadWork;
  /** Delegated children that still owe this thread a result. */
  awaiting?: number;
  /** Failures with finishedSeq at or below this are dismissed, on every device. */
  workAckSeq?: number;
}

/** Which of an agent's two versioned texts: its system prompt, or the
    instructions its harness gives the compactor. */
export type AgentTextKind = "prompt" | "compact";

/**
 * A long-running thread with a saved brief, as the sidebar and the agent page
 * see it: pushed whole in `agents` frames, archived agents left out.
 */
export interface Agent {
  id: string;
  projectId: string;
  name: string;
  harness: string;
  /** The provider instance (account) its threads run on; "" for the harness's default. */
  instance?: string;
  model?: string;
  effort?: string;
  mode?: string;
  /** The folder its threads are scoped to; absent means the whole project. */
  folderId?: string;
  /** "local" (the main checkout) or "managed" (a new worktree per thread). */
  workspace: string;
  /** Compact at this many context tokens; 0 or absent is the harness default. */
  compactAt?: number;
  /** The first message, offered again on every new thread. */
  kickoff?: string;
  /** The live thread; absent when the agent has none. */
  threadId?: string;
  /** Current revision numbers: r<promptRev>, c<compactRev>. */
  promptRev: number;
  compactRev: number;
  /** The prompt revision the live thread's process runs on; below promptRev
      while a restart onto the newer one waits. */
  livePromptRev?: number;
  /** The live thread has a restart waiting for its turn to end: a saved
      prompt (or, on Codex, compaction instructions) to bring in, or a
      restart asked for by hand. */
  restartPending?: boolean;
  /** Moves whenever a row of the live log is added or updated, including a
      summary or attachments that land after the row, at the turn's end. */
  logVersion?: number;
  /** Compactions in the live thread so far: its current epoch. */
  epoch: number;
  /** Debug: write every model request whole to disk. */
  rawLog?: boolean;
  /** In the sidebar's Pinned section, among the pinned threads. Absent means not pinned. */
  pinned?: boolean;
  /**
   * The user's sidebar order. One number space with threads' `position`, so a
   * pinned agent sorts among the pinned threads; agents arrive in this order.
   */
  position: number;
  createdAt: number;
}

/** One saved version of an agent's prompt or compaction instructions. */
export interface AgentRevision {
  id: number;
  kind: AgentTextKind;
  /** r<n> for a prompt, c<n> for compaction instructions. */
  n: number;
  body: string;
  author: "user" | "agent";
  /** Why: free text from the user, or the user's quoted words for an agent's edit. */
  reason?: string;
  createdAt: number;
}

/** One thing a harness put in front of the model at the start of an epoch. */
export interface CompactionAttachment {
  /** "file" (re-read), "skill", "instructions" (CLAUDE.md), "skills" (the listing), "task", or the harness's own name. */
  kind: string;
  name: string;
  chars: number;
  /** Only on agent_compaction, never in the list. */
  body?: string;
}

/** One row of an agent's log: epoch 0 is the first request, then one per compaction. */
export interface CompactionRow {
  id: number;
  threadId: string;
  epoch: number;
  trigger: "start" | "auto" | "manual";
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  promptRev: number;
  compactRev: number;
  /** Sizes, so a collapsed row can say what it holds without the bodies. */
  summaryChars?: number;
  instructionsChars?: number;
  attachments: CompactionAttachment[];
  /** Seq of the compaction notice in the thread; "Before" jumps there. */
  boundarySeq?: number;
  createdAt: number;
}

/** A row opened: the bodies the list leaves out. For epoch 0, summary is the
    first message and system lists the composed system prompt's parts. */
export interface CompactionDetail extends CompactionRow {
  summary?: string;
  instructions?: string;
  system?: { kind: "omniplex" | "preamble" | "prompt"; name: string; chars: number; body: string }[];
}

/** An agent thread that New thread archived, listed under the live log. */
export interface ArchivedAgentThread {
  threadId: string;
  title: string;
  createdAt: number;
  closedAt?: number;
  compactions: number;
}

/**
 * One selectable model, exactly as the harness describes itself. Everything
 * but `group` is the harness's own answer — omniplex asks it what it offers rather
 * than shipping a list that goes stale — and `group` is the adapter's single
 * presentation call, since no harness reports what it considers superseded.
 */
export interface ModelMeta {
  id: string;
  label: string;
  /** The generation behind the label: "Opus 5 with 1M context", "5.6". */
  version?: string;
  /** The harness's one-line summary of what the model is for. */
  description?: string;
  /** What an alias actually runs, so "Default" can name a real model. */
  resolves?: string;
  /** "legacy" for a superseded model a picker should fold away. */
  group?: string;
  /** The model the harness itself would pick. A picker preselects it. */
  default?: boolean;
  /** The reasoning levels this model accepts, most modest first. */
  efforts?: string[];
  /**
   * The harness offers a 1M-context alias for this model, so a UI can offer
   * the larger window rather than guessing from the model's name.
   */
  supports1m?: boolean;
  /**
   * The service tier that runs this model faster ("priority" on Codex).
   * Absent when the model has none, which is what hides the Fast toggle.
   */
  fastTier?: string;
}

/** The group id for models kept for continuity rather than offered first. */
export const LEGACY_GROUP = "legacy";

/**
 * One permission preset a harness offers. The id is opaque here: only the
 * adapter that declared it knows what it maps onto (Claude's single enum,
 * Codex's approval-policy × sandbox pair, or whatever a future harness has).
 */
export interface PermissionModeMeta {
  id: string;
  label: string;
  description?: string;
  /** Selected when the user has expressed no preference. */
  default?: boolean;
  /** Where the mode sits on the scale every harness shares; absent for the
      modes that fit none of it. */
  level?: PermissionLevel;
}

export type PermissionLevel = "ask" | "edits" | "all";

export interface Remedy {
  text: string;
  url?: string;
  command?: string;
  /**
   * Something the app can do itself: "login" runs the harness's sign-in;
   * "add_account" opens Providers settings to add the driver's first account.
   */
  action?: "login" | "add_account";
}

export interface Availability {
  state: "ready" | "unavailable";
  reason?: string;
  remedy?: Remedy[];
  facts?: Record<string, string>;
}

/**
 * One thing the machine needs before a thread can start, as GET /api/setup
 * reports it. A "tool" is required; of the "harness" checks, any one ready is
 * enough.
 */
export interface SetupCheck {
  id: string;
  name: string;
  kind: "tool" | "harness";
  availability: Availability;
}

/** GET /api/setup: what the first-run screen shows. */
export interface SetupReport {
  platform: "darwin" | "windows" | "linux";
  /** Every tool ready and at least one harness ready. */
  ready: boolean;
  checks: SetupCheck[];
}

/**
 * Everything the UI knows about a harness comes from the server, which gets it
 * from the adapter. Nothing here is hardcoded per harness, so adding one needs
 * no client change.
 */
/**
 * One configured account for a harness. The id is the routing key — threads
 * and create commands name instances, never drivers — while driver selects the
 * logo and accent, so two Codex accounts look like the same product under
 * different names. Availability and models are per instance: one account being
 * logged out must not mark the other unavailable.
 */
export interface ProviderInstanceMeta {
  id: string;
  driver: string;
  displayName: string;
  enabled: boolean;
  /** The server can run this provider's interactive sign-in flow. */
  canLogin?: boolean;
  availability: Availability;
  models?: ModelMeta[];
  /**
   * The sign-in surface this instance offers: "flows" for structured
   * connect/device-code/secret flows, "terminal" when its only sign-in is a
   * CLI in an embedded terminal, absent when it has none.
   */
  auth?: "flows" | "terminal";
  /** The signed-in login's email, when the harness reports one. */
  account?: string;
  /**
   * Ids of other instances of the same driver signed in to the same login, so
   * their limits and history are one account's. Absent when there are none.
   */
  sameLoginAs?: string[];
  /**
   * Shared config entries ("skills", "CLAUDE.md"…) this account holds its own
   * copy of instead of linking the shared one. use_shared_config fixes one.
   */
  configConflicts?: string[];
  /**
   * The instance's configured environment, sensitive values redacted to bare
   * names. Prefill edit forms from this — save replaces env wholesale.
   */
  env?: ProviderEnvVar[];
}

/**
 * One field of a driver's instance-configuration schema. The add/edit forms
 * render these; nothing driver-specific is hardcoded client-side.
 */
export interface ProviderConfigField {
  env: string;
  label: string;
  description?: string;
  placeholder?: string;
  kind: "text" | "path" | "secret";
  /** Setting this field gives the instance its own credential home. */
  isolates?: boolean;
}

/** One environment value in a provider-instance spec. */
export interface ProviderEnvVar {
  name: string;
  /**
   * Absent on a sensitive var means "keep the stored secret"; the server never
   * echoes secret values back.
   */
  value?: string;
  sensitive?: boolean;
}

/** use_shared_config's reply: where the account's own copy was moved aside. */
export interface UseSharedConfigResult {
  backup: string;
}

/** The write shape for add/save_provider_instance. */
export interface ProviderInstanceSpec {
  id: string;
  driver: string;
  displayName: string;
  env: ProviderEnvVar[];
  enabled: boolean;
}

/** How one instance could sign in. */
export interface AuthMethod {
  id: string;
  label: string;
  description?: string;
  kind: "oauth" | "secret" | "terminal";
  hint?: string;
  /** Signing in uses a subscription rather than metered API billing. */
  subscription?: boolean;
}

/** Where one method's credential stands. */
export interface AuthStatus {
  methodId: string;
  state: "connected" | "disconnected";
  account?: string;
  /** "native" = the harness's own store; "environment" = ambient env var. */
  source?: "native" | "environment";
  detail?: string;
}

export interface InstanceAuth {
  methods: AuthMethod[];
  statuses?: AuthStatus[];
}

/** Display-only narration of a running auth flow. */
export interface AuthFlowNotice {
  type: "info" | "auth_url" | "device_code" | "progress";
  message?: string;
  url?: string;
  instructions?: string;
  userCode?: string;
  verificationUri?: string;
}

export interface AuthFlowPrompt {
  id: string;
  message: string;
  placeholder?: string;
  /** The answer is a secret: mask the input, and never log or echo it. */
  secret?: boolean;
  /** Non-empty turns the prompt into a choice; the answer is the option's id. */
  options?: { id: string; label: string }[];
}

/** One frame of auth-flow narration, sent only to the initiating connection. */
export interface AuthFlowEvent {
  flowId: string;
  event?: AuthFlowNotice;
  prompt?: AuthFlowPrompt;
  done?: boolean;
  error?: string;
}

/** auth_begin's argument: a provider method, an MCP server, or a CLI account. */
export type AuthBeginArgs =
  | { instanceId: string; methodId: string }
  | { mcpServer: string; mcpProject?: string; origin: string }
  | { cli: string; account: string };

// ---- MCP servers and sign-ins (the Skills page's MCP and Sign-ins tabs) ----

export type McpKind = "stdio" | "http";

/** An agent that can be given MCP servers, and which kinds it runs. */
export interface McpHarness {
  id: string;
  name: string;
  transports: McpKind[];
}

export type McpServerStatus = "connected" | "sign_in" | "failed" | "unchecked";

/**
 * One of Omniplex's own MCP servers. Env and header values never travel. A
 * name is unique within its scope only: (project, name) is the identity.
 */
export interface McpServer {
  name: string;
  /** The project whose threads alone get it; absent means every thread. */
  project?: string;
  /** For a server everywhere: the projects that do not get it. */
  offIn: string[];
  url?: string;
  command?: string;
  args?: string[];
  envNames: string[];
  headerNames: string[];
  /** Agent ids that do not get this server. */
  off: string[];
  /** Signed in through Omniplex. */
  oauth: boolean;
  status: McpServerStatus;
  error?: string;
  checkedAt?: string;
}

/**
 * A server definition on its way to save_mcp_server. An env or header present
 * with an empty value keeps the stored one; an absent one is deleted.
 */
export interface McpDraft {
  name: string;
  /** Set on a new server, it belongs to that project; an edit keeps its scope. */
  project?: string;
  url?: string;
  command?: string;
  args?: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
}

/** set_mcp_server_off: change only which agents do not get a server. */
export interface SetMcpServerOffArgs {
  name: string;
  project?: string;
  off: string[];
}

/** A server already in an agent's own config, listed read-only. */
export interface FoundServer {
  name: string;
  /** The agent id it was found in. */
  harness: string;
  /** Where in that agent's config, as the agent describes it. */
  origin: string;
  /** Found in this project's folders: adding it adds it to the project. */
  project?: string;
  url?: string;
  command?: string;
  args?: string[];
  added: boolean;
}

export type CliAccountStatus = "signed_in" | "signed_out" | "failed" | "unchecked";

export interface CliAccount {
  name: string;
  env: Record<string, string>;
  status: CliAccountStatus;
  detail?: string;
  checkedAt?: string;
}

/** A command-line tool that keeps its own sign-in, one per account. */
export interface Cli {
  id: string;
  name: string;
  statusCommand: string;
  signedInPattern: string;
  signInCommand: string;
  prepareCommand: string;
  accountEnv: Record<string, string>;
  accounts: CliAccount[];
}

/** save_cli's shape: accounts carry no statuses. */
export type CliSpec = Omit<Cli, "accounts"> & { accounts: Pick<CliAccount, "name" | "env">[] };

export interface Connections {
  harnesses: McpHarness[];
  servers: McpServer[];
  found: FoundServer[];
  clis: Cli[];
}

export type ThreadMcpStatus = "connected" | "needs_auth" | "failed" | "pending" | "disabled";

/** The live session's own report on one server. */
export interface ThreadMcp {
  name: string;
  status: ThreadMcpStatus;
  error?: string;
}

/** thread_mcp_status / thread_mcp_reconnect. Live false: no running session. */
export interface ThreadMcpReport {
  live: boolean;
  servers: ThreadMcp[];
}

export interface HarnessMeta {
  id: string;
  name: string;
  accent: string;
  docsUrl?: string;
  models: ModelMeta[];
  permissionModes: PermissionModeMeta[];
  availability: Availability;
  /**
   * Every account configured for this harness, and nothing else: there is no
   * built-in default account, so a driver nobody has added an account for
   * reports none (and an "add_account" remedy on its availability).
   */
  instances: ProviderInstanceMeta[];
  /** The driver's instance-configuration schema; absent means no settings. */
  configFields?: ProviderConfigField[];
  /** The harness can take a message into a running turn. */
  steers?: boolean;
  /** The harness can forget the end of its conversation, so a thread on it
      can be rewound to before an earlier prompt. */
  rewinds?: boolean;
  /**
   * A per-model setting the harness itself reads, offered beside the account
   * so it does not have to be hand-edited into a config file. Absent means the
   * driver has none.
   */
  modelSettings?: ModelSettingsSchema;
  /**
   * The last background self-update of this harness's CLI. Machine-wide, so
   * shared by every instance of the driver. Absent until one has run.
   */
  update?: HarnessUpdate;
}

/**
 * One self-update attempt. from === to means the CLI was already current;
 * error set means the attempt failed.
 */
export interface HarnessUpdate {
  /** Unix ms. */
  at: number;
  from?: string;
  to?: string;
  error?: string;
}

/**
 * Describes the per-model box a harness wants a value in. The value is opaque
 * to Omniplex — it is the harness's schema and the harness's file.
 */
export interface ModelSettingsSchema {
  label: string;
  description?: string;
  placeholder?: string;
  docsUrl?: string;
  /** Restricts the setting to model ids starting with this. */
  prefix?: string;
}

export type Reachability = "loopback" | "lan" | "overlay" | "public";

export interface Endpoint {
  id: string;
  label: string;
  url: string;
  reachability: Reachability;
  /** True for an address that survives a DHCP lease or a change of network. */
  stable?: boolean;
  /**
   * True when the transport protects the traffic: TLS, or WireGuard for an
   * overlay address. A plain LAN address is not, and anything crossing it —
   * the pairing code, then the device token — is readable by whoever controls
   * that network.
   */
  encrypted?: boolean;
}

export interface OverlayInfo {
  installed: boolean;
  running: boolean;
  dnsName?: string;
  https: boolean;
  httpsUrl?: string;
}

export interface Access {
  endpoints: Endpoint[];
  overlay: OverlayInfo;
}

export interface Event {
  threadId: string;
  seq: number;
  timestamp: number;
  type: string;
  payload: any;
}

export interface ServerFrame {
  type:
    | "welcome"
    | "threads"
    | "threads_delta"
    | "harnesses"
    | "projects"
    | "quotas"
    | "agents"
    | "composer_items_changed"
    | "turn_status"
    | "snapshot"
    | "event"
    | "replay"
    | "synchronized"
    | "resync"
    | "ack"
    | "auth_event"
    | "error"
    | "pong";
  serverId?: string;
  /** Content hash of the server's UI bundle; a mismatch means we are stale. */
  build?: string;
  threads?: ThreadMeta[];
  /** On a threads_delta frame: the rows that changed since the last list
      frame, in order. The whole list comes only on welcome and a resync. */
  ops?: ThreadDeltaOp[];
  harnesses?: HarnessMeta[];
  projects?: Project[];
  /** Every provider instance's cached usage limits; the whole list, always. */
  quotas?: QuotaStatus[];
  /** Every unarchived agent; the whole list, always (welcome and agents frames). */
  agents?: Agent[];
  cwd?: string;
  access?: Access;
  threadId?: string;
  seq?: number;
  state?: ThreadState;
  event?: Event;
  /** A reconnect's whole gap in one frame, oldest first; `synchronized`
      follows. A gap too big to replay comes as a `snapshot` instead. */
  events?: Event[];
  commandId?: string;
  result?: any;
  error?: string;
  /** Narration of a running auth flow; sent only to the initiating connection. */
  authFlow?: AuthFlowEvent;
  /** On a turn_status frame: why the running turn has gone quiet. Absent clears it. */
  turnStatus?: TurnStatus;
}

/**
 * Why a running turn has gone quiet: the harness is retrying a failed model
 * request, or compacting context. Transient — pushed to attached clients,
 * never logged, never in ThreadState. Every field may be absent.
 */
export interface TurnStatus {
  state?: "retrying" | "compacting";
  /** 1-based; absent when the harness does not say. */
  attempt?: number;
  max?: number;
  /** The harness's short cause: "overloaded", "rate limit". */
  reason?: string;
  /** When the next attempt is due, Unix ms; absent when unknown. */
  retryAt?: number;
}

export interface ScheduledPrompt {
 id: string;
 revision: number;
 prompt: string;
 images?: PromptImage[];
 dueAt: number;
 timeZone: string;
 model: string;
 mode: string;
 effort: string;
 serviceTier: string;
 status: "pending" | "ready" | "sent" | "cancelled" | "missed" | "failed";
 error?: string;
 turnId?: string;
 /** "limit" marks the continuation the server arms when a turn stops at a
     usage limit; absent on one a human scheduled. */
 kind?: "limit";
 /** Shown in the list; a new-thread run is titled "<title> · <date>". */
 title?: string;
 /** A 5-field cron expression read in timeZone; absent on a one-off. A
     repeating schedule is only ever pending, ready or cancelled, and dueAt is
     its next firing. */
 cron?: string;
 /** Where a firing goes: this thread (absent or "this"), or a new delegated
     thread per firing ("new"). */
 target?: "this" | "new";
 /** Target new: what each run is started with. */
 run?: ScheduleRun;
 /** "agent" when an agent made it with the schedule tool; absent is a human. */
 by?: "agent";
 /** The due time of the last firing, whatever came of it. */
 lastFiredAt?: number;
 lastOutcome?: "sent" | "started" | "skipped" | "missed" | "failed";
 /** Target new: the last run's thread. */
 lastThreadId?: string;
 /** Target new: run threads not yet closed, oldest first. */
 runs?: string[];
}

export interface ScheduleRun {
 harness?: string;
 model?: string;
 effort?: string;
 mode?: string;
 workspace?: string;
 branch?: string;
 base?: string;
}

// ---- Account-level usage ----

/** One provider-reported allowance bucket, already normalised by the server. */
export interface QuotaWindow {
  checkedAt?: number;
  id: string;
  kind: "thread" | "weekly" | "monthly" | "credits";
  label: string;
  /** 0–100 as the provider reports it; undefined when a sparse update omitted it. */
  usedPercent?: number;
  /** Epoch ms; absent means the provider did not say. */
  resetsAt?: number;
  windowDurationMins?: number;
  /** How many reset credits remain, for credits windows. */
  count?: number;
}

export interface QuotaSnapshot {
  checkedAt: number;
  plan?: string;
  accountId?: string;
  windows?: QuotaWindow[];
  /** "unsupported" when the account has no plan limits (an API key, say). */
  unavailable?: string;
}

/** One provider instance's usage limits plus how the last refresh went. */
export interface QuotaStatus {
  provider: string;
  instance: string;
  displayName: string;
  /** The signed-in login's email, when known. */
  account?: string;
  /** Instance ids of other accounts of the same driver on the same login. */
  sameLoginAs?: string[];
  snapshot: QuotaSnapshot;
  lastError?: string;
  lastAttempt?: number;
}

/** Token and cost totals over some usage, per bucket or for the whole range. */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Tokens excluded from cost because their model or category had no published price. */
  unpriced: number;
}

/** One aggregated cell: a bucket of time, a provider, a model. */
export interface UsageRow {
  start: number;
  provider: string;
  model: string;
  totals: UsageTotals;
}

/** The bounded aggregate the server sends for one range. */
export interface UsageReport {
  range: string;
  from: number;
  to: number;
  bucketMs: number;
  priceVersion: string;
  rows: UsageRow[];
  totals: UsageTotals;
}
