// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { viewport } from "~/test/harness";

import type { ThreadStore } from "./threadStore";
import { usePanel } from "./usePanel";

const store = { get: () => undefined } as unknown as ThreadStore;

describe("usePanel work focus", () => {
  it("drops a focus the phone sheet closed on before showing it", () => {
    viewport("phone");
    const { result } = renderHook(() => usePanel(store));
    act(() => result.current.openJobs("job-1"));
    expect(result.current.workSheet).toBe(true);
    expect(result.current.workFocus?.jobId).toBe("job-1");

    act(() => result.current.closeWorkSheet());
    expect(result.current.workSheet).toBe(false);
    expect(result.current.workFocus).toBeNull();
  });

  it("keeps the focus a desktop request makes until the Work view takes it", () => {
    const { result } = renderHook(() => usePanel(store));
    act(() => result.current.openJobs("job-1"));
    const focus = result.current.workFocus;
    expect(focus?.jobId).toBe("job-1");

    act(() => result.current.workFocusTaken(focus!.nonce));
    expect(result.current.workFocus).toBeNull();
  });
});
