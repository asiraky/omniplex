import type { ThreadDeltaOp, ThreadMeta } from "~/protocol";
import { byPosition } from "~/threadOrder";

import { shallow } from "./threadStore";

/**
 * Whether two copies of a thread's row say the same thing. Flat but for its
 * work rollup, a small object of counts, compared one level down.
 */
function sameThread(a: ThreadMeta, b: ThreadMeta): boolean {
  if (a === b) return true;
  if (!shallow({ ...a, work: undefined }, { ...b, work: undefined })) return false;
  return a.work === b.work || (!!a.work && !!b.work && shallow(a.work, b.work));
}

/**
 * The thread list a broadcast carries, with every entry that did not change
 * kept as the object the previous list held, and the previous list itself
 * when nothing changed at all.
 *
 * Every entry of a list frame arrives as a new object. The sidebar's rows
 * are memoised on theirs, and a new object for a thread that is exactly as
 * it was would redraw every row for each frame.
 */
export function reuseThreads(prev: ThreadMeta[], next: ThreadMeta[]): ThreadMeta[] {
  const byId = new Map(prev.map((t) => [t.id, t]));
  let changed = prev.length !== next.length;
  const out = next.map((t, i) => {
    const old = byId.get(t.id);
    const kept = old && sameThread(old, t) ? old : t;
    if (kept !== prev[i]) changed = true;
    return kept;
  });
  return changed ? out : prev;
}

/**
 * The list with a threads_delta frame's ops applied in order: an upsert
 * replaces the row with its id or adds it, a remove drops it. Then back into
 * the server's order (position, newest created, id), which an upsert can
 * move a row in. Rows the frame left alone, and upserts that change nothing,
 * keep their objects; the same list when nothing changed at all.
 */
export function applyThreadsDelta(prev: ThreadMeta[], ops: readonly ThreadDeltaOp[]): ThreadMeta[] {
  const byId = new Map(prev.map((t) => [t.id, t]));
  for (const op of ops) {
    if (op.op === "remove") byId.delete(op.id);
    else if (op.op === "upsert" && op.thread?.id) byId.set(op.thread.id, op.thread);
  }
  return reuseThreads(prev, byPosition([...byId.values()]));
}
