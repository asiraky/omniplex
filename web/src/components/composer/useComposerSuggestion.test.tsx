// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { applyEvent, emptyState } from "~/apply";
import { createOutbox } from "~/app/outbox";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { Event, ThreadState } from "~/protocol";

import { useComposerSuggestion } from "./useComposerSuggestion";

afterEach(cleanup);

function ev(seq: number, type: string, payload: Record<string, unknown>): Event {
  return { threadId: "t", seq, timestamp: 0, type, payload };
}

/** A thread whose one turn ended normally, with a suggestion for it. */
function after(): ThreadState {
  let s: ThreadState = { ...emptyState("t"), phase: "idle" };
  s = applyEvent(s, ev(1, "turn.started", { turnId: "u1", prompt: "go" }));
  s = applyEvent(s, ev(2, "turn.finished", { turnId: "u1", stopReason: "end_turn" }));
  return applyEvent(s, ev(3, "turn.suggested", { turnId: "u1", text: "run the tests" }));
}

function mount(initial: { empty?: boolean; staged?: boolean } = {}) {
  const outbox = createOutbox();
  const threads = createThreadStore(after());
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ThreadStoreContext.Provider value={threads}>{children}</ThreadStoreContext.Provider>
  );
  const view = renderHook(
    ({ empty, staged }: { empty: boolean; staged: boolean }) =>
      useComposerSuggestion({ threadId: "t", empty, staged, outbox }),
    { wrapper, initialProps: { empty: initial.empty ?? true, staged: initial.staged ?? false } },
  );
  return { ...view, outbox, threads };
}

const send = { commandId: "c", threadId: "t", text: "run the tests", attachments: [] };

describe("useComposerSuggestion", () => {
  it("offers the suggestion while the composer is empty", () => {
    const { result } = mount();
    expect(result.current).toBe("run the tests");
  });

  it("goes while the composer has text and comes back when it is emptied", () => {
    const { result, rerender } = mount();
    rerender({ empty: false, staged: false });
    expect(result.current).toBeNull();
    rerender({ empty: true, staged: false });
    expect(result.current).toBe("run the tests");
  });

  it("goes while files or threads are staged", () => {
    const { result } = mount({ staged: true });
    expect(result.current).toBeNull();
  });

  it("is spent by a send, even once the send is acked before its turn starts", () => {
    const { result, outbox } = mount();
    act(() => outbox.add(send));
    expect(result.current).toBeNull();
    act(() => void outbox.ack("c"));
    expect(result.current).toBeNull();
  });

  it("offers the same text again after the next turn", () => {
    const { result, outbox, threads } = mount();
    act(() => outbox.add(send));
    act(() => void outbox.ack("c"));
    act(() => {
      let s = threads.get()!;
      s = applyEvent(s, ev(4, "turn.started", { turnId: "u2", prompt: "run the tests" }));
      s = applyEvent(s, ev(5, "turn.finished", { turnId: "u2", stopReason: "end_turn" }));
      threads.set(applyEvent(s, ev(6, "turn.suggested", { turnId: "u2", text: "run the tests" })));
    });
    expect(result.current).toBe("run the tests");
  });
});
