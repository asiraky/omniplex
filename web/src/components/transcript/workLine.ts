// What a transcript work row says: a background shell or monitor, or a thread
// the turn delegated, as a name, a line under it and a dot. Live, the line is
// what the work is doing; ended, it settles to how it went ("failed · exit 1 ·
// 2m 10s", "passed · 18s", "done"), which is what the transcript keeps for
// good. Pure, so the copy and the ordering are tested without rendering.

import { createContext } from "react";

import { jobState } from "~/lib/work";
import type { Item, Job, ThreadMeta } from "~/protocol";
import { formatDuration } from "~/rows";
import { busy } from "~/threadStatus";
import { descendants, needsYou, waitsOnUser, type ThreadTree } from "~/threadTree";

/** The dot a row shows. Running shells and monitors are `watching`: a steady
    grey dot, never a reason to wait. */
export type WorkDot = "running" | "watching" | "quiet" | "waiting" | "failed" | "done" | "stopped";

export interface WorkLine {
  /** Line one: the command, the monitor, the thread's title. */
  name: string;
  /** Line two: what it is doing, or how it ended. */
  detail: string;
  dot: WorkDot;
  /** When it started, for a clock that runs while it does. */
  since?: number;
  /** How long it ran, once it ended and both ends are known. */
  ranFor?: number;
}

/** The thread list as a tree, for the delegate card to find the threads its
    calls started. Absent where nothing provides it: the rows then say what
    the calls alone know. */
export const ThreadTreeContext = createContext<ThreadTree | null>(null);

const NO_PENDING: ReadonlySet<string> = new Set();

function inputField(item: Item, key: string): string | undefined {
  const v = (item.input as Record<string, unknown> | undefined)?.[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

const firstLine = (s: string) => s.split("\n", 1)[0].trim();

function resultText(item: Item): string {
  return (item.content ?? [])
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text!)
    .join("\n");
}

/** What a call that has no work to show for it yet says, from its own status. */
function callOnly(item: Item): Pick<WorkLine, "detail" | "dot"> {
  if (item.approval === "pending") return { detail: "waiting on you", dot: "waiting" };
  switch (item.status) {
    case "pending":
    case "in_progress":
      return { detail: "starting…", dot: "running" };
    case "failed": {
      const why = firstLine(resultText(item));
      return { detail: why ? `failed to start · ${why}` : "failed to start", dot: "failed" };
    }
    case "declined":
      return { detail: "declined", dot: "stopped" };
    case "cancelled":
      return { detail: "cancelled", dot: "stopped" };
    default:
      return { detail: "started in the background", dot: "stopped" };
  }
}

/** A short clock for the time column: "18s", "2m", "1h". */
export function shortDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h`;
}

/**
 * A background shell or monitor at `now` (unix ms), from its job when the
 * thread holds it, else from the call that started it.
 */
export function shellLine(item: Item, job: Job | undefined, kind: "shell" | "monitor", now: number): WorkLine {
  const name =
    kind === "shell"
      ? item.title || job?.name || "shell"
      : job?.name || inputField(item, "description") || inputField(item, "command") || "monitor";
  if (!job) return { name, ...callOnly(item) };
  const ranFor =
    job.startedAt !== undefined && job.finishedAt !== undefined && job.finishedAt >= job.startedAt
      ? job.finishedAt - job.startedAt
      : undefined;
  const took = ranFor !== undefined ? ` · ${formatDuration(ranFor)}` : "";
  const line = (detail: string, dot: WorkDot): WorkLine => ({ name, detail, dot, ranFor });
  switch (jobState(job, now, NO_PENDING)) {
    case "running":
      return { name, detail: job.activity || (kind === "monitor" ? "watching" : "running"), dot: "watching", since: job.startedAt };
    case "quiet":
      return {
        name,
        detail: `quiet ${shortDuration(now - (job.lastActivityAt ?? job.startedAt ?? now))}`,
        dot: "quiet",
        since: job.startedAt,
      };
    case "waiting":
      return { name, detail: "waiting on you", dot: "waiting", since: job.startedAt };
    case "done":
      return line(`${kind === "shell" ? "passed" : "done"}${took}`, "done");
    case "failed":
      return line(`failed${job.exitCode !== undefined ? ` · exit ${job.exitCode}` : ""}${took}`, "failed");
    case "stopped":
      return line(`stopped${took}`, "stopped");
    case "interrupted":
      return line("interrupted by restart", "stopped");
  }
}

/** The thread a delegate_task call started, read off its result: "Started
    delegated thread <id> …". */
export function delegatedId(item: Item): string | undefined {
  return /Started delegated thread ([\w-]+)/.exec(resultText(item))?.[1];
}

export interface DelegateLine extends WorkLine {
  /** The child thread, once the call has named it. */
  threadId?: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A delegate_task call's child thread, from the thread list when it holds
 * it. Running covers a child that is itself idle but still waits on threads
 * it delegated, the same rule the sidebar ring follows.
 */
export function delegateLine(item: Item, tree: ThreadTree | null): DelegateLine {
  const threadId = delegatedId(item);
  const t = threadId ? tree?.byId.get(threadId) : undefined;
  const name = t?.title || inputField(item, "title") || "delegated thread";
  if (!threadId) return { name, ...callOnly(item) };
  if (!t) return { name, threadId, detail: "started", dot: "stopped" };
  return { name, threadId, ...childState(t, tree!) };
}

function childState(t: ThreadMeta, tree: ThreadTree): Pick<WorkLine, "detail" | "dot" | "since"> {
  if (waitsOnUser(t))
    return {
      detail: t.attention === "needs_permission" ? "needs approval" : "needs an answer",
      dot: "waiting",
      since: t.createdAt,
    };
  if (needsYou(t)) return { detail: t.attention === "failed" ? "workspace failed" : "failed", dot: "failed" };
  if (t.attention === "closed") return { detail: "closed", dot: "stopped" };
  if (busy(t) || (t.work?.a ?? 0) > 0) return { detail: "working", dot: "running", since: t.createdAt };
  const under = descendants(tree, t.id).filter(({ thread }) => busy(thread) || (thread.work?.a ?? 0) > 0).length;
  if (under > 0 || (t.awaiting ?? 0) > 0)
    return {
      detail: `waiting on ${plural(Math.max(under, t.awaiting ?? 0), "thread", "threads")}`,
      dot: "running",
      since: t.createdAt,
    };
  return { detail: "done", dot: "done" };
}

/** Worst first: what needs the user, what broke, what still runs, what ended. */
const RANK: Record<WorkDot, number> = { waiting: 0, failed: 1, quiet: 2, running: 3, watching: 3, done: 4, stopped: 5 };

/** Rows sorted worst first, ties kept in the order the calls were made. */
export function worstFirst<T extends { dot: WorkDot }>(rows: readonly T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => RANK[a.r.dot] - RANK[b.r.dot] || a.i - b.i)
    .map(({ r }) => r);
}

const WORD: Record<WorkDot, string> = {
  waiting: "needs you",
  failed: "failed",
  quiet: "quiet",
  running: "running",
  watching: "running",
  done: "done",
  stopped: "stopped",
};

/** "+3 more · 2 running, 1 done": the rows a fold stands for, worst first. */
export function moreLabel(hidden: readonly { dot: WorkDot }[]): string {
  const counts = new Map<string, number>();
  for (const r of worstFirst(hidden)) counts.set(WORD[r.dot], (counts.get(WORD[r.dot]) ?? 0) + 1);
  const parts = [...counts].map(([word, n]) => `${n} ${n > 1 && word === "needs you" ? "need you" : word}`);
  return `+${hidden.length} more · ${parts.join(", ")}`;
}
