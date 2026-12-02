import { fmtTokens } from "~/lib/format";
import type { WorkNode, WorkRollup } from "~/lib/work";
import type { Job } from "~/protocol";
import { formatDuration } from "~/rows";

export { nodeLine, nodeTitle } from "./line";

/**
 * A thread row's rollup less what its own line already says, so a phone's
 * line 2 does not read "1 needs you · needs you".
 */
export function beyondItself(n: WorkNode, r: WorkRollup): WorkRollup {
  if (n.kind !== "thread" || n.state !== "waiting") return r;
  return { ...r, needsYou: Math.max(0, r.needsYou - 1) };
}

/** A finished duration as text, for a phone's line 2. */
export function ranFor(n: WorkNode): string {
  const j = n.job;
  if (!j?.startedAt || !j.finishedAt) return "";
  return formatDuration(j.finishedAt - j.startedAt);
}

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "4 threads · 2 agents · 3 shells · 1 monitor": what is live in the tree. */
export function liveTotals(nodes: readonly WorkNode[]): string {
  const c = { thread: 0, agent: 0, shell: 0, monitor: 0 };
  const walk = (ns: readonly WorkNode[]) => {
    for (const n of ns) {
      if (n.state === "running" || n.state === "quiet" || n.state === "waiting") c[n.kind]++;
      walk(n.children);
    }
  };
  walk(nodes);
  const parts = [
    c.thread && plural(c.thread, "thread"),
    c.agent && plural(c.agent, "agent"),
    c.shell && plural(c.shell, "shell"),
    c.monitor && plural(c.monitor, "monitor"),
  ].filter(Boolean);
  return parts.join(" · ");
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
