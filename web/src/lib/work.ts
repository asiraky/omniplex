/**
 * Work: everything that runs beside a thread's conversation, as one model the
 * Work view, the bar above the composer, the sidebar row and the tab badge
 * all read, so they cannot disagree.
 *
 * A thread's list row carries its own counts only (`work: {a, s, m, w}`);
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
} from "~/protocol";
import { busy, signalUnread, unread, waitsOnUser } from "~/threadStatus";
import { descendants, hasFailed, needsYou, needsYouUnder, type ThreadTree } from "~/threadTree";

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
}

const NO_WORK: WorkRollup = Object.freeze({ running: 0, watching: 0, needsYou: 0 });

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
  const r = { running: 0, watching: 0, needsYou: 0 };
  addThread(r, t, true);
  for (const d of descendants(tree, id)) addThread(r, d.thread, false);
  return r;
}

/** Busy by its own doing: a turn, or subagents, running. */
function busyItself(t: ThreadMeta): boolean {
  return busy(t) || (t.work?.a ?? 0) > 0;
}

/** What a thread has going beside its conversation, by kind. */
export interface Beside {
  /** Threads under it, at any depth, that wait on the user or failed. */
  needsYou: number;
  /** Threads under it, at any depth, in a turn or on agents. */
  threads: number;
  /** Its own running subagents, at any depth. */
  agents: number;
  /** Its own running shells and monitors. */
  commands: number;
}

const NOTHING_BESIDE: Beside = Object.freeze({ needsYou: 0, threads: 0, agents: 0, commands: 0 });

/**
 * The counts the bar above the composer, the Work tab's badge and the Work
 * view's section headers show, off the thread list alone. What a delegated
 * thread runs for itself is that thread's: it counts as one thread here, and
 * its own page has the rest.
 */
export function beside(tree: ThreadTree, id: string): Beside {
  const t = tree.byId.get(id);
  if (!t) return NOTHING_BESIDE;
  const w = t.work;
  return {
    needsYou: needsYouUnder(tree, id).length,
    threads: descendants(tree, id).filter((d) => busyItself(d.thread)).length,
    agents: w?.a ?? 0,
    commands: (w?.s ?? 0) + (w?.m ?? 0),
  };
}

/** How much runs beside the thread, all kinds together. */
export function running(b: Beside): number {
  return b.threads + b.agents + b.commands;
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

/** A job's state as the Work model shows it. One that failed is finished work
    like any other, muted, and its line says how it ended: whatever started it
    has its result, and starts it again or says so. */
export function nodeState(job: Job, now: number, pendingJobIds: ReadonlySet<string>): WorkState {
  const s = jobState(job, now, pendingJobIds);
  return s === "failed" ? "stopped" : s;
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
  /** In start order. A job's finished children past the newest DONE_SHOWN
      are left out and counted in `moreDone`. */
  children: WorkNode[];
  /** Finished children left out: "+N done". */
  moreDone: number;
}

export interface WorkSections {
  needsYou: NeedsYouEntry[];
  /** Delegated threads with something going on, nested as they delegated, in
      start order. One that only waits on the user is in `needsYou` instead. */
  threads: WorkNode[];
  /** Direct children with nothing going on, newest first: the few newest that
      finished and nobody has read since, every other, and how many are unread
      in all. */
  finishedThreads: { news: WorkNode[]; rest: WorkNode[]; unread: number };
  /** Live subagents, nested by parentJobId, in start order. A finished job
      stays as the node that holds a live one, and sits beside live work under
      the same parent. */
  agents: WorkNode[];
  /** Live shells and monitors that no subagent started, in start order. */
  commands: WorkNode[];
  /** Jobs finished since the latched lastViewedSeq, newest first, however
      they ended. Not anything placed in a tree above. Fold with foldDone. */
  recent: WorkNode[];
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
  /** lastViewedSeq as it was when the thread was opened (useLatchedViewedSeq). */
  lastViewedSeq: number;
  historyCount: number;
  /** Unix ms, for the quiet state. */
  now: number;
}

/** How many finished rows a group shows before folding the rest into
    "+N done". */
export const DONE_SHOWN = 5;

/** How many finished threads nobody has read yet get a row of their own. */
const NEWS_SHOWN = 3;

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
  if (hasFailed(t)) return "failed";
  // A question it raised with `notify`, until someone reads it.
  if (signalUnread(t, t.askSeq)) return "waiting";
  if (busyItself(t)) return "running";
  // Closed, or its last turn broke off: its parent's to deal with, so muted,
  // but not done.
  return t.attention === "closed" || t.turnFailed ? "stopped" : "done";
}

/** The Work view's sections for one thread. */
export function workSections(input: WorkInput): WorkSections {
  const { threadId, tree, pending, lastViewedSeq, now } = input;
  const jobs = input.jobs.filter(listed);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const pendingJobIds = new Set<string>();
  for (const p of pending) if (p.jobId) pendingJobIds.add(p.jobId);

  // Needs you: this thread's own requests, then every thread under it that
  // asks or failed.
  const needs: NeedsYouEntry[] = [];
  for (const request of pending) needs.push({ kind: "permission", request, crumb: jobPath(jobs, request.jobId) });
  for (const request of input.elicitations ?? [])
    if (!request.card) needs.push({ kind: "question", request, crumb: [] });
  for (const t of needsYouUnder(tree, threadId)) needs.push({ kind: "thread", thread: t, crumb: threadPath(tree, threadId, t.id) });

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
      // parent got done so far.
      (p !== undefined && inTree.has(p));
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
    // not listed again under `recent`.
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
  const roots = byStart((kids.get(undefined) ?? []).filter((j) => inTree.has(j.id)).map((j) => jobNode(j, seen)));

  const visited = new Set<string>([threadId]);
  const threadNode = (t: ThreadMeta): WorkNode | null => {
    if (visited.has(t.id)) return null;
    visited.add(t.id);
    const children: WorkNode[] = [];
    for (const c of tree.children.get(t.id) ?? []) {
      const n = threadNode(c);
      if (n) children.push(n);
    }
    const commands = (t.work?.s ?? 0) + (t.work?.m ?? 0);
    if (!busyItself(t) && !commands && !children.length) return null;
    return { kind: "thread", id: t.id, state: threadState(t), thread: t, children, moreDone: 0 };
  };
  const threads: WorkNode[] = [];
  const quietThreads: WorkNode[] = [];
  for (const c of tree.children.get(threadId) ?? []) {
    const n = threadNode(c);
    if (n) threads.push(n);
    // One that needs the user is under `needsYou`, not here as well.
    else if (!needsYou(c)) quietThreads.push({ kind: "thread", id: c.id, state: threadState(c), thread: c, children: [], moreDone: 0 });
  }
  const newestFirst = (ns: WorkNode[]) => ns.sort((a, b) => finishOf(b) - finishOf(a));
  // The parent's seqs say nothing about a child's, so the child's own read
  // state stands in for "since you last looked".
  const fresh = (n: WorkNode) => n.thread!.attention !== "closed" && unread(n.thread!);
  newestFirst(quietThreads);
  const unreadThreads = quietThreads.filter(fresh);
  const news = unreadThreads.slice(0, NEWS_SHOWN);

  const recent: WorkNode[] = [];
  for (const j of jobs) {
    if (live(j) || placed.has(j.id) || (j.finishedSeq ?? 0) <= lastViewedSeq) continue;
    recent.push({ kind: j.kind as WorkNode["kind"], id: j.id, state: nodeState(j, now, pendingJobIds), job: j, children: [], moreDone: 0 });
  }

  return {
    needsYou: needs,
    threads: byStart(threads),
    finishedThreads: { news, rest: quietThreads.filter((n) => !news.includes(n)), unread: unreadThreads.length },
    agents: roots.filter((n) => n.kind === "agent"),
    commands: roots.filter((n) => n.kind !== "agent"),
    recent: newestFirst(recent),
    historyCount: input.historyCount,
  };
}

/** The first thing still going in the sections, at any depth: the only one,
    for a thread with one thing running beside it. */
export function onlyLive(s: WorkSections): WorkNode | undefined {
  const find = (ns: readonly WorkNode[]): WorkNode | undefined => {
    for (const n of ns) {
      if (n.thread ? busyItself(n.thread) : n.job && live(n.job)) return n;
      const under = find(n.children);
      if (under) return under;
    }
    return undefined;
  };
  return find([...s.threads, ...s.agents, ...s.commands]);
}

/** A finished list as a group shows it: the first DONE_SHOWN, and how many
    more fold into "+N done". */
export function foldDone<T>(items: readonly T[], shown = DONE_SHOWN): { shown: T[]; more: number } {
  return { shown: items.slice(0, shown), more: Math.max(0, items.length - shown) };
}

/** The Work tab's badge: what needs the user, amber; with nothing that does,
    everything running, plain; nothing when only finished work is left. */
export function tabBadge(b: Beside): { count: number; tone: "amber" | "plain" } | null {
  if (b.needsYou) return { count: b.needsYou, tone: "amber" };
  const n = running(b);
  return n ? { count: n, tone: "plain" } : null;
}

/** Jobs by kind, for a history group's label ("3 agents · 2 shells"). */
export function kindCounts(jobs: readonly Job[]): Record<Exclude<JobKind, "inert">, number> {
  const c = { agent: 0, shell: 0, monitor: 0 };
  for (const j of jobs) if (j.kind !== "inert") c[j.kind]++;
  return c;
}
