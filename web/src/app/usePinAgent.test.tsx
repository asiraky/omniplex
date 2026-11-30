// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { toast } from "~/lib/toast";
import type { Agent } from "~/protocol";

import { usePinAgent } from "./usePinAgent";
import type { Wire } from "./useWire";

vi.mock("~/lib/toast", () => ({ toast: { error: vi.fn() } }));

const agent = (id: string, pinned?: boolean) => ({ id, pinned }) as Agent;

/** A server that refuses each command when the test says so. */
function setup(agents: Agent[]) {
  const calls: { pinned: boolean; reject: (e: Error) => void }[] = [];
  const client = {
    command: vi.fn(
      (_: string, args: { pinned: boolean }) =>
        new Promise<void>((_resolve, reject) => calls.push({ pinned: args.pinned, reject })),
    ),
  };
  const wire = { clientRef: { current: client }, agents } as unknown as Wire;
  const hook = renderHook(() => usePinAgent(wire, agents));
  const pinned = () =>
    hook.result.current.agents
      .filter((a) => a.pinned)
      .map((a) => a.id)
      .join("");
  return { hook, client, calls, pinned };
}

// The pending lifecycle is useOverlay's, and tested there.
describe("usePinAgent", () => {
  it("pins and unpins at once", () => {
    const { hook, client, pinned } = setup([agent("a", true), agent("b")]);
    act(() => hook.result.current.setPinned("b", true));
    expect(pinned()).toBe("ab");
    act(() => hook.result.current.setPinned("a", false));
    expect(pinned()).toBe("b");
    expect(client.command).toHaveBeenCalledWith("set_agent_pinned", { agentId: "b", pinned: true });
  });

  it("puts the server's pin back and names which way it failed", async () => {
    const { hook, calls, pinned } = setup([agent("a", true), agent("b")]);
    act(() => hook.result.current.setPinned("b", true));
    act(() => hook.result.current.setPinned("a", false));
    await act(async () => calls[0].reject(new Error("offline")));
    expect(toast.error).toHaveBeenLastCalledWith("Could not pin that agent", expect.anything());
    expect(pinned()).toBe("");
    await act(async () => calls[1].reject(new Error("offline")));
    expect(toast.error).toHaveBeenLastCalledWith("Could not unpin that agent", expect.anything());
    expect(pinned()).toBe("a");
  });
});
