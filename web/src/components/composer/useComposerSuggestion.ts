import { useCallback, useState, useSyncExternalStore } from "react";

import type { Outbox } from "~/app/outbox";
import { useThread, useThreadStore } from "~/app/threadStore";
import { suggestionShown, suggestionTurn, threadSuggestion } from "~/lib/suggestion";

/**
 * The harness's guess at the next prompt, for the composer to offer in place
 * of its placeholder, or null while it has nothing to offer: the composer has
 * text or staged files, a send is on its way, or the suggestion was spent.
 */
export function useComposerSuggestion({
  threadId,
  empty,
  staged,
  outbox,
}: {
  threadId: string | null;
  /** The draft is "": whitespace is something typed. */
  empty: boolean;
  /** Files or threads are staged for the next message. */
  staged: boolean;
  outbox: Outbox;
}): string | null {
  const store = useThreadStore();
  const suggestion = useThread(store, threadSuggestion);
  const suggestedFor = useThread(store, suggestionTurn);
  // Acked is no longer in flight: the server has it.
  const inFlight = useCallback(
    () =>
      !!threadId &&
      outbox
        .get()
        .some((e) => e.threadId === threadId && (e.status === "pending" || e.status === "waiting")),
    [outbox, threadId],
  );
  const sending = useSyncExternalStore(outbox.subscribe, inFlight, inFlight);
  // A send spends the suggestion on screen. Its ack and the turn.started that
  // clears the suggestion travel separately, and the ack can win: without
  // this the suggestion would come back for a moment, one tap from sending
  // twice. Keyed by the turn, not the text: "continue" again after the next
  // turn is a fresh offer.
  const offered = threadId && suggestion && suggestedFor ? `${threadId}\n${suggestedFor}` : null;
  const [spent, setSpent] = useState<string | null>(null);
  if (sending && offered && spent !== offered) setSpent(offered);
  if (!threadId || offered === spent) return null;
  return suggestionShown(suggestion, { empty, staged, sending });
}
