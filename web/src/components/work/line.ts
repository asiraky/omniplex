// What one piece of work is called and what it says it is doing, for the bar
// above the composer and the Work view alike. Apart from format.ts, which the
// first load does not need.

import { jobLabel } from "~/lib/jobs";
import type { WorkNode } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";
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

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "2 agents", "1 command": what a thread runs beside its own conversation. */
function ownWork(t: ThreadMeta): string[] {
  const agents = t.work?.a ?? 0;
  const commands = (t.work?.s ?? 0) + (t.work?.m ?? 0);
  return [agents ? plural(agents, "agent") : "", commands ? plural(commands, "command") : ""].filter(Boolean);
}

/** A row's second line and its tone. */
export function nodeLine(n: WorkNode, now: number): { text: string; tone?: "warn" | "fail" } {
  if (n.kind === "thread") {
    const t = n.thread!;
    const status = childStatus(t);
    // With what it runs for itself; the threads under it have rows of their own.
    const text = [status.toLowerCase(), ...ownWork(t)].join(" · ");
    return { text, tone: n.state === "waiting" ? "warn" : n.state === "failed" ? "fail" : undefined };
  }
  const j = n.job!;
  switch (n.state) {
    case "waiting":
      return { text: "waiting on you", tone: "warn" };
    case "quiet":
      return { text: `quiet ${minutes(now - (j.lastActivityAt ?? j.startedAt ?? now))}`, tone: "warn" };
    case "done":
      return { text: j.exitCode !== undefined ? `passed · exit ${j.exitCode}` : doing(j) || "done" };
    case "stopped":
      // A failed job too (nodeState): how it ended, muted.
      return { text: j.status === "failed" ? howItEnded(j) : "stopped" };
    case "interrupted":
      return { text: lastLine(j.error) ? `interrupted · ${lastLine(j.error)}` : "interrupted" };
    default:
      return { text: doing(j) || (j.kind === "agent" ? "working…" : "running") };
  }
}

/** "exit 144 · <its last error line>", or as much of it as the job says. */
function howItEnded(j: Job): string {
  return [j.exitCode !== undefined ? `exit ${j.exitCode}` : "", lastLine(j.error)].filter(Boolean).join(" · ") || "failed";
}

/** What it last said, unless that is the title again: some shells report their
    own command as what they are doing. */
function doing(j: Job): string {
  const line = lastLine(j.activity);
  return line === jobLabel(j) ? "" : line;
}

function lastLine(s: string | undefined): string {
  if (!s) return "";
  const lines = s.trim().split("\n");
  return lines[lines.length - 1] ?? "";
}
