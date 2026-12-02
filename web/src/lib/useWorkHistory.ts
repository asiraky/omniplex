import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { fetchWorkHistory } from "~/client";
import type { WorkHistoryTurn } from "~/protocol";

import { mergeHistory } from "./work";

export interface WorkHistory {
  /** Every page read so far, joined: newest turn first. */
  turns: WorkHistoryTurn[];
  /** A page is on its way. */
  loading: boolean;
  /** The latest page failed; `more()` asks for it again. */
  failed: boolean;
  /** The oldest page has been read. */
  done: boolean;
  /** Read the next (older) page; the newest on the first call. Does nothing
      while one is on its way or after the last. */
  more(): void;
}

interface Pages {
  threadId: string | null;
  turns: WorkHistoryTurn[];
  nextBefore?: number;
  loading: boolean;
  failed: boolean;
  done: boolean;
  /** Whether a page has been read at all, so the first `more()` asks
      without a cursor. */
  started: boolean;
}

const fresh = (threadId: string | null): Pages => ({
  threadId,
  turns: [],
  loading: false,
  failed: false,
  done: false,
  started: false,
});

/**
 * A thread's finished jobs, paged from GET /work/history on demand: nothing
 * is read until `more()`. Starts over, with whatever was out dropped, when
 * the thread changes.
 */
export function useWorkHistory(threadId: string | null): WorkHistory {
  const [pages, setPages] = useState<Pages>(() => fresh(threadId));
  const current = pages.threadId === threadId ? pages : fresh(threadId);
  // What `more` reads: the rendered pages, or the page it just started when
  // that has not rendered yet, so a second tap does not ask twice.
  const state = useRef(current);
  useLayoutEffect(() => {
    state.current = current;
  });
  const controller = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      controller.current?.abort();
      controller.current = null;
    },
    [threadId],
  );

  const more = useCallback(() => {
    const s = state.current;
    if (!s.threadId || s.loading || s.done) return;
    const id = s.threadId;
    const c = new AbortController();
    controller.current?.abort();
    controller.current = c;
    const loading = { ...s, loading: true, failed: false };
    state.current = loading;
    setPages(loading);
    fetchWorkHistory(id, s.started ? s.nextBefore : undefined, c.signal).then(
      (page) => {
        if (c.signal.aborted) return;
        setPages((prev) =>
          prev.threadId !== id
            ? prev
            : {
                ...prev,
                turns: mergeHistory(prev.turns, page),
                nextBefore: page.nextBefore,
                loading: false,
                done: page.nextBefore === undefined,
                started: true,
              },
        );
      },
      (error) => {
        if (c.signal.aborted) return;
        console.warn("loading a thread's work history failed", error);
        setPages((prev) => (prev.threadId !== id ? prev : { ...prev, loading: false, failed: true }));
      },
    );
  }, []);

  return { turns: current.turns, loading: current.loading, failed: current.failed, done: current.done, more };
}
