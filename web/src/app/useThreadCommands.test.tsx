// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toast } from "~/lib/toast";

import { createOutbox } from "./outbox";
import { createThreadStore } from "./threadStore";
import type { ComposerDrafts } from "./useComposerDrafts";
import { useThreadCommands } from "./useThreadCommands";
import type { Wire } from "./useWire";

afterEach(() => vi.restoreAllMocks());

function commands(client: { command: (...args: unknown[]) => Promise<unknown> } | null, activeId: string | null) {
  const wire = { clientRef: { current: client }, threadStore: createThreadStore(null) } as unknown as Wire;
  const store = { outbox: createOutbox() } as unknown as ComposerDrafts;
  const openDiff = () => {};
  return renderHook(() => useThreadCommands({ wire, activeId, store, openDiff }));
}

describe("continueThread", () => {
  it("sends the command under the id it is given, and stays the same function", async () => {
    const client = { command: vi.fn(async () => ({ turnId: "t2" })) };
    const hook = commands(client, "a");
    const { continueThread } = hook.result.current;
    await expect(continueThread("id-1")).resolves.toBeUndefined();
    expect(client.command).toHaveBeenCalledExactlyOnceWith("continue_thread", { threadId: "a" }, "id-1");
    hook.rerender();
    expect(hook.result.current.continueThread).toBe(continueThread);
  });

  it("hands a failure to its caller, without a toast", async () => {
    const error = vi.spyOn(toast, "error");
    const client = { command: vi.fn().mockRejectedValue(new Error("harness is gone")) };
    await expect(commands(client, "a").result.current.continueThread("id-1")).rejects.toThrow("harness is gone");
    expect(error).not.toHaveBeenCalled();
  });

  it("rejects with no client, or no thread", async () => {
    await expect(commands(null, "a").result.current.continueThread("id-1")).rejects.toBeInstanceOf(Error);
    const client = { command: vi.fn(async () => ({})) };
    await expect(commands(client, null).result.current.continueThread("id-1")).rejects.toBeInstanceOf(Error);
    expect(client.command).not.toHaveBeenCalled();
  });
});
