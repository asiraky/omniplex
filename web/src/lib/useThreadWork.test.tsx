// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadMeta, WorkPayload } from "~/protocol";

import { useThreadWork } from "./useThreadWork";

const row = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, createdAt: 0, updatedAt: 0, headSeq: 1, attention: "working", ...over }) as ThreadMeta;

/** One `fetch` call, answered when the test says. */
interface Read {
  url: string;
  aborted: boolean;
  respond(body: Partial<WorkPayload>): Promise<void>;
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(threadId: string | null, r: ThreadMeta | undefined) {
  return renderHook(({ threadId, r }) => useThreadWork(threadId, r), { initialProps: { threadId, r } });
}

describe("useThreadWork", () => {
  it("reads a thread's work once, and nothing without a thread", async () => {
    const none = mount(null, undefined);
    expect(reads).toEqual([]);
    expect(none.result.current.work).toBeNull();

    const hook = mount("a/b", row("a/b"));
    expect(reads.map((r) => r.url)).toEqual(["/api/threads/a%2Fb/work"]);
    expect(hook.result.current.work).toBeNull();
    await reads[0].respond({ jobs: [], historyCount: 4, lastViewedSeq: 2 });
    expect(hook.result.current.work).toMatchObject({ historyCount: 4, lastViewedSeq: 2, pending: [] });
    hook.rerender({ threadId: "a/b", r: row("a/b") });
    expect(reads).toHaveLength(1);
  });

  it("reads again when the row's work, attention, awaiting or head moves, and not otherwise", async () => {
    const hook = mount("c", row("c"));
    await reads[0].respond({});
    const moves: Partial<ThreadMeta>[] = [
      { title: "renamed" },
      { work: { a: 1 } },
      { work: { a: 1 }, attention: "background" },
      { work: { a: 1 }, attention: "background", awaiting: 2 },
      { work: { a: 1 }, attention: "background", awaiting: 2, headSeq: 9 },
    ];
    for (const over of moves) {
      hook.rerender({ threadId: "c", r: row("c", over) });
      if (reads.length > 1) await reads[reads.length - 1].respond({});
    }
    expect(reads).toHaveLength(5);
  });

  it("asks once more after a read that was out while the row moved, without dropping it", async () => {
    const hook = mount("c", row("c"));
    hook.rerender({ threadId: "c", r: row("c", { headSeq: 2 }) });
    hook.rerender({ threadId: "c", r: row("c", { headSeq: 3 }) });
    expect(reads).toHaveLength(1);
    await reads[0].respond({ historyCount: 1 });
    expect(reads[0].aborted).toBe(false);
    expect(hook.result.current.work?.historyCount).toBe(1);
    expect(reads).toHaveLength(2);
    await reads[1].respond({ historyCount: 2 });
    expect(hook.result.current.work?.historyCount).toBe(2);
    expect(reads).toHaveLength(2);
  });

  it("retries a failed read, further apart each time, keeping what it had", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hook = mount("c", row("c"));
    await reads[0].respond({ historyCount: 1 });
    hook.rerender({ threadId: "c", r: row("c", { headSeq: 2 }) });
    await reads[1].fail();
    expect(hook.result.current).toMatchObject({ failed: true, work: { historyCount: 1 } });
    await act(() => vi.advanceTimersByTimeAsync(1_999));
    expect(reads).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(reads).toHaveLength(3);
    await reads[2].fail();
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(reads).toHaveLength(3);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await reads[3].respond({ historyCount: 5 });
    expect(hook.result.current).toMatchObject({ failed: false, work: { historyCount: 5 } });
  });

  it("drops the last thread's read and work on a switch", async () => {
    const hook = mount("a", row("a"));
    await reads[0].respond({ historyCount: 1 });
    hook.rerender({ threadId: "b", r: row("b") });
    expect(hook.result.current.work).toBeNull();
    hook.rerender({ threadId: "c", r: row("c") });
    expect(reads.slice(1).map((r) => [r.url, r.aborted])).toEqual([
      ["/api/threads/b/work", true],
      ["/api/threads/c/work", false],
    ]);
    await reads[2].respond({ historyCount: 3 });
    expect(hook.result.current.work?.historyCount).toBe(3);
  });

  it("shows a dismissal on the row before the next read says so", async () => {
    const hook = mount("c", row("c", { workAckSeq: 2 }));
    await reads[0].respond({ workAckSeq: 4 });
    expect(hook.result.current.work?.workAckSeq).toBe(4);
    hook.rerender({ threadId: "c", r: row("c", { workAckSeq: 9 }) });
    expect(hook.result.current.work?.workAckSeq).toBe(9);
    expect(reads).toHaveLength(1);
  });

  it("reads again on asking", async () => {
    const hook = mount("c", row("c"));
    await reads[0].respond({});
    act(() => hook.result.current.refetch());
    expect(reads).toHaveLength(2);
  });
});
