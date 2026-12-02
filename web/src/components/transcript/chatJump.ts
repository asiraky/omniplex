import type { ThreadMatch } from "~/lib/threadFind";

// "Show in chat" starts outside the transcript (the strip above the composer,
// the Work panel) and ends in it. The transcript on screen leaves its way of
// jumping here for them.

/** Brings an item into view, loading what is above the window first. False
    when that could not be loaded. */
export type ChatJump = (to: ThreadMatch) => Promise<boolean>;

let offered: { threadId: string; jump: ChatJump } | null = null;

/** Offers `jump` for `threadId` until the returned function is called. */
export function offerChatJump(threadId: string, jump: ChatJump): () => void {
  const mine = { threadId, jump };
  offered = mine;
  return () => {
    if (offered === mine) offered = null;
  };
}

/** The way into `threadId`'s transcript, while it is the one on screen. */
export function chatJump(threadId: string): ChatJump | undefined {
  return offered?.threadId === threadId ? offered.jump : undefined;
}
