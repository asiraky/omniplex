/**
 * The approvals and questions a thread's delegated children are waiting on,
 * answered from the parent without opening the child.
 *
 * Which children to ask about comes off the thread list alone: a direct child
 * whose attention says it waits on a permission or an answer. Only those are
 * fetched, one small request each, never a subscription to every child.
 */

import type { PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";
import { waitsOnUser } from "~/threadStatus";
import type { ThreadTree } from "~/threadTree";

/** What one child has pending, as `GET /api/threads/{id}/pending` answers. */
export interface ChildPending {
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
}

/** One child's request to show: an approval, else a question. */
export type ChildPrompt =
  | { child: ThreadMeta; kind: "permission"; request: PendingPermission }
  | { child: ThreadMeta; kind: "question"; request: PendingElicitation };

/** The parent's direct children waiting on an approval or an answer, oldest
    first. Grandchildren are their own parent's business. */
export function waitingChildren(tree: ThreadTree, parentId: string | null): ThreadMeta[] {
  if (!parentId) return [];
  return (tree.children.get(parentId) ?? []).filter(waitsOnUser);
}

/**
 * When a child's pending requests were last worth reading. The list entry
 * moves when the child's attention does, and also when a request is asked
 * or answered without moving it (the server re-sends the list then), which
 * carries a new head seq. Either reads the child again; the list carries
 * both, so this costs nothing to watch.
 */
export function pendingKey(t: ThreadMeta): string {
  return `${t.attention}:${t.headSeq}`;
}

/**
 * One prompt per waiting child, in the children's order: its first approval,
 * else its first question. A child whose requests are not in yet, or turned
 * out to be none, is left out. Cards are proposals rather than questions and
 * never hold a child up, so they are not shown.
 */
export function childPrompts(waiting: ThreadMeta[], loaded: ReadonlyMap<string, ChildPending>): ChildPrompt[] {
  const out: ChildPrompt[] = [];
  for (const child of waiting) {
    const p = loaded.get(child.id);
    if (!p) continue;
    const permission = p.pendingPermissions[0];
    if (permission) {
      out.push({ child, kind: "permission", request: permission });
      continue;
    }
    const question = p.pendingElicitations.find((e) => !e.card);
    if (question) out.push({ child, kind: "question", request: question });
  }
  return out;
}

/** A child's pending requests less one just answered, so the next shows at
    once rather than after the read that confirms it. */
export function withoutRequest(p: ChildPending, requestId: string): ChildPending {
  return {
    pendingPermissions: p.pendingPermissions.filter((r) => r.requestId !== requestId),
    pendingElicitations: p.pendingElicitations.filter((r) => r.requestId !== requestId),
  };
}
