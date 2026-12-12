// Reading back a thread's finished jobs. Only the work panel asks, so this
// stays out of the first load.

import type { WorkHistoryPage, WorkHistoryTurn } from "~/protocol";

/** How many finished jobs a history page asks for. */
export const HISTORY_PAGE = 50;

/**
 * One page of a thread's finished jobs, newest first, grouped by turn:
 * those that finished before `before` (a finishedSeq), or the newest when
 * absent. A turn can straddle two pages (mergeHistory joins it).
 */
export async function fetchWorkHistory(
  threadId: string,
  before?: number,
  signal?: AbortSignal,
  limit = HISTORY_PAGE,
): Promise<WorkHistoryPage> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) q.set("before", String(before));
  const response = await fetch(`/api/threads/${encodeURIComponent(threadId)}/work/history?${q}`, { signal });
  if (!response.ok) throw new Error(`work history failed (${response.status})`);
  const body = (await response.json()) as Partial<WorkHistoryPage>;
  return { turns: body.turns ?? [], ...(body.nextBefore ? { nextBefore: body.nextBefore } : {}) };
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
