// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useLatchedViewedSeq } from "./useLatchedViewedSeq";

const mount = (threadId: string | null, seq: number | undefined) =>
  renderHook(({ threadId, seq }) => useLatchedViewedSeq(threadId, seq), { initialProps: { threadId, seq } });

describe("useLatchedViewedSeq", () => {
  it("holds the value the thread opened with while the read report moves it", () => {
    const h = mount("a", 4);
    h.rerender({ threadId: "a", seq: 20 });
    expect(h.result.current).toBe(4);
  });

  it("takes the next thread's value on its first render", () => {
    const seen: (number | undefined)[] = [];
    const h = renderHook(
      ({ threadId, seq }) => {
        const v = useLatchedViewedSeq(threadId, seq);
        seen.push(v);
        return v;
      },
      { initialProps: { threadId: "a" as string | null, seq: 4 as number | undefined } },
    );
    h.rerender({ threadId: "b", seq: 9 });
    expect(seen.at(-1)).toBe(9);
    expect(seen).not.toContain(undefined);
    h.rerender({ threadId: "b", seq: 30 });
    expect(h.result.current).toBe(9);
  });

  it("waits for a row that has not arrived, then latches the first value it says", () => {
    const h = mount("a", undefined);
    expect(h.result.current).toBeUndefined();
    h.rerender({ threadId: "a", seq: 6 });
    h.rerender({ threadId: "a", seq: 12 });
    expect(h.result.current).toBe(6);
  });
});
