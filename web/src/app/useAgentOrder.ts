import { useMemo } from "react";

import type { Agent } from "~/protocol";
import { withPositions } from "~/threadOrder";

import type { Wire } from "./useWire";
import { useOverlay, type OverlayCommand } from "./useOverlay";

const MOVE: OverlayCommand<number> = {
  send: (client, agentId, position) => client.command("set_agent_position", { agentId, position }),
  errorTitle: () => "Could not move that agent",
};

/**
 * The agent list in the user's order, with their moves applied before the
 * server has seen them, so a dropped row stays where it landed (see
 * `useThreadOrder`).
 *
 * `agents` is the list to order: the wire's, with pending pins already on it.
 */
export function useAgentOrder(wire: Wire, agents: Agent[]) {
  const { live, set } = useOverlay(wire, wire.agents, MOVE);
  const shown = useMemo(() => withPositions(agents, live), [agents, live]);
  return { agents: shown, move: set };
}
