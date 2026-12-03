import { useCallback, useEffect, useRef, useState } from "react";

import { failedAgentUnacked } from "~/lib/work";
import type { Job } from "~/protocol";
import { useLatest } from "~/useLatest";

import { useThread, useThreadStore } from "./threadStore";
import type { AckWork, WorkAck } from "./workAcks";

/**
 * The ack that clears the failures the user has already seen: those that
 * finished at or before `upTo`. Null when none has. `failedLeft` is the
 * failures after `upTo`, which stay until they are seen in turn.
 */
export function seenAck(jobs: readonly Job[], workAckSeq: number, upTo: number): WorkAck | null {
  const open = jobs.filter((j) => failedAgentUnacked(j, workAckSeq));
  const seen = open.filter((j) => j.finishedSeq! <= upTo);
  if (!seen.length) return null;
  return { seq: Math.max(...seen.map((j) => j.finishedSeq!)), failedLeft: open.length - seen.length };
}

/**
 * How far each thread's state had got while it was on screen in this page.
 * Seen, even where the read cursor held back (it does not move during a
 * turn).
 */
const onScreenUpTo = new Map<string, number>();

/** Forgets what this page has shown. For tests. */
export function forgetOnScreen() {
  onScreenUpTo.clear();
}

/**
 * A failed subagent clears itself once the user has seen it: on the next
 * visit to the thread after the one it showed in, or when they send a
 * message there. Never while they are still looking at it for the first
 * time.
 *
 * A visit begins when the thread opens or comes back on screen (the tab
 * shown again, the phone unlocked). It clears what an earlier visit already
 * showed: up to `latchedViewedSeq`, the read cursor as it was when the
 * thread opened, which covers any device, and up to what this page had on
 * screen before this visit. What failed since stays for this visit. One try
 * per visit: a clear that does not land is left for the next one rather
 * than retried in a loop.
 *
 * Returns what to call as a message goes: it clears everything that has
 * failed so far, which is on screen in front of the sender.
 */
export function useClearSeenFailures(
  threadId: string | null,
  onScreen: boolean,
  latchedViewedSeq: number | undefined,
  workAckSeq: number,
  ackWork: AckWork,
): () => void {
  const store = useThreadStore();

  // Taken as the visit begins, during render, so it holds only what earlier
  // visits recorded and never this one's own.
  const [latch, setVisit] = useState(() => ({ threadId, onScreen, earlier: shownBefore(threadId), n: 0 }));
  let visit = latch;
  if (latch.threadId !== threadId || latch.onScreen !== onScreen) {
    visit = { threadId, onScreen, earlier: shownBefore(threadId), n: latch.n + 1 };
    setVisit(visit);
  }

  useEffect(() => {
    if (!threadId || !onScreen) return;
    const record = () => {
      const s = store.get();
      if (s?.threadId === threadId) onScreenUpTo.set(threadId, Math.max(shownBefore(threadId), s.seq));
    };
    record();
    return store.subscribe(record);
  }, [threadId, onScreen, store]);

  const upTo = latchedViewedSeq === undefined ? undefined : Math.max(latchedViewedSeq, visit.earlier);
  // A number, so the view rerenders only when there is something to clear,
  // not on every job's progress.
  const due = useThread(
    store,
    useCallback(
      (s) =>
        threadId && s?.threadId === threadId && upTo !== undefined
          ? (seenAck(s.jobs, workAckSeq, upTo)?.seq ?? 0)
          : 0,
      [threadId, upTo, workAckSeq],
    ),
  );
  const tried = useRef("");
  const latest = useLatest({ workAckSeq, ackWork });
  useEffect(() => {
    if (!threadId || !onScreen || !due || upTo === undefined) return;
    const key = `${visit.n}:${upTo}:${due}`;
    if (tried.current === key) return;
    tried.current = key;
    const s = store.get();
    const ack = s?.threadId === threadId ? seenAck(s.jobs, latest.current.workAckSeq, upTo) : null;
    if (ack) latest.current.ackWork(threadId, ack, { quiet: true });
  }, [threadId, onScreen, visit.n, upTo, due, store, latest]);

  return useCallback(() => {
    const s = store.get();
    if (!threadId || s?.threadId !== threadId) return;
    const ack = seenAck(s.jobs, latest.current.workAckSeq, s.seq);
    if (ack) latest.current.ackWork(threadId, ack, { quiet: true });
  }, [threadId, store, latest]);
}

function shownBefore(threadId: string | null) {
  return (threadId && onScreenUpTo.get(threadId)) || 0;
}
