// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ConnectionStatus } from "~/client";
import type { ThreadState } from "~/protocol";

import { createThreadStore } from "./threadStore";
import { useReadState } from "./useReadState";
import type { Wire } from "./useWire";

vi.mock("~/lib/toast", () => ({ toast: { error: vi.fn() } }));

const state = (phase: string, seq: number) => ({ threadId: "a", phase, seq }) as unknown as ThreadState;

type Command = (command: string, args: object) => Promise<unknown>;

/** Thread "a" open, its state in a store the test moves the way frames would. */
function setup(onScreen: boolean, initial: ThreadState, command: Command = () => Promise.resolve()) {
  const client = { command: vi.fn(command) };
  const threadStore = createThreadStore(initial);
  // One ref for the page's life, as useWire keeps it; it holds no client
  // until the socket's effect has made one.
  const clientRef: { current: typeof client | null } = { current: client };
  const wireFor = (status: ConnectionStatus) =>
    ({ clientRef, threadStore, threads: [], status }) as unknown as Wire;
  const props = { onScreen, wire: wireFor("online") };
  const hook = renderHook((p: typeof props) => useReadState(p.wire, "a", p.onScreen), {
    initialProps: props,
  });
  const rerender = (next: Partial<typeof props>) => {
    Object.assign(props, next);
    hook.rerender({ ...props });
  };
  const show = (on: boolean) => rerender({ onScreen: on });
  // Commands go out on a promise chain, so let it run before looking.
  const flush = () => act(async () => {});
  // The socket dropping and coming back, as the wire reports it.
  const reconnect = async () => {
    rerender({ wire: wireFor("offline") });
    rerender({ wire: wireFor("connecting") });
    rerender({ wire: wireFor("online") });
    await flush();
  };
  const setConnected = (on: boolean) => {
    clientRef.current = on ? client : null;
    rerender({ wire: wireFor(on ? "online" : "offline") });
  };
  const viewed = () => client.command.mock.calls.filter(([c]) => c === "mark_thread_viewed");
  return { hook, threadStore, show, flush, reconnect, setConnected, viewed };
}

/** A command that times out the first time and is acknowledged after. */
const failsOnce = () =>
  vi.fn<Command>().mockRejectedValueOnce(new Error("timed out")).mockResolvedValue(undefined);

/** A command the test settles by hand, in the order it chooses. */
function deferred() {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const command: Command = () =>
    new Promise<void>((resolve, reject) => {
      calls.push({ resolve, reject });
    });
  return { command, calls };
}

describe("useReadState: read on open", () => {
  it("reports nothing while the thread is off screen, even when its turn ends", async () => {
    const { threadStore, flush, viewed } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    await flush();
    expect(viewed()).toEqual([]);
  });

  it("reports the seq it holds, once, when the thread comes on screen", async () => {
    const { threadStore, show, flush, viewed } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    show(true);
    await flush();
    expect(viewed()).toEqual([["mark_thread_viewed", { threadId: "a", seq: 7 }]]);
    // Nothing new: another render on screen sends nothing more.
    show(false);
    show(true);
    await flush();
    expect(viewed()).toHaveLength(1);
  });

  it("waits out a turn even on screen, then reports its end", async () => {
    const { threadStore, show, flush, viewed } = setup(false, state("turn", 3));
    show(true);
    act(() => threadStore.set(state("turn", 5)));
    await flush();
    expect(viewed()).toEqual([]);
    act(() => threadStore.set(state("idle", 8)));
    await flush();
    expect(viewed()).toEqual([["mark_thread_viewed", { threadId: "a", seq: 8 }]]);
  });

  it("tells the sidebar how far it has seen as it reports, and forgets on mark unread", async () => {
    const { hook, threadStore, show, flush } = setup(false, state("turn", 3));
    act(() => threadStore.set(state("idle", 7)));
    expect(hook.result.current.seen).toBeNull();
    show(true);
    expect(hook.result.current.seen).toEqual({ threadId: "a", seq: 7 });
    act(() => hook.result.current.setThreadUnread("a", true));
    await flush();
    expect(hook.result.current.seen).toBeNull();
  });

  it("stops reporting once the thread goes off screen again", async () => {
    const { threadStore, show, flush, viewed } = setup(true, state("idle", 2));
    await flush();
    expect(viewed()).toHaveLength(1);
    show(false);
    act(() => threadStore.set(state("idle", 6)));
    await flush();
    expect(viewed()).toHaveLength(1);
  });
});

describe("useReadState: a report the connection loses", () => {
  it("sends a failed report again once the socket is back", async () => {
    const { flush, reconnect, viewed } = setup(true, state("idle", 7), failsOnce());
    await flush();
    expect(viewed()).toHaveLength(1);
    await reconnect();
    expect(viewed()).toEqual([
      ["mark_thread_viewed", { threadId: "a", seq: 7 }],
      ["mark_thread_viewed", { threadId: "a", seq: 7 }],
    ]);
    // The retry landed: the next reconnect has nothing to send.
    await reconnect();
    expect(viewed()).toHaveLength(2);
  });

  it("does not send a report the server acknowledged again on reconnect", async () => {
    const { flush, reconnect, viewed } = setup(true, state("idle", 7));
    await flush();
    await reconnect();
    await reconnect();
    expect(viewed()).toHaveLength(1);
  });

  it("does not resend while a slow report is still waiting on its ack", async () => {
    const { command, calls } = deferred();
    const { flush, reconnect, viewed } = setup(true, state("idle", 7), command);
    await flush();
    await reconnect();
    expect(viewed()).toHaveLength(1);
    await act(async () => calls[0].resolve());
    await reconnect();
    expect(viewed()).toHaveLength(1);
  });

  it("does not resend a failed report that a later one already covers", async () => {
    const { command, calls } = deferred();
    const { threadStore, flush, reconnect, viewed } = setup(true, state("idle", 7), command);
    await flush();
    // A second turn ends while the first report is still out; its report
    // queues behind the first.
    act(() => threadStore.set(state("idle", 9)));
    await act(async () => calls[0].reject(new Error("timed out")));
    expect(viewed().map(([, args]) => args)).toEqual([
      { threadId: "a", seq: 7 },
      { threadId: "a", seq: 9 },
    ]);
    await act(async () => calls[1].resolve());
    await reconnect();
    expect(viewed()).toHaveLength(2);
  });

  it("counts a report made with no client to send it as failed, and sends it once there is one", async () => {
    const { show, flush, setConnected, viewed } = setup(false, state("idle", 7));
    setConnected(false);
    show(true);
    await flush();
    expect(viewed()).toEqual([]);
    setConnected(true);
    await flush();
    expect(viewed()).toEqual([["mark_thread_viewed", { threadId: "a", seq: 7 }]]);
  });

  it("leaves a thread marked unread alone when the socket comes back", async () => {
    const { hook, flush, reconnect, viewed } = setup(true, state("idle", 7));
    await flush();
    act(() => hook.result.current.setThreadUnread("a", true));
    await reconnect();
    expect(viewed()).toHaveLength(1);
  });

  it("does not retry a failed report once the thread is marked unread", async () => {
    const { hook, flush, reconnect, viewed } = setup(true, state("idle", 7), failsOnce());
    await flush();
    act(() => hook.result.current.setThreadUnread("a", true));
    await reconnect();
    expect(viewed()).toHaveLength(1);
  });

  it("does not retry a report that fails after the thread is marked unread", async () => {
    const { command, calls } = deferred();
    const { hook, flush, reconnect, viewed } = setup(true, state("idle", 7), command);
    await flush();
    act(() => hook.result.current.setThreadUnread("a", true));
    await act(async () => calls[0].reject(new Error("timed out")));
    await reconnect();
    expect(viewed()).toHaveLength(1);
  });

  it("retries a failed report when the thread comes back on screen, not while it is away", async () => {
    const { show, flush, reconnect, viewed } = setup(true, state("idle", 7), failsOnce());
    await flush();
    show(false);
    await reconnect();
    expect(viewed()).toHaveLength(1);
    show(true);
    await flush();
    expect(viewed()).toHaveLength(2);
  });
});
