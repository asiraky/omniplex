// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Job, WorkHistoryPage } from "~/protocol";

import { useWorkHistory } from "./useWorkHistory";

const job = (id: string): Job => ({ id, depth: 0, kind: "shell", status: "completed", usage: {} });

interface Read {
  url: string;
  aborted: boolean;
  respond(body: Partial<WorkHistoryPage>): Promise<void>;
  fail(): Promise<void>;
}

let reads: Read[];
const realSetTimeout = globalThis.setTimeout;
const settle = () => act(() => new Promise<void>((r) => realSetTimeout(r, 0)));

beforeEach(() => {
  reads = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (u: string, init?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const read: Read = {
            url: u,
            aborted: false,
            respond: (body) => {
              resolve({ ok: true, status: 200, json: async () => body });
              return settle();
            },
            fail: () => {
              reject(new TypeError("network down"));
              return settle();
            },
          };
          init?.signal?.addEventListener("abort", () => {
            read.aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
          reads.push(read);
        }),
    ),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = (threadId: string | null) =>
  renderHook(({ threadId }) => useWorkHistory(threadId), { initialProps: { threadId } });

const ids = (h: ReturnType<typeof mount>) => h.result.current.turns.map((t) => [t.turnId, t.jobs.map((j) => j.id)]);

describe("useWorkHistory", () => {
  it("reads nothing until asked, then pages back, joining a turn split across pages", async () => {
    const h = mount("c");
    expect(reads).toEqual([]);
    act(() => h.result.current.more());
    expect(h.result.current.loading).toBe(true);
    await reads[0].respond({ turns: [{ turnId: "t2", jobs: [job("a")] }], nextBefore: 7 });
    act(() => h.result.current.more());
    await reads[1].respond({ turns: [{ turnId: "t2", jobs: [job("b")] }, { turnId: "t1", jobs: [job("c")] }] });
    expect(reads.map((r) => r.url)).toEqual(["/api/threads/c/work/history?limit=50", "/api/threads/c/work/history?limit=50&before=7"]);
    expect(ids(h)).toEqual([
      ["t2", ["a", "b"]],
      ["t1", ["c"]],
    ]);
    expect(h.result.current).toMatchObject({ loading: false, done: true });
    act(() => h.result.current.more());
    expect(reads).toHaveLength(2);
  });

  it("asks once however often it is tapped while a page is out", () => {
    const h = mount("c");
    act(() => {
      h.result.current.more();
      h.result.current.more();
    });
    act(() => h.result.current.more());
    expect(reads).toHaveLength(1);
  });

  it("asks for the same page again after a failure", async () => {
    const h = mount("c");
    act(() => h.result.current.more());
    await reads[0].respond({ turns: [], nextBefore: 3 });
    act(() => h.result.current.more());
    await reads[1].fail();
    expect(h.result.current).toMatchObject({ failed: true, loading: false, done: false });
    act(() => h.result.current.more());
    expect(reads[2].url).toBe("/api/threads/c/work/history?limit=50&before=3");
  });

  it("starts over on another thread, dropping the page that was out", async () => {
    const h = mount("a");
    act(() => h.result.current.more());
    await reads[0].respond({ turns: [{ turnId: "t", jobs: [job("x")] }], nextBefore: 2 });
    act(() => h.result.current.more());
    h.rerender({ threadId: "b" });
    expect(reads[1].aborted).toBe(true);
    expect(h.result.current).toMatchObject({ turns: [], loading: false, done: false });
    act(() => h.result.current.more());
    expect(reads[2].url).toBe("/api/threads/b/work/history?limit=50");
  });

  it("does nothing without a thread", () => {
    const h = mount(null);
    act(() => h.result.current.more());
    expect(reads).toEqual([]);
  });
});
