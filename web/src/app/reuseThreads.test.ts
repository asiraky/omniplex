import { describe, expect, it } from "vitest";

import type { ThreadMeta } from "~/protocol";

import { applyThreadsDelta, reuseThreads } from "./reuseThreads";

// What a broadcast carries: every entry decoded afresh, so equal is never the
// same object.
const meta = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, phase: "idle", headSeq: 1, position: 1, ...over }) as ThreadMeta;

describe("reuseThreads", () => {
  it("keeps the previous list when nothing in it changed", () => {
    const prev = [meta("a"), meta("b")];
    expect(reuseThreads(prev, [meta("a"), meta("b")])).toBe(prev);
  });

  it("keeps each unchanged thread's object and takes the changed one", () => {
    const prev = [meta("a"), meta("b"), meta("c")];
    const moved = meta("b", { headSeq: 2 });
    const next = reuseThreads(prev, [meta("a"), moved, meta("c")]);

    expect(next).not.toBe(prev);
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).toBe(moved);
    expect(next[2]).toBe(prev[2]);
  });

  it("reads a reorder as a change, keeping the objects", () => {
    const prev = [meta("a"), meta("b")];
    const next = reuseThreads(prev, [meta("b"), meta("a")]);

    expect(next).not.toBe(prev);
    expect(next).toEqual([prev[1], prev[0]]);
    expect(next[0]).toBe(prev[1]);
  });

  it("reads a thread added or gone as a change", () => {
    const prev = [meta("a"), meta("b")];

    const added = reuseThreads(prev, [meta("a"), meta("b"), meta("c")]);
    expect(added).toHaveLength(3);
    expect(added[0]).toBe(prev[0]);

    const gone = reuseThreads(prev, [meta("a")]);
    expect(gone).not.toBe(prev);
    expect(gone).toEqual([prev[0]]);
  });

  it("reads a field appearing as a change", () => {
    const prev = [meta("a")];
    const next = reuseThreads(prev, [meta("a", { pinned: true })]);
    expect(next[0]).not.toBe(prev[0]);
    expect(next[0].pinned).toBe(true);
  });
});

describe("reuseThreads with a work rollup", () => {
  it("keeps a thread whose rollup arrived as an equal new object", () => {
    const prev = [meta("a", { work: { a: 1, s: 2 } })];
    expect(reuseThreads(prev, [meta("a", { work: { a: 1, s: 2 } })])).toBe(prev);
  });

  it("reads a rollup count changing, appearing or going as a change", () => {
    const prev = [meta("a", { work: { a: 1 } })];
    expect(reuseThreads(prev, [meta("a", { work: { a: 2 } })])[0].work).toEqual({ a: 2 });
    expect(reuseThreads(prev, [meta("a", { work: { a: 1, f: 1 } })])[0].work).toEqual({ a: 1, f: 1 });
    expect(reuseThreads(prev, [meta("a")])[0].work).toBeUndefined();
    expect(reuseThreads([meta("a")], [meta("a", { work: { w: 1 } })])[0].work).toEqual({ w: 1 });
  });
});

describe("applyThreadsDelta", () => {
  const upsert = (thread: ThreadMeta) => ({ op: "upsert" as const, thread });
  const remove = (id: string) => ({ op: "remove" as const, id });

  it("replaces a changed row in place, keeping every other row's object", () => {
    const prev = [meta("a", { position: 1 }), meta("b", { position: 2 }), meta("c", { position: 3 })];
    const changed = meta("b", { position: 2, title: "renamed" });
    const next = applyThreadsDelta(prev, [upsert(changed)]);
    expect(next.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(next[0]).toBe(prev[0]);
    expect(next[1]).toBe(changed);
    expect(next[2]).toBe(prev[2]);
  });

  it("hands back the same list for an upsert that changes nothing", () => {
    const prev = [meta("a", { work: { a: 1 } }), meta("b", { position: 2 })];
    expect(applyThreadsDelta(prev, [upsert(meta("a", { work: { a: 1 } }))])).toBe(prev);
  });

  it("adds a new row where the server's order puts it", () => {
    const prev = [meta("a", { position: 1, createdAt: 1 }), meta("b", { position: 2, createdAt: 1 })];
    // Same position as a, created later: newest first.
    const next = applyThreadsDelta(prev, [upsert(meta("n", { position: 1, createdAt: 5 }))]);
    expect(next.map((t) => t.id)).toEqual(["n", "a", "b"]);
  });

  it("re-sorts a row an upsert moved, and breaks ties by id descending", () => {
    const prev = [meta("a", { position: 1 }), meta("b", { position: 2 }), meta("c", { position: 3 })];
    const moved = applyThreadsDelta(prev, [upsert(meta("c", { position: 0 }))]);
    expect(moved.map((t) => t.id)).toEqual(["c", "a", "b"]);

    const tied = applyThreadsDelta([meta("x", { position: 1, createdAt: 1 })], [upsert(meta("y", { position: 1, createdAt: 1 }))]);
    expect(tied.map((t) => t.id)).toEqual(["y", "x"]);
  });

  it("drops a removed row, ignores removing one it never had, and applies ops in order", () => {
    const prev = [meta("a", { position: 1 }), meta("b", { position: 2 })];
    expect(applyThreadsDelta(prev, [remove("b")])).toEqual([prev[0]]);
    expect(applyThreadsDelta(prev, [remove("zz")])).toBe(prev);
    // Removed then re-added in the same frame: the upsert wins.
    const back = meta("b", { position: 2, title: "again" });
    expect(applyThreadsDelta(prev, [remove("b"), upsert(back)])[1]).toBe(back);
    expect(applyThreadsDelta(prev, [upsert(back), remove("b")]).map((t) => t.id)).toEqual(["a"]);
  });
});
