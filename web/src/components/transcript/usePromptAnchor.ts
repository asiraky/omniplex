import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Lifts a prompt the reader just sent to the top of the view.
 *
 * Only a prompt that arrived while this thread was already on screen is one
 * the reader just sent. Opening a thread, or switching between two, also
 * changes the newest prompt — the whole transcript arrives at once — and
 * yanking the view then would be moving a transcript nobody asked to move.
 * Which is why the thread is remembered separately from the prompt: a
 * thread first seen with no prompt in it at all still anchors the first one
 * it gets.
 *
 * Prompts are told apart by their key (promptKey), which a sent prompt has
 * from the moment it is drawn from the outbox: the lift happens then, once,
 * and the server's copy taking its place is not a new prompt. A prompt that
 * is newest again because the one after it went (a send that failed, a
 * rewind) was seen already, and the view stays where it is. One that went is
 * forgotten, so a retry under the same id lifts again.
 */
export function usePromptAnchor(
  scrollerRef: RefObject<HTMLDivElement | null>,
  threadId: string,
  lastPromptID: string | undefined,
  anchorTo: (el: HTMLElement | null) => void,
) {
  const seenThread = useRef<string>(undefined);
  const seenPrompt = useRef<string>(undefined);
  const seen = useRef(new Set<string>());
  useLayoutEffect(() => {
    const find = (id: string) =>
      scrollerRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`) ?? null;
    const fresh = seenThread.current !== threadId;
    const prev = seenPrompt.current;
    seenThread.current = threadId;
    seenPrompt.current = lastPromptID;
    if (fresh) seen.current = new Set();
    if (prev !== undefined && prev !== lastPromptID && !find(prev)) seen.current.delete(prev);
    if (!lastPromptID || seen.current.has(lastPromptID)) return;
    seen.current.add(lastPromptID);
    if (fresh) return;
    anchorTo(find(lastPromptID));
  }, [threadId, lastPromptID, anchorTo, scrollerRef]);
}
