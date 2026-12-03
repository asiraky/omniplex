// What one piece of work is called and what it says it is doing, for the strip
// above the composer and the Work panel alike. Apart from format.ts, which the
// first load does not need.

import { jobLabel } from "~/lib/jobs";
import type { LiveRow, WorkNode } from "~/lib/work";
import type { Job } from "~/protocol";
import { childStatus } from "~/threadTree";

export function nodeTitle(n: WorkNode): string {
  if (n.thread) return n.thread.title || "Untitled";
  return n.job ? jobLabel(n.job) : n.id;
}

/** "34m" from milliseconds, for quiet and ago. */
function minutes(ms: number): string {
  const m = Math.max(1, Math.floor(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** A row's second line (design 2.10), and its tone. */
export function nodeLine(n: WorkNode, now: number): { text: string; tone?: "warn" | "fail" } {
  if (n.kind === "thread") {
    const t = n.thread!;
    const status = childStatus(t);
    if (n.state === "waiting") return { text: `needs you · ${status.toLowerCase()}`, tone: "warn" };
    if (n.state === "failed") return { text: "failed", tone: "fail" };
    if (n.state === "running") return { text: "working" };
    const live = n.rollup ? n.rollup.running + n.rollup.watching : 0;
    return { text: live ? `${status.toLowerCase()} · ${live} still running` : status.toLowerCase() };
  }
  const j = n.job!;
  switch (n.state) {
    case "waiting":
      return { text: "waiting on you", tone: "warn" };
    case "quiet":
      return { text: `quiet ${minutes(now - (j.lastActivityAt ?? j.startedAt ?? now))}`, tone: "warn" };
    case "failed":
      // Only a subagent fails (nodeState).
      return { text: lastLine(j.error) || "failed", tone: "fail" };
    case "done":
      return { text: j.exitCode !== undefined ? `passed · exit ${j.exitCode}` : lastLine(j.activity) || "done" };
    case "stopped":
      // A failed shell or monitor (nodeState): how it ended, muted.
      return { text: j.status === "failed" ? howItEnded(j) : "stopped" };
    case "interrupted":
      return { text: lastLine(j.error) ? `interrupted · ${lastLine(j.error)}` : "interrupted" };
    default:
      return { text: lastLine(j.activity) || (j.kind === "agent" ? "working…" : "running") };
  }
}

/** A strip row's activity: the node's own line, or, for a thread whose state
    comes from the work under it, what that work is. A waiting thread says only
    what it waits on: one line has no room for "needs you" as well as the dot. */
export function rowLine({ node, state }: LiveRow, now: number): ReturnType<typeof nodeLine> {
  const r = node.rollup;
  if (node.thread && node.state === "waiting") return { text: childStatus(node.thread).toLowerCase(), tone: "warn" };
  if (!r || state === node.state) return nodeLine(node, now);
  if (state === "waiting") return { text: `${r.needsYou} under it ${r.needsYou === 1 ? "needs" : "need"} you`, tone: "warn" };
  if (state === "failed") return { text: `${r.failed} failed under it`, tone: "fail" };
  return { text: `${r.running + r.watching} still running` };
}

/** When a row's clock started. */
export function rowSince({ node }: LiveRow): number | undefined {
  return node.job?.startedAt ?? node.thread?.createdAt;
}

/** "exit 144 · <its last error line>", or as much of it as the job says. */
function howItEnded(j: Job): string {
  return [j.exitCode !== undefined ? `exit ${j.exitCode}` : "", lastLine(j.error)].filter(Boolean).join(" · ") || "ended";
}

function lastLine(s: string | undefined): string {
  if (!s) return "";
  const lines = s.trim().split("\n");
  return lines[lines.length - 1] ?? "";
}
