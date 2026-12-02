import { useEffect, useState } from "react";

import type { ChildPromptControls } from "~/app/useChildPrompts";
import type { WorkAck } from "~/app/workAcks";
import { failedUnacked, listed, type WorkNode } from "~/lib/work";
import type { Job } from "~/protocol";
import { busy } from "~/threadStatus";

/** Everything the Work view does to the world, handed down from the thread
    view that holds the client, the prompts and the list. */
export interface WorkActions {
  /** A ws command: `stop_job`, `thread_job_output`. */
  command: (name: string, args: unknown) => Promise<any>;
  /** Dismiss failures up to `ack.seq` (lib/work.ts dismissal), on the row at once. */
  ackWork: (threadId: string, ack: WorkAck) => void;
  /** Opens a thread in full, in place of this one. */
  openThread: (id: string) => void;
  /** The MCP interrupt cascade on a delegated thread. */
  interruptChild: (id: string) => void;
  /** The MCP close cascade on a delegated thread. Asked to confirm first. */
  closeChild: (id: string) => void;
  /** Answer an approval in this thread or one under it. */
  resolvePermission: (threadId: string, requestId: string, outcome: string, optionId: string) => void;
  /** Takes the reader to this thread's own question above the composer. */
  answerQuestion: () => void;
  /** The approvals and questions this thread's direct children wait on. */
  childPrompts: ChildPromptControls;
  /** Scrolls the transcript to what started a job of this thread, or a thread
      it delegated. */
  showInChat: (node: WorkNode) => void;
  /** Copies text, with a toast. */
  copy: (text: string, what: string) => void;
}

/** One thing a row's ⋯ offers. */
export interface NodeAction {
  key: "open" | "tail" | "stop" | "copy" | "jump" | "dismiss" | "interrupt" | "close";
  label: string;
  destructive?: boolean;
}

/** A job that is still going. */
export function jobLive(j: Job): boolean {
  return j.status === "running" || j.status === "paused";
}

/**
 * Whether a job of a thread on `harness` can be stopped from here. Pi's
 * harness has no job stop, and the server refuses one ("this harness cannot
 * stop a job"), so Stop is not offered for its jobs at all. An unknown
 * harness (a row not on hand yet) is offered it: the server says if not.
 */
export function stopsJobs(harness: string | undefined): boolean {
  return harness !== "pi";
}

/** Whether a job shows its output rather than its narration. */
export function tails(j: Job): boolean {
  return j.kind === "shell" || (j.kind === "monitor" && !!j.outputFile);
}

/** Whether the chat of `rootId` has a row for what started `node`, as far as
    can be told from here. `ownerId`: the thread a job is of. */
export function shownInChat(node: WorkNode, rootId: string, ownerId: string): boolean {
  if (node.kind === "thread") return node.thread?.parentId === rootId;
  return ownerId === rootId && !!(node.job?.toolCallId || node.job?.parentJobId);
}

/**
 * What a row's ⋯ menu offers, in order, for the thread `rootId` the Work view
 * is for. Show in chat only for that thread's own jobs and the threads it
 * delegated: another thread's transcript is not on screen.
 */
export function nodeActions(
  node: WorkNode,
  ctx: {
    rootId: string;
    ownerId: string;
    workAckSeq: number;
    /** The owning thread's harness (ThreadMeta.harness): whether Stop is offered. */
    harness?: string;
  },
): NodeAction[] {
  const out: NodeAction[] = [];
  if (node.kind === "thread") {
    const t = node.thread!;
    out.push({ key: "open", label: "Open thread" });
    if (busy(t) || (t.work?.a ?? 0) + (t.work?.s ?? 0) + (t.work?.m ?? 0) > 0)
      out.push({ key: "interrupt", label: "Interrupt" });
    if (shownInChat(node, ctx.rootId, ctx.ownerId)) out.push({ key: "jump", label: "Show in chat" });
    if (t.attention !== "closed") out.push({ key: "close", label: "Close…", destructive: true });
    return out;
  }
  const j = node.job!;
  out.push(tails(j) ? { key: "tail", label: "Tail output" } : { key: "open", label: "Open" });
  if (jobLive(j) && stopsJobs(ctx.harness)) out.push({ key: "stop", label: "Stop", destructive: true });
  if (j.kind === "shell") out.push({ key: "copy", label: "Copy command" });
  if (shownInChat(node, ctx.rootId, ctx.ownerId)) out.push({ key: "jump", label: "Show in chat" });
  if (failedUnacked(j, ctx.workAckSeq)) out.push({ key: "dismiss", label: "Dismiss" });
  return out;
}

/** The clock the quiet state and "ago" read, ticking every `ms`. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/** Where the job stands: the snapshot's, overlaid with the latest read's,
    which is fresher while the tail is open. */
export type TailState = Pick<Job, "status" | "exitCode" | "finishedAt" | "lastActivityAt">;

/** What the tail's bar offers (decision 5): a running shell can be stopped
    (when its harness can stop one), copied, followed; an ended one copied,
    dismissed when it failed, and found in the transcript. */
export function tailBar(state: TailState, opts: { failedUnacked: boolean; canJump: boolean; canStop: boolean }) {
  const running = state.status === "running" || state.status === "paused";
  if (running) return [...(opts.canStop ? (["stop"] as const) : []), "copy" as const, "end" as const, "follow" as const];
  return [...(opts.failedUnacked ? (["dismiss"] as const) : []), "copy" as const, ...(opts.canJump ? (["jump"] as const) : [])];
}

/** What "Stop all" stops: every live job of the thread, and every direct
    child thread still going (its cascade takes what is under it). No jobs
    on a harness that cannot stop one. */
export function stopTargets(jobs: readonly Job[], running: readonly WorkNode[], harness: string | undefined) {
  return {
    jobs: stopsJobs(harness) ? jobs.filter((j) => jobLive(j) && listed(j)) : [],
    threads: running
      .filter((n) => n.kind === "thread" && n.thread && (busy(n.thread) || n.state === "running" || n.state === "waiting"))
      .map((n) => n.thread!),
  };
}
