import { useCallback, useEffect, useRef } from "react";

import { failedAgentUnacked } from "~/lib/work";
import type { Job } from "~/protocol";
import { useLatest } from "~/useLatest";

import { useThread, useThreadStore } from "./threadStore";
import type { WorkAck } from "./workAcks";

/** Dismisses failures, on the row at once (useWire's ackWork). Quiet: a
    clear the user did not ask for says nothing when it does not land. */
export type AckWork = (threadId: string, ack: WorkAck, opts?: { quiet?: boolean }) => void;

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
 * A failed subagent clears itself once the user has seen it: on the next
 * visit to the thread after the one it showed in, or when they send a
 * message there. Never while they are still looking at it for the first
 * time.
 *
 * Opening the thread clears what finished by `latchedViewedSeq`, the read
 * cursor as it was when this visit began (useLatchedViewedSeq): what an
 * earlier visit, on any device, already showed. What failed since stays for
 * this visit. One try per visit and cursor: a clear that does not land is
 * left for the next visit rather than retried in a loop.
 *
 * Returns what to call as a message goes: it clears everything that has
 * failed so far, which is on screen in front of the sender.
 */
export function useClearSeenFailures(
  threadId: string | null,
  latchedViewedSeq: number | undefined,
  workAckSeq: number,
  ackWork: AckWork,
): () => void {
  const store = useThreadStore();
  // A number, so the view rerenders only when there is something to clear,
  // not on every job's progress.
  const due = useThread(
    store,
    useCallback(
      (s) =>
        threadId && s?.threadId === threadId && latchedViewedSeq !== undefined
          ? (seenAck(s.jobs, workAckSeq, latchedViewedSeq)?.seq ?? 0)
          : 0,
      [threadId, latchedViewedSeq, workAckSeq],
    ),
  );
  const tried = useRef("");
  const latest = useLatest({ workAckSeq, ackWork });
  useEffect(() => {
    if (!threadId || !due || latchedViewedSeq === undefined) return;
    const key = `${threadId}:${latchedViewedSeq}:${due}`;
    if (tried.current === key) return;
    tried.current = key;
    const s = store.get();
    const ack = s?.threadId === threadId ? seenAck(s.jobs, latest.current.workAckSeq, latchedViewedSeq) : null;
    if (ack) latest.current.ackWork(threadId, ack, { quiet: true });
  }, [threadId, latchedViewedSeq, due, store, latest]);

  return useCallback(() => {
    const s = store.get();
    if (!threadId || s?.threadId !== threadId) return;
    const ack = seenAck(s.jobs, latest.current.workAckSeq, s.seq);
    if (ack) latest.current.ackWork(threadId, ack, { quiet: true });
  }, [threadId, store, latest]);
}
