/**
 * What a sidebar row shows of the work under its thread: the subtree's
 * rollup chips, whether the busy ring spins, and the delegated children worth
 * listing under its disclosure. Worked out once per list, and kept by
 * identity while nothing about a row changed, so its memoised row skips the
 * render.
 */

import { useEffect, useMemo, useRef } from "react";

import { ringBusy, threadRollup, type WorkRollup } from "~/lib/work";
import type { ThreadMeta } from "~/protocol";
import { hasFailed, needsYou, needsYouUnder, rowOf, type ThreadTree } from "~/threadTree";

/** A listed child's state, as its dot draws it: the worst of its own and
    everything under it. Done children are not listed. */
export type ChildState = "waiting" | "failed" | "running" | "watching";

const RANK: Record<ChildState, number> = { waiting: 0, failed: 1, running: 2, watching: 3 };

export interface ChildEntry {
  thread: ThreadMeta;
  state: ChildState;
  /** The child's own subtree, for its chips. */
  rollup: WorkRollup;
}

export interface RowWork {
  /** The row's thread and everything it delegated, at any depth. */
  rollup: WorkRollup;
  /** The busy ring: its own turn, a subagent, or a thread under it busy by
      the same rule. Never shells or monitors. */
  ring: boolean;
  /** Direct children that are live, waiting or failed, worst first. */
  kids: ChildEntry[];
  /** Direct children with nothing going on: "+N done". */
  done: number;
}

export const NO_ROW_WORK: RowWork = Object.freeze({
  rollup: Object.freeze({ running: 0, watching: 0, needsYou: 0 }),
  ring: false,
  kids: Object.freeze([]) as unknown as ChildEntry[],
  done: 0,
});

function childState(tree: ThreadTree, c: ThreadMeta, r: WorkRollup): ChildState | null {
  // The rollup is of what is under the child, so its own state is asked apart.
  const asking = [...needsYouUnder(tree, c.id), ...(needsYou(c) ? [c] : [])];
  // Red only when a failure is all it needs you for, wherever under it.
  if (asking.length > 0) return asking.every(hasFailed) ? "failed" : "waiting";
  if (r.needsYou > 0) return "waiting";
  if (r.running > 0 || ringBusy(tree, c.id)) return "running";
  if (r.watching > 0) return "watching";
  return null;
}

export function rowWork(tree: ThreadTree, id: string): RowWork {
  const rollup = threadRollup(tree, id);
  const ring = ringBusy(tree, id);
  const kids: ChildEntry[] = [];
  let done = 0;
  for (const c of tree.children.get(id) ?? []) {
    const r = threadRollup(tree, c.id);
    const state = childState(tree, c, r);
    if (state) kids.push({ thread: c, state, rollup: r });
    else done++;
  }
  // Stable: children already come oldest first.
  kids.sort((a, b) => RANK[a.state] - RANK[b.state]);
  const idle =
    !ring && kids.length === 0 && done === 0 && sameRollup(rollup, NO_ROW_WORK.rollup);
  return idle ? NO_ROW_WORK : { rollup, ring, kids, done };
}

function sameRollup(a: WorkRollup, b: WorkRollup) {
  return a.running === b.running && a.watching === b.watching && a.needsYou === b.needsYou;
}

function sameRowWork(a: RowWork, b: RowWork) {
  if (a === b) return true;
  if (a.ring !== b.ring || a.done !== b.done || !sameRollup(a.rollup, b.rollup)) return false;
  if (a.kids.length !== b.kids.length) return false;
  return a.kids.every((k, i) => {
    const o = b.kids[i];
    // The list keeps an unchanged thread's object, so identity is enough.
    return k.thread === o.thread && k.state === o.state && sameRollup(k.rollup, o.rollup);
  });
}

/**
 * Every row's work, by the row's thread id. A row whose work came out the
 * same as last time gets last time's object back.
 */
export function useRowWork(tree: ThreadTree): Map<string, RowWork> {
  const prev = useRef(new Map<string, RowWork>());
  const work = useMemo(() => {
    const next = new Map<string, RowWork>();
    for (const t of tree.byId.values()) {
      if (rowOf(tree, t.id) !== t.id) continue;
      const w = rowWork(tree, t.id);
      const old = prev.current.get(t.id);
      next.set(t.id, old && sameRowWork(old, w) ? old : w);
    }
    return next;
  }, [tree]);
  useEffect(() => {
    prev.current = work;
  }, [work]);
  return work;
}
