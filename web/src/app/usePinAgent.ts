import { useMemo } from "react";

import type { Agent } from "~/protocol";

import type { Wire } from "./useWire";
import { useOverlay, type OverlayCommand } from "./useOverlay";

const PIN: OverlayCommand<boolean> = {
  send: (client, agentId, pinned) => client.command("set_agent_pinned", { agentId, pinned }),
  errorTitle: (pinned) => (pinned ? "Could not pin that agent" : "Could not unpin that agent"),
};

/**
 * Pinning an agent, and the agent list as the user should see it meanwhile:
 * the row jumps into (or out of) Pinned at once, as a thread's does, rather
 * than a phone's round trip later (see `usePinThread`).
 *
 * `agents` is the list to pin in: the wire's.
 */
export function usePinAgent(wire: Wire, agents: Agent[]) {
  const { live, set } = useOverlay(wire, wire.agents, PIN);
  const shown = useMemo(() => {
    if (live.size === 0) return agents;
    return agents.map((a) => {
      const pinned = live.get(a.id);
      return pinned === undefined || !!a.pinned === pinned ? a : { ...a, pinned };
    });
  }, [agents, live]);
  return { agents: shown, setPinned: set };
}
