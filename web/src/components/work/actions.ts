import { useEffect, useState } from "react";

import type { ChildPromptControls } from "~/app/useChildPrompts";
import { listed, type WorkNode } from "~/lib/work";
import type { Job, ScheduledPrompt } from "~/protocol";
import { busy } from "~/threadStatus";

export type ScheduleAction = "send_schedule" | "cancel_schedule";

/** Everything the Work view does to the world, handed down from the thread
    view that holds the client, the prompts and the list. */
export interface WorkActions {
  /** A ws command: `stop_job`, `thread_job_output`. */
  command: (name: string, args: unknown) => Promise<any>;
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
  /** Opens the schedule editor on one of this thread's. */
  editSchedule: (p: ScheduledPrompt) => void;
  /** Sends a schedule now, or cancels it. Rejects when that did not work. */
  runSchedule: (action: ScheduleAction, p: ScheduledPrompt) => Promise<void>;
  /** Copies text, with a toast. */
  copy: (text: string, what: string) => void;
}

/** One thing a row's ⋯ offers. */
export interface NodeAction {
  key: "open" | "tail" | "stop" | "copy" | "jump" | "interrupt" | "close";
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

/** Whether the chat of `threadId` has a row for what started `node`, one of
    its jobs or a thread under it, as far as can be told from here. */
export function shownInChat(node: WorkNode, threadId: string): boolean {
  if (node.kind === "thread") return node.thread?.parentId === threadId;
  return !!(node.job?.toolCallId || node.job?.parentJobId);
}

/**
 * What a row's ⋯ menu offers, in order, in the Work view of `threadId`: its
 * own jobs and the threads under it. `harness` is that thread's, for whether
 * Stop is offered.
 */
export function nodeActions(node: WorkNode, threadId: string, harness?: string): NodeAction[] {
  const out: NodeAction[] = [];
  if (node.kind === "thread") {
    const t = node.thread!;
    out.push({ key: "open", label: "Open thread" });
    if (busy(t) || (t.work?.a ?? 0) + (t.work?.s ?? 0) + (t.work?.m ?? 0) > 0)
      out.push({ key: "interrupt", label: "Interrupt" });
    if (shownInChat(node, threadId)) out.push({ key: "jump", label: "Show in chat" });
    if (t.attention !== "closed") out.push({ key: "close", label: "Close…", destructive: true });
    return out;
  }
  const j = node.job!;
  out.push(tails(j) ? { key: "tail", label: "Tail output" } : { key: "open", label: "Open" });
  if (jobLive(j) && stopsJobs(harness)) out.push({ key: "stop", label: "Stop", destructive: true });
  if (j.kind === "shell") out.push({ key: "copy", label: "Copy command" });
  if (shownInChat(node, threadId)) out.push({ key: "jump", label: "Show in chat" });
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
    (when its harness can stop one), copied, followed; an ended one, failed
    or not, copied and found in the transcript. */
export function tailBar(state: TailState, opts: { canJump: boolean; canStop: boolean }) {
  const running = state.status === "running" || state.status === "paused";
  if (running) return [...(opts.canStop ? (["stop"] as const) : []), "copy" as const, "end" as const, "follow" as const];
  return ["copy" as const, ...(opts.canJump ? (["jump"] as const) : [])];
}

/** What "Stop all" stops: every live job of the thread, and every direct
    child thread still going (its cascade takes what is under it). No jobs
    on a harness that cannot stop one. */
export function stopTargets(jobs: readonly Job[], threads: readonly WorkNode[], harness: string | undefined) {
  return {
    jobs: stopsJobs(harness) ? jobs.filter((j) => jobLive(j) && listed(j)) : [],
    threads: threads.filter((n) => busy(n.thread!) || n.state === "running" || n.state === "waiting").map((n) => n.thread!),
  };
}
