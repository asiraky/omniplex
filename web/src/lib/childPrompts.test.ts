import { describe, expect, it } from "vitest";

import type { PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";
import { threadTree } from "~/threadTree";

import { childPrompts, pendingKey, waitingChildren, withoutRequest, type ChildPending } from "./childPrompts";

const t = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, createdAt: 0, headSeq: 0, ...over }) as ThreadMeta;
const ids = (list: { id: string }[]) => list.map((x) => x.id);

const permission = (requestId: string) => ({ requestId, toolName: "Bash", title: requestId, options: [] }) as unknown as PendingPermission;
const question = (requestId: string) => ({ requestId, prompt: requestId, schema: {} }) as PendingElicitation;
const card = (requestId: string) => ({ ...question(requestId), card: { kind: "add_mcp_server" } }) as unknown as PendingElicitation;
const pending = (p: PendingPermission[] = [], e: PendingElicitation[] = []): ChildPending => ({
  pendingPermissions: p,
  pendingElicitations: e,
});

describe("waitingChildren", () => {
  it("keeps the direct children waiting on a permission or an answer, oldest first", () => {
    const tree = threadTree([
      t("p"),
      t("late", { parentId: "p", createdAt: 3, attention: "needs_answer" }),
      t("early", { parentId: "p", createdAt: 1, attention: "needs_permission" }),
      t("busy", { parentId: "p", createdAt: 2, attention: "working" }),
      t("idle", { parentId: "p", createdAt: 4, attention: "needs_prompt" }),
      t("bare", { parentId: "p", createdAt: 5 }),
    ]);
    expect(ids(waitingChildren(tree, "p"))).toEqual(["early", "late"]);
  });

  it("leaves out a grandchild that waits", () => {
    const tree = threadTree([
      t("p"),
      t("child", { parentId: "p", attention: "working" }),
      t("grandchild", { parentId: "child", attention: "needs_permission" }),
    ]);
    expect(waitingChildren(tree, "p")).toEqual([]);
    expect(ids(waitingChildren(tree, "child"))).toEqual(["grandchild"]);
  });

  it("has nothing for no thread, or a thread with no children", () => {
    const tree = threadTree([t("p"), t("c", { parentId: "p", attention: "needs_answer" })]);
    expect(waitingChildren(tree, null)).toEqual([]);
    expect(waitingChildren(tree, "c")).toEqual([]);
    expect(waitingChildren(tree, "missing")).toEqual([]);
  });
});

describe("pendingKey", () => {
  it("moves with attention and with head seq, and only with those", () => {
    const base = t("c", { attention: "needs_permission", headSeq: 4, title: "a", updatedAt: 1 });
    expect(pendingKey({ ...base, title: "b", updatedAt: 9 })).toBe(pendingKey(base));
    expect(pendingKey({ ...base, headSeq: 5 })).not.toBe(pendingKey(base));
    expect(pendingKey({ ...base, attention: "needs_answer" })).not.toBe(pendingKey(base));
  });
});

describe("childPrompts", () => {
  const a = t("a", { attention: "needs_permission" });
  const b = t("b", { attention: "needs_answer" });

  it("gives one prompt per loaded child, in the children's order", () => {
    const loaded = new Map([
      ["b", pending([], [question("qb")])],
      ["a", pending([permission("pa")])],
    ]);
    const out = childPrompts([a, b], loaded);
    expect(out.map((p) => [p.child.id, p.kind, p.request.requestId])).toEqual([
      ["a", "permission", "pa"],
      ["b", "question", "qb"],
    ]);
  });

  it("shows a child's first approval ahead of its question", () => {
    const loaded = new Map([["a", pending([permission("p1"), permission("p2")], [question("q1")])]]);
    const [only, ...rest] = childPrompts([a], loaded);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ kind: "permission", request: { requestId: "p1" } });
  });

  it("skips cards for the first real question", () => {
    const loaded = new Map([["a", pending([], [card("c1"), question("q1"), question("q2")])]]);
    expect(childPrompts([a], loaded)[0]).toMatchObject({ kind: "question", request: { requestId: "q1" } });
  });

  it("leaves out a child not loaded yet, one with nothing pending, and one with only cards", () => {
    const c = t("c", { attention: "needs_answer" });
    const loaded = new Map([
      ["b", pending()],
      ["c", pending([], [card("c1")])],
    ]);
    expect(childPrompts([a, b, c], loaded)).toEqual([]);
  });

  it("ignores loaded children that are not waiting", () => {
    const loaded = new Map([["gone", pending([permission("p")])]]);
    expect(childPrompts([a], loaded)).toEqual([]);
  });
});

describe("withoutRequest", () => {
  it("drops the answered request from either list and keeps the rest in order", () => {
    const p = pending([permission("p1"), permission("p2")], [question("q1"), question("q2")]);
    expect(withoutRequest(p, "p1")).toEqual(pending([permission("p2")], [question("q1"), question("q2")]));
    expect(withoutRequest(p, "q2")).toEqual(pending([permission("p1"), permission("p2")], [question("q1")]));
  });

  it("changes nothing for an id it does not hold, and leaves the input alone", () => {
    const p = pending([permission("p1")], [question("q1")]);
    const copy = structuredClone(p);
    expect(withoutRequest(p, "nope")).toEqual(copy);
    withoutRequest(p, "p1");
    expect(p).toEqual(copy);
  });
});
