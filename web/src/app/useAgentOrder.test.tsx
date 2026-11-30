// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { toast } from "~/lib/toast";
import type { Agent } from "~/protocol";

import { useAgentOrder } from "./useAgentOrder";
import type { Wire } from "./useWire";

vi.mock("~/lib/toast", () => ({ toast: { error: vi.fn() } }));

const agent = (id: string, position: number) => ({ id, position, createdAt: 0 }) as Agent;

// The pending lifecycle is useOverlay's, and tested there.
describe("useAgentOrder", () => {
  it("moves the row at once, and back when the server refuses", async () => {
    const rejects: ((e: Error) => void)[] = [];
    const client = {
      command: vi.fn(() => new Promise((_resolve, reject) => rejects.push(reject))),
    };
    const agents = [agent("a", 0), agent("b", 1), agent("c", 2)];
    const wire = { clientRef: { current: client }, agents } as unknown as Wire;
    const hook = renderHook(() => useAgentOrder(wire, agents));
    const order = () => hook.result.current.agents.map((a) => a.id).join("");

    act(() => hook.result.current.move("c", -1));
    expect(order()).toBe("cab");
    expect(client.command).toHaveBeenCalledWith("set_agent_position", { agentId: "c", position: -1 });

    await act(async () => rejects[0](new Error("offline")));
    expect(order()).toBe("abc");
    expect(toast.error).toHaveBeenCalledWith("Could not move that agent", { description: "offline" });
  });
});
