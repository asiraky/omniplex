/**
 * Work: everything that runs beside a thread's conversation, as one model the
 * Work panel, the strip above the composer, the sidebar row and the tab badge
 * all read, so they cannot disagree.
 *
 * A thread's list row carries its own counts only (`work: {a, s, m, w, f}`);
 * its children's are summed here from the list's parentId. A thread's jobs and
 * pending requests come from its state (the open thread) or GET /work (any
 * other). Everything here is pure: no clock, no fetch.
 */

import type {
  Job,
  JobKind,
  PendingElicitation,
  PendingPermission,
  ThreadMeta,
  WorkHistoryPage,
  WorkHistoryTurn,
} from "~/protocol";
import { busy, unread, waitsOnUser } from "~/threadStatus";
import { descendants, needsYou, needsYouUnder, type ThreadTree } from "~/threadTree";

import { jobDone } from "./jobs";

/** A work node's state, in the order states sort and win when rolled up. */
export type WorkState = "waiting" | "failed" | "running" | "quiet" | "done" | "stopped" | "interrupted";

/** What a thread's work amounts to, its own and its descendants'. */
export interface WorkRollup {
  /** Running agents, plus delegated threads in a turn or on agents. */
  running: number;
  /** Running shells and monitors: shown, muted, never a reason to wait. */
  watching: number;
  /** Approvals and questions waiting on the user, and delegated threads
      that need them (one each, at least). */
  needsYou: number;
  /** Failed subagents not yet dismissed (failedAgentUnacked). */
  failed: number;
}

const NO_WORK: WorkRollup = Object.freeze({ running: 0, watching: 0, needsYou: 0, failed: 0 });

/**
 * What one thread adds to a rollup. Its own counts off the row, and as a
 * descendant also itself: one running thread while it is in a turn or on
 * agents, one needing the user while it waits or failed. The thread a
 * rollup is for does not count itself: its own turn is not work beside it,
 * and its own failed turn is already on its row.
 */
function addThread(r: WorkRollup, t: ThreadMeta, self: boolean) {
  const w = t.work;
  r.running += w?.a ?? 0;
  r.watching += (w?.s ?? 0) + (w?.m ?? 0);
  r.failed += w?.f ?? 0;
  // The server's count when it has one; the attention alone otherwise, for
  // a thread it has not counted yet.
  const asks = self ? waitsOnUser(t) : needsYou(t);
  r.needsYou += Math.max(w?.w ?? 0, asks ? 1 : 0);
  if (!self && busy(t)) r.running += 1;
}

/** A thread's own work plus everything under it, at any depth. Zero for a
    thread not in the list. */
export function threadRollup(tree: ThreadTree, id: string): WorkRollup {
  const t = tree.byId.get(id);
  if (!t) return NO_WORK;
  const r = { running: 0, watching: 0, needsYou: 0, failed: 0 };
  addThread(r, t, true);
  for (const d of descendants(tree, id)) addThread(r, d.thread, false);
  return r;
}

/** Busy by its own doing: a turn, or subagents, running. */
function busyItself(t: ThreadMeta): boolean {
  return busy(t) || (t.work?.a ?? 0) > 0;
}

/**
 * Whether a sidebar row's ring spins: its own turn runs, or a subagent of
 * its, or any thread under it by the same rule. Exactly when the thread is
 * not yet settled. Shells and monitors never spin it.
 */
export function ringBusy(tree: ThreadTree, id: string): boolean {
  const t = tree.byId.get(id);
  if (!t) return false;
  if (busyItself(t)) return true;
  return descendants(tree, id).some((d) => busyItself(d.thread));
}

/** How long a live job may go without a sign of life before it reads as
    quiet: an agent thinks in bursts, a dev server or a watch may print
    nothing for a long while and be fine. */
export const QUIET_MS: Record<"agent" | "shell" | "monitor", number> = {
  agent: 5 * 60_000,
  shell: 30 * 60_000,
  monitor: 30 * 60_000,
};

function live(j: Job): boolean {
  return !jobDone(j.status);
}

/** Never listed: hidden by the harness, or housekeeping (plan, dream). */
export function listed(j: Job): boolean {
  return !j.hidden && j.kind !== "inert";
}

/**
 * A job's state at `now` (unix ms), as its status says. Waiting when a
 * pending request names it, or the harness paused it; quiet when live but
 * silent past its kind's threshold, measured from its last activity, else
 * its start. The transcript's lines read this; the Work model reads
 * nodeState.
 */
export function jobState(job: Job, now: number, pendingJobIds: ReadonlySet<string>): WorkState {
  switch (job.status) {
    case "failed":
      return "failed";
    case "completed":
      return "done";
    case "stopped":
      return "stopped";
    case "interrupted":
      return "interrupted";
    case "paused":
      return "waiting";
  }
  if (pendingJobIds.has(job.id)) return "waiting";
  const since = job.lastActivityAt ?? job.startedAt;
  const limit = job.kind === "agent" ? QUIET_MS.agent : job.kind === "monitor" ? QUIET_MS.monitor : QUIET_MS.shell;
  return since !== undefined && now - since > limit ? "quiet" : "running";
}

/** A job's state as the Work model shows it: a failed shell or monitor is
    finished work like any other, muted, and its line says how it ended. Only
    a failed subagent is a failure (failedAgentUnacked). */
export function nodeState(job: Job, now: number, pendingJobIds: ReadonlySet<string>): WorkState {
  const s = jobState(job, now, pendingJobIds);
  return s === "failed" && job.kind !== "agent" ? "stopped" : s;
}

/** A failure the user is shown, counted and kept until dismissed: a listed
    subagent that failed after the thread's workAckSeq. A shell or monitor
    that fails is never one: the agent that started it has its result.
    Mirrors failedAgent in internal/projection/work.go. */
export function failedAgentUnacked(j: Job, workAckSeq: number): boolean {
  return j.status === "failed" && j.kind === "agent" && listed(j) && (j.finishedSeq ?? 0) > workAckSeq;
}

/** The chain of jobs from the outermost down to `id`, for a breadcrumb.
    Empty when `id` is absent or not held. */
export function jobPath(jobs: readonly Job[], id: string | undefined): Job[] {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const out: Job[] = [];
  const seen = new Set<string>();
  let at = id ? byId.get(id) : undefined;
  while (at && !seen.has(at.id)) {
    seen.add(at.id);
    out.unshift(at);
    at = at.parentJobId ? byId.get(at.parentJobId) : undefined;
  }
  return out;
}

/** The chain of threads from `rootId`'s direct child down to `id`, for a
    breadcrumb. */
function threadPath(tree: ThreadTree, rootId: string, id: string): ThreadMeta[] {
  const out: ThreadMeta[] = [];
  const seen = new Set<string>();
  let at = tree.byId.get(id);
  while (at && at.id !== rootId && !seen.has(at.id)) {
    seen.add(at.id);
    out.unshift(at);
    at = at.parentId ? tree.byId.get(at.parentId) : undefined;
  }
  return out;
}

/** One thing waiting on the user, with the way to it. */
export type NeedsYouEntry =
  /** An approval in this thread. `crumb`: the jobs from the outermost down
      to the subagent that asked; empty when the thread's own turn did. */
  | { kind: "permission"; request: PendingPermission; crumb: Job[] }
  /** A question in this thread. Questions name no job. */
  | { kind: "question"; request: PendingElicitation; crumb: Job[] }
  /** A delegated thread, at any depth, that waits on the user or failed.
      `crumb`: the threads from this one's direct child down to it. */
  | { kind: "thread"; thread: ThreadMeta; crumb: ThreadMeta[] };

/** One row of the running tree. */
export interface WorkNode {
  kind: "agent" | "shell" | "monitor" | "thread";
  id: string;
  state: WorkState;
  job?: Job;
  thread?: ThreadMeta;
  /** A thread node's subtree, for its chip. */
  rollup?: WorkRollup;
  /** In start order. A job's finished children past the newest DONE_SHOWN
      are left out and counted in `moreDone`. */
  children: WorkNode[];
  /** Finished children left out: "+N done". */
  moreDone: number;
}

export interface WorkSections {
  needsYou: NeedsYouEntry[];
  /** Failed subagents not yet dismissed, in start order. */
  failed: Job[];
  /** Live jobs nested by parentJobId (a finished job stays as the node that
      holds a live one, and sits beside live work under the same parent),
      then the delegated threads with anything going on,
      nested by parentId; all in start order. */
  running: WorkNode[];
  /** How many nodes in `running` are live (running, quiet or waiting), at
      any depth: "Running · N". */
  runningCount: number;
  /** Finished since the latched lastViewedSeq, newest first: jobs, and
      direct children whose turn ended and that nobody has read since. A stop
      fades like a finish (spec 6.2), and so does a failed shell or monitor.
      Not failed subagents (those are in `failed`), not anything already in `running`. Fold with foldDone. */
  sinceLastLooked: WorkNode[];
  historyCount: number;
}

export interface WorkInput {
  /** The thread the sections are for. */
  threadId: string;
  /** The whole thread list, for delegated threads. */
  tree: ThreadTree;
  /** The thread's jobs: ThreadState.jobs, or WorkPayload.jobs. */
  jobs: readonly Job[];
  /** Its pending approvals, each naming the job that asked when one did. */
  pending: readonly PendingPermission[];
  /** Its pending questions; cards are not questions and are left out. */
  elicitations?: readonly PendingElicitation[];
  workAckSeq: number;
  /** lastViewedSeq as it was when the thread was opened (useLatchedViewedSeq). */
  lastViewedSeq: number;
  historyCount: number;
  /** Unix ms, for the quiet state. */
  now: number;
}

/** How many finished rows a group shows before folding the rest into
    "+N done". */
export const DONE_SHOWN = 5;

const startOf = (n: WorkNode) => n.job?.startedAt ?? n.thread?.createdAt ?? 0;
const finishOf = (n: WorkNode) => n.job?.finishedAt ?? n.thread?.updatedAt ?? 0;

/** In start order; equal starts keep the order they came in. */
function byStart(nodes: WorkNode[]): WorkNode[] {
  return nodes
    .map((n, i) => ({ n, i }))
    .sort((a, b) => startOf(a.n) - startOf(b.n) || a.i - b.i)
    .map((x) => x.n);
}

/** A delegated thread's state as one node. */
function threadState(t: ThreadMeta): WorkState {
  if (waitsOnUser(t)) return "waiting";
  if (needsYou(t)) return "failed";
  if (busyItself(t)) return "running";
  return "done";
}

const LIVE_STATES: ReadonlySet<WorkState> = new Set<WorkState>(["running", "quiet", "waiting"]);

function countLive(nodes: readonly WorkNode[]): number {
  let n = 0;
  for (const node of nodes) n += (LIVE_STATES.has(node.state) ? 1 : 0) + countLive(node.children);
  return n;
}

const someWork = (r: WorkRollup) => r.running + r.watching + r.needsYou + r.failed > 0;

/** The Work panel's sections for one thread. */
export function workSections(input: WorkInput): WorkSections {
  const { threadId, tree, pending, workAckSeq, lastViewedSeq, now } = input;
  const jobs = input.jobs.filter(listed);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const pendingJobIds = new Set<string>();
  for (const p of pending) if (p.jobId) pendingJobIds.add(p.jobId);

  // Needs you: this thread's own requests, then every thread under it that
  // asks or failed (the same list #442's pill opens).
  const needs: NeedsYouEntry[] = [];
  for (const request of pending) needs.push({ kind: "permission", request, crumb: jobPath(jobs, request.jobId) });
  for (const request of input.elicitations ?? [])
    if (!request.card) needs.push({ kind: "question", request, crumb: [] });
  for (const t of needsYouUnder(tree, threadId)) needs.push({ kind: "thread", thread: t, crumb: threadPath(tree, threadId, t.id) });

  const failed = jobs.filter((j) => failedAgentUnacked(j, workAckSeq));
  const failedIds = new Set(failed.map((j) => j.id));

  // The running tree: every live job and the jobs above it. A parent the
  // client does not hold leaves its child at the top.
  const inTree = new Set<string>();
  for (const j of jobs) {
    if (!live(j)) continue;
    let at: Job | undefined = j;
    while (at && !inTree.has(at.id)) {
      inTree.add(at.id);
      at = at.parentJobId ? byId.get(at.parentJobId) : undefined;
    }
  }
  const parentOf = (j: Job) => (j.parentJobId && j.parentJobId !== j.id && byId.has(j.parentJobId) ? j.parentJobId : undefined);
  const kids = new Map<string | undefined, Job[]>();
  const placed = new Set<string>();
  for (const j of jobs) {
    const p = parentOf(j);
    const shown =
      inTree.has(j.id) ||
      // A finished job beside live work under the same parent: what that
      // parent got done so far, a failed shell included. Not a failed
      // subagent: that is pulled out to the top.
      (p !== undefined && inTree.has(p) && !failedIds.has(j.id));
    if (!shown) continue;
    placed.add(j.id);
    const list = kids.get(p);
    if (list) list.push(j);
    else kids.set(p, [j]);
  }
  const jobNode = (j: Job, seen: Set<string>): WorkNode => {
    seen.add(j.id);
    const all = (kids.get(j.id) ?? []).filter((c) => !seen.has(c.id)).map((c) => jobNode(c, seen));
    const done = all.filter((n) => !inTree.has(n.id));
    const keep = new Set(
      [...done]
        .sort((a, b) => finishOf(b) - finishOf(a))
        .slice(0, DONE_SHOWN)
        .map((n) => n.id),
    );
    // Those folded away are still accounted for, in "+N done", so they are
    // not listed again under "Since you last looked".
    const children = byStart(all.filter((n) => inTree.has(n.id) || keep.has(n.id)));
    return {
      kind: j.kind as WorkNode["kind"],
      id: j.id,
      state: nodeState(j, now, pendingJobIds),
      job: j,
      children,
      moreDone: done.length - keep.size,
    };
  };
  const seen = new Set<string>();
  const roots: WorkNode[] = (kids.get(undefined) ?? []).filter((j) => inTree.has(j.id)).map((j) => jobNode(j, seen));

  // Delegated threads with anything going on, nested as they delegated.
  const visited = new Set<string>([threadId]);
  const threadNode = (t: ThreadMeta): WorkNode | null => {
    if (visited.has(t.id)) return null;
    visited.add(t.id);
    const rollup = threadRollup(tree, t.id);
    if (!busyItself(t) && !needsYou(t) && !someWork(rollup)) return null;
    const children: WorkNode[] = [];
    for (const c of tree.children.get(t.id) ?? []) {
      const n = threadNode(c);
      if (n) children.push(n);
    }
    return { kind: "thread", id: t.id, state: threadState(t), thread: t, rollup, children, moreDone: 0 };
  };
  for (const c of tree.children.get(threadId) ?? []) {
    const n = threadNode(c);
    if (n) roots.push(n);
  }
  const running = byStart(roots);
  const inRunning = new Set<string>();
  const mark = (ns: readonly WorkNode[]): void => {
    for (const n of ns) {
      inRunning.add(n.id);
      mark(n.children);
    }
  };
  mark(running);

  const since: WorkNode[] = [];
  for (const j of jobs) {
    if (live(j) || failedIds.has(j.id) || placed.has(j.id)) continue;
    if ((j.finishedSeq ?? 0) <= lastViewedSeq) continue;
    since.push({ kind: j.kind as WorkNode["kind"], id: j.id, state: nodeState(j, now, pendingJobIds), job: j, children: [], moreDone: 0 });
  }
  // A delegated thread's done row: its turn ended and nobody has read it
  // since. The parent's seqs say nothing about a child's, so the child's own
  // read state stands in for "since you last looked".
  for (const c of tree.children.get(threadId) ?? []) {
    if (inRunning.has(c.id) || c.attention === "closed" || !unread(c)) continue;
    since.push({ kind: "thread", id: c.id, state: "done", thread: c, children: [], moreDone: 0 });
  }
  since.sort((a, b) => finishOf(b) - finishOf(a));

  return {
    needsYou: needs,
    failed,
    running,
    runningCount: countLive(running),
    sinceLastLooked: since,
    historyCount: input.historyCount,
  };
}

/** One line of the strip above the composer: something this thread waits on. */
export interface LiveRow {
  /** On its own: its children are rows too, or behind its chips. */
  node: WorkNode;
  /** The node's state, or the worst of what runs under a delegated thread. */
  state: WorkState;
  /** Nobody waits on it: a shell, a monitor, or a thread with only those. */
  muted: boolean;
}

/** How finely activity orders rows: two that both spoke in the last half
    minute keep their places, so rows do not swap under a thumb. */
const RECENT_MS = 30_000;

const LIVE_RANK: Partial<Record<WorkState, number>> = { waiting: 0, failed: 1, quiet: 2, running: 3 };
const MUTED_RANK = 4;

/** A row's place in the list: lower is higher up. A quiet shell is still one
    nobody waits on. */
function liveRank(r: LiveRow): number {
  if (r.muted && (r.state === "running" || r.state === "quiet")) return MUTED_RANK;
  return LIVE_RANK[r.state] ?? MUTED_RANK;
}

const lastOf = (n: WorkNode) => n.job?.lastActivityAt ?? n.job?.startedAt ?? n.thread?.updatedAt ?? 0;

/**
 * The same sections as one flat list: what is live, waiting or failed, each
 * of this thread's own jobs a row at whatever depth, each thread it delegated
 * one row that answers for all that runs under it. Worst first, then the most
 * recently active, shells and monitors last.
 */
export function liveRows(sections: Pick<WorkSections, "running" | "failed">, now: number): LiveRow[] {
  const rows: LiveRow[] = [];
  const seen = new Set<string>();
  const add = (node: WorkNode, state: WorkState, muted: boolean) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    rows.push({ node, state, muted });
  };
  for (const j of sections.failed)
    add({ kind: j.kind as WorkNode["kind"], id: j.id, state: "failed", job: j, children: [], moreDone: 0 }, "failed", false);
  const walk = (n: WorkNode): void => {
    if (n.kind === "thread") {
      const r = n.rollup ?? NO_WORK;
      const under: WorkState | undefined = r.needsYou
        ? "waiting"
        : r.failed
          ? "failed"
          : r.running + r.watching
            ? "running"
            : undefined;
      const own = LIVE_RANK[n.state];
      const state = under && (own === undefined || LIVE_RANK[under]! < own) ? under : n.state;
      add(n, state, n.state === "done" && state === "running" && !r.running);
      return;
    }
    if (LIVE_STATES.has(n.state)) add(n, n.state, n.kind !== "agent");
    n.children.forEach(walk);
  };
  sections.running.forEach(walk);
  return rows
    .map((r, i) => ({
      r,
      i,
      rank: liveRank(r),
      age: Math.max(0, Math.floor((now - lastOf(r.node)) / RECENT_MS)),
      start: startOf(r.node),
    }))
    .sort((a, b) => a.rank - b.rank || a.age - b.age || a.start - b.start || a.i - b.i)
    .map((x) => x.r);
}

/** A finished list as a group shows it: the first DONE_SHOWN, and how many
    more fold into "+N done". */
export function foldDone<T>(items: readonly T[], shown = DONE_SHOWN): { shown: T[]; more: number } {
  return { shown: items.slice(0, shown), more: Math.max(0, items.length - shown) };
}

export type StripState = "needsYou" | "failed" | "running" | "watching";

/** The strip above the composer: worst first, only what is there. */
export function stripSegments(r: WorkRollup): { state: StripState; count: number }[] {
  const out: { state: StripState; count: number }[] = [];
  if (r.needsYou) out.push({ state: "needsYou", count: r.needsYou });
  if (r.failed) out.push({ state: "failed", count: r.failed });
  if (r.running) out.push({ state: "running", count: r.running });
  if (r.watching) out.push({ state: "watching", count: r.watching });
  return out;
}

/**
 * The Work tab's badge. What needs the user and what failed, together, amber
 * if anything needs them, else red; with neither, everything live, plain;
 * nothing when only finished work is left.
 */
export function tabBadge(r: WorkRollup): { count: number; tone: "amber" | "red" | "plain" } | null {
  const loud = r.needsYou + r.failed;
  if (loud) return { count: loud, tone: r.needsYou ? "amber" : "red" };
  const quiet = r.running + r.watching;
  return quiet ? { count: quiet, tone: "plain" } : null;
}

/**
 * What to acknowledge to dismiss failed subagents. workAckSeq is one watermark per
 * thread, so dismissing one row acks up to its finishedSeq and with it every
 * failure that finished before (an older failure cannot outlive a newer
 * dismissal). Without `jobId`, all of them: up to the newest. `failedLeft`
 * is what stays failed, for the row to show before the server's answer.
 * Null when there is nothing to dismiss.
 */
export function dismissal(
  jobs: readonly Job[],
  workAckSeq: number,
  jobId?: string,
): { seq: number; failedLeft: number } | null {
  const open = jobs.filter((j) => failedAgentUnacked(j, workAckSeq));
  let seq: number;
  if (jobId) {
    const j = open.find((x) => x.id === jobId);
    if (!j) return null;
    seq = j.finishedSeq!;
  } else {
    if (!open.length) return null;
    seq = Math.max(...open.map((j) => j.finishedSeq!));
  }
  return { seq, failedLeft: open.filter((j) => j.finishedSeq! > seq).length };
}

/**
 * History pages joined into one list of turns, newest first. A turn cut by
 * a page boundary is one turn again: the later page's jobs go after the
 * earlier page's, and a job already held is not repeated.
 */
export function mergeHistory(turns: readonly WorkHistoryTurn[], page: WorkHistoryPage): WorkHistoryTurn[] {
  const out = turns.map((t) => ({ ...t }));
  const at = new Map(out.map((t, i) => [t.turnId, i]));
  for (const t of page.turns) {
    const i = at.get(t.turnId);
    if (i === undefined) {
      at.set(t.turnId, out.length);
      out.push({ ...t, jobs: [...t.jobs] });
      continue;
    }
    const have = new Set(out[i].jobs.map((j) => j.id));
    out[i] = { ...out[i], turnSeq: out[i].turnSeq ?? t.turnSeq, jobs: [...out[i].jobs, ...t.jobs.filter((j) => !have.has(j.id))] };
  }
  return out;
}

/** Jobs by kind, for a history group's label ("3 agents · 2 shells"). */
export function kindCounts(jobs: readonly Job[]): Record<Exclude<JobKind, "inert">, number> {
  const c = { agent: 0, shell: 0, monitor: 0 };
  for (const j of jobs) if (j.kind !== "inert") c[j.kind]++;
  return c;
}
