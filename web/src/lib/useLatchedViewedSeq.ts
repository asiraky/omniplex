import { useState } from "react";

/**
 * A thread's lastViewedSeq as it was when the thread was opened, held until
 * another thread is: what "Since you last looked" measures from. Opening a
 * thread marks it read at once, so the live value would empty that section
 * the moment it showed; held, what finished while you were away stays for
 * the visit, and what finishes while you watch stays until you leave.
 *
 * Call it where the thread opens (the thread view), not where the Work
 * panel mounts: a panel opened a minute in would latch the value the read
 * report already moved. Undefined until the thread's row says (and on a
 * server too old to); treat that as nothing new.
 */
export function useLatchedViewedSeq(threadId: string | null, lastViewedSeq: number | undefined): number | undefined {
  const [latch, setLatch] = useState({ threadId, seq: lastViewedSeq });
  if (latch.threadId !== threadId || (latch.seq === undefined && lastViewedSeq !== undefined)) {
    // Adjusted during render, so the first render of a new thread already
    // has its own value and never the last thread's.
    const next = { threadId, seq: lastViewedSeq };
    setLatch(next);
    return next.seq;
  }
  return latch.seq;
}
