// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialDraft, elicitationDrafts } from "~/lib/elicitationDraft";
import type { ChildPending } from "~/lib/childPrompts";
import type { PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";
import { threadTree, type ThreadTree } from "~/threadTree";

import { useChildPrompts, type ChildResolvers } from "./useChildPrompts";

const t = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, createdAt: 0, headSeq: 1, ...over }) as ThreadMeta;

const permission = (requestId: string) =>
  ({ requestId, toolCallId: requestId, toolName: "Bash", title: requestId, options: [] }) as unknown as PendingPermission;
const question = (requestId: string) => ({ requestId, prompt: requestId, schema: {} }) as PendingElicitation;
const card = (requestId: string) => ({ ...question(requestId), card: { kind: "add_mcp_server" } }) as unknown as PendingElicitation;

/** One `fetch` call, answered when the test says. */
interface Read {
  url: string;
  respond(body: Partial<ChildPending>, status?: number): Promise<void>;
  fail(): Promise<void>;
}

let reads: Read[];
const urls = () => reads.map((r) => r.url);
const url = (id: string) => `/api/threads/${encodeURIComponent(id)}/pending`;

// Lets a response's promise chain (fetch, json, setState) run out inside act.
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

beforeEach(() => {
  reads = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (u: string) =>
        new Promise((resolve, reject) => {
          reads.push({
            url: u,
            respond: (body, status = 200) => {
              resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
              return settle();
            },
            fail: () => {
              reject(new TypeError("network down"));
              return settle();
            },
          });
        }),
    ),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function resolvers() {
  const sent = { permission: deferred(), elicitation: deferred() };
  const r = {
    resolvePermissionIn: vi.fn((): Promise<void> => sent.permission.promise),
    resolveElicitationIn: vi.fn((): Promise<void> => sent.elicitation.promise),
  } satisfies ChildResolvers;
  return { ...r, sent };
}

function mount(threads: ThreadMeta[], parentId: string | null = "p", r: ChildResolvers = resolvers()) {
  return renderHook(({ tree, parentId }) => useChildPrompts(tree, parentId, r), {
    initialProps: { tree: threadTree(threads) as ThreadTree, parentId },
  });
}

const shown = (prompts: { child: ThreadMeta; kind: string; request: { requestId: string } }[]) =>
  prompts.map((p) => `${p.child.id}:${p.kind}:${p.request.requestId}`);

describe("useChildPrompts: what it reads", () => {
  it("reads only the direct children the list says are waiting", () => {
    mount([
      t("p"),
      t("a", { parentId: "p", attention: "needs_permission" }),
      t("b", { parentId: "p", attention: "working" }),
      t("c", { parentId: "p", attention: "needs_answer" }),
      t("d", { parentId: "p", attention: "needs_prompt" }),
      t("g", { parentId: "b", attention: "needs_permission" }),
      t("other", { attention: "needs_answer" }),
    ]);
    expect(urls()).toEqual([url("a"), url("c")]);
  });

  it("reads nothing with no thread open", () => {
    mount([t("p"), t("a", { parentId: "p", attention: "needs_permission" })], null);
    expect(reads).toEqual([]);
  });

  it("escapes the child's id in the path", () => {
    mount([t("p"), t("a/b c", { parentId: "p", attention: "needs_permission" })]);
    expect(urls()).toEqual(["/api/threads/a%2Fb%20c/pending"]);
  });

  it("shows each waiting child's approval, else its first question, skipping cards", async () => {
    const hook = mount([
      t("p"),
      t("a", { parentId: "p", attention: "needs_permission", createdAt: 1 }),
      t("c", { parentId: "p", attention: "needs_answer", createdAt: 2 }),
    ]);
    expect(hook.result.current.prompts).toEqual([]);
    await reads[0].respond({ pendingPermissions: [permission("pa")], pendingElicitations: [question("qa")] });
    await reads[1].respond({ pendingElicitations: [card("card"), question("qc")] });
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:pa", "c:question:qc"]);
  });
});

describe("useChildPrompts: when it reads again", () => {
  const list = (a: Partial<ThreadMeta> = {}, b: Partial<ThreadMeta> = {}) => [
    t("p"),
    t("a", { parentId: "p", attention: "needs_permission", headSeq: 5, createdAt: 1, ...a }),
    t("b", { parentId: "p", attention: "needs_answer", headSeq: 7, createdAt: 2, ...b }),
  ];

  it("does not read again when the list re-renders with equal entries", async () => {
    const hook = mount(list());
    await reads[0].respond({ pendingPermissions: [permission("pa")] });
    await reads[1].respond({ pendingElicitations: [question("qb")] });
    hook.rerender({ tree: threadTree(list({ title: "renamed", updatedAt: 99 })), parentId: "p" });
    hook.rerender({ tree: threadTree(list()), parentId: "p" });
    expect(reads).toHaveLength(2);
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:pa", "b:question:qb"]);
  });

  it("reads just the child whose head seq moved", () => {
    const hook = mount(list());
    hook.rerender({ tree: threadTree(list({ headSeq: 6 })), parentId: "p" });
    expect(urls()).toEqual([url("a"), url("b"), url("a")]);
  });

  it("reads just the child whose attention moved", () => {
    const hook = mount(list());
    hook.rerender({ tree: threadTree(list({}, { attention: "needs_permission" })), parentId: "p" });
    expect(urls()).toEqual([url("a"), url("b"), url("b")]);
  });

  it("drops a child that stops waiting without reading it", async () => {
    const hook = mount(list());
    await reads[0].respond({ pendingPermissions: [permission("pa")] });
    await reads[1].respond({ pendingElicitations: [question("qb")] });
    hook.rerender({ tree: threadTree(list({ attention: "working", headSeq: 6 })), parentId: "p" });
    expect(reads).toHaveLength(2);
    expect(shown(hook.result.current.prompts)).toEqual(["b:question:qb"]);
  });

  it("keeps the newer read when an older one lands after it", async () => {
    const hook = mount(list());
    hook.rerender({ tree: threadTree(list({ headSeq: 6 })), parentId: "p" });
    const [older, , newer] = reads;
    await newer.respond({ pendingPermissions: [permission("new")] });
    await older.respond({ pendingPermissions: [permission("old")] });
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:new"]);
  });

  it("does not undo an older read's failure into a retry once a newer read is out", async () => {
    const hook = mount(list());
    hook.rerender({ tree: threadTree(list({ headSeq: 6 })), parentId: "p" });
    const [older, , newer] = reads;
    await newer.respond({ pendingPermissions: [permission("new")] });
    await older.fail();
    // The newer key is still the one asked: another child moving reads that
    // child alone.
    hook.rerender({ tree: threadTree(list({ headSeq: 6 }, { headSeq: 8 })), parentId: "p" });
    expect(urls()).toEqual([url("a"), url("b"), url("a"), url("b")]);
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:new"]);
  });

  it("after a failed read, asks again on the next move and not before", async () => {
    const hook = mount([t("p"), t("a", { parentId: "p", attention: "needs_permission", headSeq: 5 })]);
    await reads[0].respond({}, 500);
    expect(hook.result.current.prompts).toEqual([]);

    hook.rerender({ tree: threadTree([t("p"), t("a", { parentId: "p", attention: "needs_permission", headSeq: 5 })]), parentId: "p" });
    expect(reads).toHaveLength(1);

    hook.rerender({ tree: threadTree([t("p"), t("a", { parentId: "p", attention: "needs_permission", headSeq: 6 })]), parentId: "p" });
    expect(reads).toHaveLength(2);
    await reads[1].respond({ pendingPermissions: [permission("pa")] });
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:pa"]);
  });

  it("treats a network error like a failed response", async () => {
    const hook = mount([t("p"), t("a", { parentId: "p", attention: "needs_answer", headSeq: 5 })]);
    await reads[0].fail();
    expect(hook.result.current.prompts).toEqual([]);
    hook.rerender({ tree: threadTree([t("p"), t("a", { parentId: "p", attention: "needs_answer", headSeq: 6 })]), parentId: "p" });
    expect(reads).toHaveLength(2);
  });

  it("forgets drafts for a child's questions that are no longer pending", async () => {
    const props = { q: { type: "string" } };
    elicitationDrafts.set("a", "stale", initialDraft(props));
    elicitationDrafts.set("a", "live", initialDraft(props));
    mount([t("p"), t("a", { parentId: "p", attention: "needs_answer" })]);
    await reads[0].respond({ pendingElicitations: [question("live")] });
    expect(elicitationDrafts.get("stale")).toBeUndefined();
    expect(elicitationDrafts.get("live")).toBeDefined();
  });

  // A child answered from its own view stops waiting, then asks something
  // new. Until the new read lands the parent should not offer the request
  // that was already answered: answering it again goes to a request the
  // child no longer holds.
  it("does not show a request from an earlier wait while the new one is read", async () => {
    const hook = mount(list());
    await reads[0].respond({ pendingPermissions: [permission("answered-elsewhere")] });
    hook.rerender({ tree: threadTree(list({ attention: "working", headSeq: 6 })), parentId: "p" });
    hook.rerender({ tree: threadTree(list({ attention: "needs_permission", headSeq: 9 })), parentId: "p" });
    expect(urls()).toEqual([url("a"), url("b"), url("a")]);
    expect(shown(hook.result.current.prompts)).not.toContain("a:permission:answered-elsewhere");
  });
});

describe("useChildPrompts: answering", () => {
  it("takes an approval off at once, sends it to the child, and reads the child once it lands", async () => {
    const r = resolvers();
    const hook = mount([t("p"), t("a", { parentId: "p", attention: "needs_permission" })], "p", r);
    await reads[0].respond({ pendingPermissions: [permission("p1"), permission("p2")] });
    const prompt = hook.result.current.prompts[0];

    act(() => hook.result.current.resolvePermission(prompt, "allow_once", "yes"));
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:p2"]);
    expect(r.resolvePermissionIn).toHaveBeenCalledWith("a", "p1", "allow_once", "yes");
    expect(reads).toHaveLength(1);

    r.sent.permission.resolve();
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(reads[1].url).toBe(url("a"));
    await reads[1].respond({ pendingElicitations: [question("q1")] });
    expect(shown(hook.result.current.prompts)).toEqual(["a:question:q1"]);
  });

  it("sends a question's answer to the child and reads it again", async () => {
    const r = resolvers();
    const hook = mount([t("p"), t("a", { parentId: "p", attention: "needs_answer" })], "p", r);
    await reads[0].respond({ pendingElicitations: [question("q1")] });
    const prompt = hook.result.current.prompts[0];

    act(() => hook.result.current.resolveElicitation(prompt, "accept", { name: "Ada" }));
    expect(hook.result.current.prompts).toEqual([]);
    expect(r.resolveElicitationIn).toHaveBeenCalledWith("a", "q1", "accept", { name: "Ada" });

    r.sent.elicitation.resolve();
    await waitFor(() => expect(reads).toHaveLength(2));
    await reads[1].respond({ pendingElicitations: [] });
    expect(hook.result.current.prompts).toEqual([]);
  });

  it("brings an answer back if the read after it says it is still pending", async () => {
    const r = resolvers();
    const hook = mount([t("p"), t("a", { parentId: "p", attention: "needs_permission" })], "p", r);
    await reads[0].respond({ pendingPermissions: [permission("p1")] });
    act(() => hook.result.current.resolvePermission(hook.result.current.prompts[0], "allow_once", "yes"));
    expect(hook.result.current.prompts).toEqual([]);

    r.sent.permission.resolve();
    await waitFor(() => expect(reads).toHaveLength(2));
    await reads[1].respond({ pendingPermissions: [permission("p1")] });
    expect(shown(hook.result.current.prompts)).toEqual(["a:permission:p1"]);
  });

  it("leaves other children's prompts alone", async () => {
    const r = resolvers();
    const hook = mount(
      [
        t("p"),
        t("a", { parentId: "p", attention: "needs_permission", createdAt: 1 }),
        t("b", { parentId: "p", attention: "needs_permission", createdAt: 2 }),
      ],
      "p",
      r,
    );
    await reads[0].respond({ pendingPermissions: [permission("pa")] });
    await reads[1].respond({ pendingPermissions: [permission("pb")] });
    act(() => hook.result.current.resolvePermission(hook.result.current.prompts[0], "allow_once", "yes"));
    expect(shown(hook.result.current.prompts)).toEqual(["b:permission:pb"]);
    r.sent.permission.resolve();
    await waitFor(() => expect(reads).toHaveLength(3));
    expect(reads[2].url).toBe(url("a"));
  });
});
