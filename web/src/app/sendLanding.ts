import type { Item, QueuedPrompt, Turn } from "~/protocol";

type Landing = { items: readonly Item[]; turns: readonly Turn[]; queuedPrompts?: readonly QueuedPrompt[] };

/** The server's copy of a send, by its commandId: the prompt item it made, or
    the queued prompt still waiting. */
export function landedCopy(state: Landing, commandId: string) {
  return (
    state.items.find((it) => it.commandId === commandId) ??
    state.queuedPrompts?.find((q) => q.commandId === commandId)
  );
}

/**
 * Whether the server started a turn for the send and it ended in an error.
 * A harness that refuses a prompt does exactly that, then fails the command,
 * so the send's own failure is still on its way: it keeps today's note and
 * puts its text back. The command ledger let go of it, so sending it again
 * under the same id would run it again beside the first.
 */
export function ranIntoError(state: Landing, commandId: string) {
  const item = state.items.find((it) => it.commandId === commandId);
  const turn = item?.turnId ? state.turns.find((t) => t.id === item.turnId) : undefined;
  return !!turn?.done && turn.stopReason === "error";
}
