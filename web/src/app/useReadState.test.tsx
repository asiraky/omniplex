// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ThreadState } from "~/protocol";

import { createThreadStore } from "./threadStore";
import { useReadState } from "./useReadState";
import type { Wire } from "./useWire";

vi.mock("~/lib/toast", () => ({ toast: { error: vi.fn() } }));

const state = (phase: string, seq: number) => ({ threadId: "a", phase, seq }) as unknown as ThreadState;

/** Thread "a" open, its state in a store the test moves the way frames would. */
function setup(onScreen: boolean, initial: ThreadState) {
  const client = { command: vi.fn((_: string, _args: object) => Promise.resolve()) };
  const threadStore = createThreadStore(initial);
  const wire = { clientRef: { current: client }, threadStore, threads: [] } as unknown as Wire;
  const hook = renderHook(({ onScreen }) => useReadState(wire, "a", onScreen), {
    initialProps: { onScreen },
  });
  // Commands go out on a promise chain, so let it run before looking.
  const flush = () => act(async () => {});
  const viewed = () => client.command.mock.calls.filter(([c]) => c === "mark_thread_viewed");
  return { hook, threadStore, flush, viewed };
}

describe("useReadState: read on open", () => {
  it("reports nothing while the thread is off screen, even when its turn ends", async () => {
    const { threadStore, flush, viewed } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    await flush();
    expect(viewed()).toEqual([]);
  });

  it("reports the seq it holds, once, when the thread comes on screen", async () => {
    const { hook, threadStore, flush, viewed } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    hook.rerender({ onScreen: true });
    await flush();
    expect(viewed()).toEqual([["mark_thread_viewed", { threadId: "a", seq: 7 }]]);
    // Nothing new: another render on screen sends nothing more.
    hook.rerender({ onScreen: false });
    hook.rerender({ onScreen: true });
    await flush();
    expect(viewed()).toHaveLength(1);
  });

  it("waits out a turn even on screen, then reports its end", async () => {
    const { hook, threadStore, flush, viewed } = setup(false, state("turn", 3));
    hook.rerender({ onScreen: true });
    act(() => threadStore.set(state("turn", 5)));
    await flush();
    expect(viewed()).toEqual([]);
    act(() => threadStore.set(state("idle", 8)));
    await flush();
    expect(viewed()).toEqual([["mark_thread_viewed", { threadId: "a", seq: 8 }]]);
  });

  it("tells the sidebar how far it has seen as it reports, and forgets on mark unread", async () => {
    const { hook, threadStore, flush } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    expect(hook.result.current.seen).toBeNull();
    hook.rerender({ onScreen: true });
    expect(hook.result.current.seen).toEqual({ threadId: "a", seq: 7 });
    act(() => hook.result.current.setThreadUnread("a", true));
    await flush();
    expect(hook.result.current.seen).toBeNull();
  });

  it("stops reporting once the thread goes off screen again", async () => {
    const { hook, threadStore, flush, viewed } = setup(true, state("idle", 2));
    await flush();
    expect(viewed()).toHaveLength(1);
    hook.rerender({ onScreen: false });
    act(() => threadStore.set(state("idle", 6)));
    await flush();
    expect(viewed()).toHaveLength(1);
  });
});
