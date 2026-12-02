import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { fetchWork } from "~/client";
import type { ThreadMeta, WorkPayload } from "~/protocol";

/** Retry delays after a failed read, the last repeating. */
export const RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * When a thread's work is worth reading again: what its list row says about
 * it moved. The list carries all of it, so watching costs nothing.
 */
export function workKey(row: ThreadMeta | undefined): string {
  if (!row) return "";
  const w = row.work;
  return `${row.attention}:${row.headSeq}:${row.awaiting ?? 0}:${w?.a ?? 0},${w?.s ?? 0},${w?.m ?? 0},${w?.w ?? 0},${w?.f ?? 0}`;
}

export interface ThreadWorkResult {
  /** Null until the first read of this thread lands. */
  work: WorkPayload | null;
  /** The latest read failed; another is on its way. */
  failed: boolean;
  /** Read it again now. */
  refetch(): void;
}

interface Loaded {
  threadId: string;
  work: WorkPayload | null;
  failed: boolean;
}

/**
 * A thread's work from GET /api/threads/{id}/work, for a thread whose state
 * the page does not hold (an expanded delegated thread). Read once, and again
 * when its list row (`row`) moves. Null `threadId` reads nothing.
 *
 * At most one read is out: a move while one is out asks again when it lands,
 * rather than aborting it, so a thread that keeps moving on a slow link still
 * gets answers. A failed read is retried, further apart each time, until one
 * lands or the row moves. The payload's workAckSeq is raised to the row's, so
 * a dismissal shows before the next read.
 */
export function useThreadWork(threadId: string | null, row: ThreadMeta | undefined): ThreadWorkResult {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const request = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!threadId) return;
    const controller = new AbortController();
    let inFlight = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async (tries: number) => {
      clearTimeout(timer);
      timer = undefined;
      inFlight = true;
      dirty = false;
      try {
        const work = await fetchWork(threadId, controller.signal);
        if (controller.signal.aborted) return;
        inFlight = false;
        setLoaded({ threadId, work, failed: false });
        if (dirty) void run(0);
      } catch (error) {
        if (controller.signal.aborted) return;
        inFlight = false;
        console.warn("loading a thread's work failed", error);
        setLoaded((prev) => ({ threadId, work: prev?.threadId === threadId ? prev.work : null, failed: true }));
        if (dirty) return void run(0);
        timer = setTimeout(() => void run(tries + 1), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
      }
    };
    request.current = () => {
      if (inFlight) dirty = true;
      else void run(0);
    };
    return () => {
      controller.abort();
      clearTimeout(timer);
      request.current = null;
    };
  }, [threadId]);

  const key = workKey(row);
  useEffect(() => {
    request.current?.();
  }, [threadId, key]);

  const refetch = useCallback(() => request.current?.(), []);
  const ackSeq = row?.workAckSeq ?? 0;
  const mine = loaded && loaded.threadId === threadId ? loaded : null;
  const work = useMemo(() => {
    const w = mine?.work ?? null;
    if (!w || w.workAckSeq >= ackSeq) return w;
    return { ...w, workAckSeq: ackSeq };
  }, [mine?.work, ackSeq]);
  return { work, failed: mine?.failed ?? false, refetch };
}
