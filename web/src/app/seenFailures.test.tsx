// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Job, ThreadState } from "~/protocol";

import { forgetShown, seenAck, useClearSeenFailures } from "./seenFailures";
import { createThreadStore, ThreadStoreContext } from "./threadStore";
import type { AckWork } from "./workAcks";

const agent = (id: string, finishedSeq: number, status: Job["status"] = "failed") =>
  ({ id, kind: "agent", status, finishedSeq }) as Job;

const state = (seq: number, jobs: Job[], threadId = "a") => ({ threadId, seq, jobs }) as unknown as ThreadState;

describe("seenAck", () => {
  it("clears the failures finished by the cursor and leaves the later ones", () => {
    const jobs = [agent("x", 5), agent("y", 9), agent("z", 14)];
    expect(seenAck(jobs, 0, 10)).toEqual({ seq: 9, failedLeft: 1 });
  });

  it("has nothing to clear when every failure came after the cursor or is already dismissed", () => {
    expect(seenAck([agent("x", 15)], 0, 10)).toBeNull();
    expect(seenAck([agent("x", 5)], 5, 10)).toBeNull();
  });

  it("ignores finished work that did not fail", () => {
    expect(seenAck([agent("x", 5, "completed"), agent("y", 6, "stopped")], 0, 10)).toBeNull();
  });
});

/**
 * Thread "a" open in a store the test moves the way frames would, with a
 * row whose workAckSeq follows the acks the way useWire's held row does.
 */
function setup(initial: ThreadState, latched: number | undefined, pageVisible = true) {
  const store = createThreadStore(initial);
  const row = { workAckSeq: 0 };
  const acks: { seq: number; failedLeft: number }[] = [];
  const ackWork: AckWork = vi.fn((_id, ack) => {
    acks.push(ack);
    row.workAckSeq = Math.max(row.workAckSeq, ack.seq);
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ThreadStoreContext.Provider value={store}>{children}</ThreadStoreContext.Provider>
  );
  const props = { threadId: "a" as string | null, latched, pageVisible };
  const hook = renderHook(
    (p: typeof props) => useClearSeenFailures(p.threadId, p.pageVisible, p.latched, row.workAckSeq, ackWork),
    { initialProps: props, wrapper },
  );
  const rerender = (next: Partial<typeof props>) => {
    Object.assign(props, next);
    hook.rerender({ ...props });
  };
  const frame = (next: ThreadState) => act(() => store.set(next));
  return { hook, acks, ackWork, rerender, frame, row };
}

describe("useClearSeenFailures", () => {
  beforeEach(forgetShown);

  it("clears on opening a subagent failure an earlier visit showed", () => {
    const { acks } = setup(state(30, [agent("x", 12)]), 20);
    expect(acks).toEqual([{ seq: 12, failedLeft: 0 }]);
  });

  it("keeps a failure that happened while the user was away, until the visit after it is seen", () => {
    const { acks, rerender } = setup(state(30, [agent("x", 25)]), 20);
    expect(acks).toEqual([]);
    // Away to another thread, and back: the read report of the first visit
    // moved the cursor past the failure.
    rerender({ threadId: "b", latched: 0 });
    rerender({ threadId: "a", latched: 30 });
    expect(acks).toEqual([{ seq: 25, failedLeft: 0 }]);
  });

  it("keeps a failure that lands while the thread is open, until a message is sent", () => {
    const { hook, acks, frame } = setup(state(30, []), 30);
    frame(state(40, [agent("x", 35)]));
    expect(acks).toEqual([]);
    act(() => hook.result.current());
    expect(acks).toEqual([{ seq: 35, failedLeft: 0 }]);
  });

  it("clears on reopening a failure seen during a turn, which held the read cursor back", () => {
    const { acks, rerender, frame } = setup(state(30, []), 20);
    frame(state(40, [agent("x", 35)]));
    rerender({ threadId: "b", latched: 0 });
    // The turn still runs, so no read report moved the cursor.
    rerender({ threadId: "a", latched: 20 });
    expect(acks).toEqual([{ seq: 35, failedLeft: 0 }]);
  });

  it("counts the thread coming back on screen as the next visit", () => {
    const { acks, rerender, frame } = setup(state(30, []), 30);
    frame(state(40, [agent("x", 35)]));
    rerender({ pageVisible: false });
    expect(acks).toEqual([]);
    rerender({ pageVisible: true });
    expect(acks).toEqual([{ seq: 35, failedLeft: 0 }]);
  });

  it("does not count a failure that landed while the page was hidden as seen", () => {
    const { acks, rerender, frame } = setup(state(30, []), 30);
    rerender({ pageVisible: false });
    frame(state(40, [agent("x", 35)]));
    rerender({ pageVisible: true });
    expect(acks).toEqual([]);
  });

  it("clears nothing until the thread is on screen", () => {
    const { acks, rerender } = setup(state(30, [agent("x", 12)]), 20, false);
    expect(acks).toEqual([]);
    rerender({ pageVisible: true });
    expect(acks).toEqual([{ seq: 12, failedLeft: 0 }]);
  });

  it("clears only what was seen and leaves the rest counted", () => {
    const { acks } = setup(state(40, [agent("x", 12), agent("y", 35)]), 20);
    expect(acks).toEqual([{ seq: 12, failedLeft: 1 }]);
  });

  it("does nothing on send with no failure", () => {
    const { hook, ackWork } = setup(state(30, [agent("x", 12, "completed")]), 20);
    act(() => hook.result.current());
    expect(ackWork).not.toHaveBeenCalled();
  });

  it("does not try again in the same visit when a clear did not land", () => {
    const { ackWork, row, rerender, frame } = setup(state(30, [agent("x", 12)]), 20);
    expect(ackWork).toHaveBeenCalledTimes(1);
    // Refused: the row comes back as the server last sent it.
    row.workAckSeq = 0;
    rerender({});
    frame(state(31, [agent("x", 12)]));
    expect(ackWork).toHaveBeenCalledTimes(1);
  });

  it("tries a clear that did not land again on the next visit", () => {
    const { ackWork, row, rerender } = setup(state(30, [agent("x", 12)]), 20);
    row.workAckSeq = 0;
    rerender({ pageVisible: false });
    rerender({ pageVisible: true });
    expect(ackWork).toHaveBeenCalledTimes(2);
  });

  it("waits for the thread's own state before clearing", () => {
    const { acks, frame } = setup(state(30, [agent("x", 12)], "other"), 20);
    expect(acks).toEqual([]);
    frame(state(30, [agent("x", 12)]));
    expect(acks).toEqual([{ seq: 12, failedLeft: 0 }]);
  });
});
