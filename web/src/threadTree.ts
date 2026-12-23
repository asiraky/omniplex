/**
 * Threads that delegated to other threads, read off the thread list alone.
 *
 * A child is an ordinary thread whose `parentId` names the thread that
 * delegated it. It has no sidebar row of its own while that parent is in the
 * list: it lives inside the parent, and the parent's row stands for it. A
 * child whose parent has gone is a row like any other, so its work is never
 * out of reach.
 *
 * Everything here is derived from the list the server already sends; nothing
 * asks it for more.
 */

import type { ThreadMeta } from "~/protocol";
import { busy, signalUnread, waitsOnUser } from "~/threadStatus";

export interface ThreadTree {
  byId: Map<string, ThreadMeta>;
  /** Each listed thread's listed children, oldest first. */
  children: Map<string, ThreadMeta[]>;
}

export function threadTree(threads: ThreadMeta[]): ThreadTree {
  const byId = new Map<string, ThreadMeta>();
  for (const t of threads) byId.set(t.id, t);
  const children = new Map<string, ThreadMeta[]>();
  for (const t of threads) {
    const p = t.parentId;
    if (!p || p === t.id || !byId.has(p)) continue;
    const list = children.get(p);
    if (list) list.push(t);
    else children.set(p, [t]);
  }
  for (const list of children.values()) list.sort((a, b) => a.createdAt - b.createdAt);
  return { byId, children };
}

/**
 * The id of the sidebar row that stands for a thread: its topmost listed
 * ancestor, or itself when it has none. A parent chain that loops back on
 * itself has no top, so every thread on or under the loop is its own row
 * rather than hidden under nothing.
 */
export function rowOf(tree: ThreadTree, id: string): string {
  const seen = new Set<string>([id]);
  let at = tree.byId.get(id);
  while (at?.parentId && at.parentId !== at.id) {
    const up = tree.byId.get(at.parentId);
    if (!up) break;
    if (seen.has(up.id)) return id;
    seen.add(up.id);
    at = up;
  }
  return at?.id ?? id;
}

/** The threads that get a sidebar row: every one that is not shown under a
    listed parent. Order is kept. */
export function sidebarThreads(threads: ThreadMeta[], tree = threadTree(threads)): ThreadMeta[] {
  if (tree.children.size === 0) return threads;
  return threads.filter((t) => rowOf(tree, t.id) === t.id);
}

export interface Descendant {
  thread: ThreadMeta;
  /** 0 for a direct child. */
  depth: number;
}

/** Everything a thread delegated, all the way down, each parent before its
    children: a flat list that renders as a tree by indenting on `depth`. */
export function descendants(tree: ThreadTree, id: string): Descendant[] {
  const out: Descendant[] = [];
  const seen = new Set<string>([id]);
  const walk = (parent: string, depth: number) => {
    for (const c of tree.children.get(parent) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push({ thread: c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(id, 0);
  return out;
}

/**
 * The thread stopped on a failure nobody has read: its workspace, or a turn
 * nothing recovered from (`failSeq`, which the server clears once the thread
 * works again). A busy thread has already moved on, and a closed one is a
 * transcript nobody can answer.
 */
export function hasFailed(t: ThreadMeta): boolean {
  if (t.attention === "failed") return true;
  return !busy(t) && t.attention !== "closed" && signalUnread(t, t.failSeq);
}

/**
 * The thread is waiting on a person: a permission request, a question, an
 * explicit `notify` (`askSeq`) until someone reads it, or a failure.
 */
export function needsYou(t: ThreadMeta): boolean {
  return waitsOnUser(t) || hasFailed(t) || signalUnread(t, t.askSeq);
}

/**
 * Which sidebar rows hold the open thread under them. Worked out once per
 * list, so a row is handed a boolean rather than the tree.
 */
export function rowMarks(tree: ThreadTree, activeId: string | null): { childActive: Set<string> } {
  const childActive = new Set<string>();
  if (tree.children.size === 0 || !activeId || !tree.byId.has(activeId)) return { childActive };
  const row = rowOf(tree, activeId);
  if (row !== activeId) childActive.add(row);
  return { childActive };
}

const NOTHING_WAITS: ThreadMeta[] = [];

/**
 * The "needs you" resolver: every thread under `id`, at any depth, that waits
 * on the user, each parent before its children as the Work view lists them.
 * A thread's attention is its own, never raised by a child's, so each one is
 * the thread actually asking: a grandchild's approval names the grandchild,
 * not the child between. The same empty list while nothing waits, so it keeps
 * its identity.
 */
export function needsYouUnder(tree: ThreadTree, id: string | null): ThreadMeta[] {
  if (!id) return NOTHING_WAITS;
  const waiting = descendants(tree, id)
    .map((d) => d.thread)
    .filter(needsYou);
  return waiting.length ? waiting : NOTHING_WAITS;
}

export type ChildStatus =
  | "Working"
  | "Needs approval"
  | "Needs answer"
  | "Needs you"
  | "Failed"
  | "Last turn failed"
  | "Done"
  | "Stopped";

/** A delegated thread's state in a word or two. "Failed" is a failure to look
    at; "Last turn failed" is one already read, a fact about it. */
export function childStatus(t: ThreadMeta): ChildStatus {
  switch (t.attention) {
    case "needs_permission":
      return "Needs approval";
    case "needs_answer":
      return "Needs answer";
    case "working":
    case "background":
      return "Working";
    case "failed":
      return "Failed";
    case "closed":
      return "Stopped";
    default:
      if (hasFailed(t)) return "Failed";
      if (signalUnread(t, t.askSeq)) return "Needs you";
      return t.turnFailed ? "Last turn failed" : "Done";
  }
}
