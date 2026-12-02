// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ClientEvents } from "~/client";
import type { ThreadDeltaOp, ThreadMeta } from "~/protocol";

import { useWire } from "./useWire";

// The socket, stood in for: the test plays the server's frames through the
// callbacks the hook hands it, and answers each ack as it says.
const socket = vi.hoisted(() => ({
  events: null as ClientEvents | null,
  ack: (_threadId: string, _seq: number): Promise<unknown> => Promise.resolve({}),
}));

vi.mock("~/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("~/client")>();
  class Client {
    constructor(_url: string, events: ClientEvents) {
      socket.events = events;
    }
    connect() {}
    close() {}
    attach() {}
    prime() {}
    command() {
      return new Promise(() => {});
    }
    ackWork(threadId: string, seq: number) {
      return socket.ack(threadId, seq);
    }
  }
  return { ...real, Client, wsURL: () => "ws://test" };
});

const row = (over: Partial<ThreadMeta> = {}) =>
  ({ id: "t1", title: "T", createdAt: 0, updatedAt: 0, headSeq: 9, work: { f: 2 }, workAckSeq: 3, ...over }) as ThreadMeta;

function refusing() {
  let refuse!: (e: Error) => void;
  socket.ack = () => new Promise((_, reject) => (refuse = reject));
  return (e: Error) => refuse(e);
}

function mount() {
  const hook = renderHook(() => useWire());
  act(() => socket.events!.onThreads([row()]));
  return hook;
}

const t1 = (hook: ReturnType<typeof mount>) => hook.result.current.threads.find((t) => t.id === "t1")!;

beforeEach(() => {
  socket.events = null;
});

describe("useWire: ackWork", () => {
  it("puts a refused dismissal's failures back on the row", async () => {
    const refuse = refusing();
    const hook = mount();
    act(() => void hook.result.current.ackWork("t1", { seq: 8, failedLeft: 0 }));
    expect(t1(hook)).toMatchObject({ workAckSeq: 8 });
    expect(t1(hook).work).toBeUndefined();

    await act(async () => refuse(new Error("no such thread")));
    expect(t1(hook)).toMatchObject({ workAckSeq: 3, work: { f: 2 } });
  });

  it("puts back what the server's latest frame for the row said, not what it said at the ack", async () => {
    const refuse = refusing();
    const hook = mount();
    act(() => void hook.result.current.ackWork("t1", { seq: 8, failedLeft: 0 }));
    // A frame from before the server took the ack: still held over.
    const ops: ThreadDeltaOp[] = [{ op: "upsert", thread: row({ work: { f: 3, a: 1 }, workAckSeq: 3 }) }];
    act(() => socket.events!.onThreadsDelta!(ops));
    expect(t1(hook)).toMatchObject({ workAckSeq: 8, work: { a: 1 } });

    await act(async () => refuse(new Error("refused")));
    expect(t1(hook)).toMatchObject({ workAckSeq: 3, work: { f: 3, a: 1 } });
  });

  it("leaves the row alone when a frame showed the server caught up first", async () => {
    const refuse = refusing();
    const hook = mount();
    act(() => void hook.result.current.ackWork("t1", { seq: 8, failedLeft: 0 }));
    act(() => socket.events!.onThreadsDelta!([{ op: "upsert", thread: row({ work: { a: 1 }, workAckSeq: 9 }) }]));

    await act(async () => refuse(new Error("late")));
    expect(t1(hook)).toMatchObject({ workAckSeq: 9, work: { a: 1 } });
  });

  it("keeps a later dismissal held when an earlier one is refused", async () => {
    const answers: ((e?: Error) => void)[] = [];
    socket.ack = () => new Promise((resolve, reject) => answers.push((e) => (e ? reject(e) : resolve({}))));
    const hook = mount();
    act(() => void hook.result.current.ackWork("t1", { seq: 6, failedLeft: 1 }));
    act(() => void hook.result.current.ackWork("t1", { seq: 8, failedLeft: 0 }));

    await act(async () => answers[0](new Error("refused")));
    expect(t1(hook)).toMatchObject({ workAckSeq: 8 });

    // The later one refused too: back to the server's row from before either.
    await act(async () => answers[1](new Error("refused")));
    expect(t1(hook)).toMatchObject({ workAckSeq: 3, work: { f: 2 } });
  });
});
