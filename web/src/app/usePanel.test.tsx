// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { viewport } from "~/test/harness";

import { createThreadStore } from "./threadStore";
import { usePanel } from "./usePanel";

const open = () => renderHook(() => usePanel(createThreadStore(null)));

describe("usePanel work focus", () => {
  it("drops a focus the phone sheet closed on before showing it", () => {
    viewport("phone");
    const { result } = open();
    act(() => result.current.openJobs("job-1"));
    expect(result.current.workSheet).toBe(true);
    expect(result.current.workFocus?.jobId).toBe("job-1");

    act(() => result.current.closeWorkSheet());
    expect(result.current.workSheet).toBe(false);
    expect(result.current.workFocus).toBeNull();
  });

  it("keeps a newer focus when the Work view reports taking an older one", () => {
    const { result } = open();
    act(() => result.current.openJobs("job-1"));
    const first = result.current.workFocus!;
    act(() => result.current.openJobs("job-2"));

    act(() => result.current.workFocusTaken(first.nonce));
    expect(result.current.workFocus?.jobId).toBe("job-2");

    act(() => result.current.workFocusTaken(result.current.workFocus!.nonce));
    expect(result.current.workFocus).toBeNull();
  });
});
