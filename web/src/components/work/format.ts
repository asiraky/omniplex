import { fmtTokens } from "~/lib/format";
import type { WorkNode } from "~/lib/work";
import type { Job } from "~/protocol";
import { formatDuration } from "~/rows";

/** A finished duration as text, for a phone's line 2. */
export function ranFor(n: WorkNode): string {
  const j = n.job;
  if (!j?.startedAt || !j.finishedAt) return "";
  return formatDuration(j.finishedAt - j.startedAt);
}

/** How many of `kinds` are still going in a tree, at any depth. */
export function liveCount(nodes: readonly WorkNode[], ...kinds: WorkNode["kind"][]): number {
  let n = 0;
  for (const node of nodes) {
    if (kinds.includes(node.kind) && (node.state === "running" || node.state === "quiet" || node.state === "waiting")) n++;
    n += liveCount(node.children, ...kinds);
  }
  return n;
}

/** What the jobs on hand have spent, in tokens and dollars: "412k tok · $1.20".
    A floor, and says so, when some of the thread's jobs are not on hand. */
export function spentText(jobs: readonly Job[], partial: boolean): string {
  let tokens = 0;
  let cost = 0;
  for (const j of jobs) {
    tokens += j.usage?.totalTokens ?? 0;
    cost += j.usage?.cost ?? 0;
  }
  const parts = [tokens ? `${fmtTokens(tokens)} tok` : "", cost ? (cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`) : ""];
  const text = parts.filter(Boolean).join(" · ");
  return text && partial ? `≥ ${text}` : text;
}
