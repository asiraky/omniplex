import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import type { Chunk } from "~/lib/chunk";
import { recover } from "~/lib/codeRemedy";
import type { CodeFailure } from "~/lib/fetchCode";

/**
 * Fetches code-split chunks once the page has settled, so the first time one
 * is needed it is usually already in. Pass module-level chunks: the fetch
 * starts again whenever the list changes.
 */
export function useIdlePrefetch(...chunks: Chunk<unknown>[]) {
  useEffect(() => {
    const prefetch = () => {
      for (const c of chunks) void c.load();
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(prefetch, { timeout: 5000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(prefetch, 2000);
    return () => clearTimeout(id);
  }, chunks);
}

/**
 * A chunk's value while `active`, fetching it if it is not in yet. `loaded`
 * is there on the first render once the code has arrived, so a prefetched
 * chunk never shows its placeholder, and wherever else it is waited for, one
 * successful fetch does for all. A failure is forgotten, and the fetch
 * tried again, each time `active` turns on and when the browser comes back
 * online. `retry` is for the user to do the same, or to reload the page when
 * only that can help.
 */
export function useChunk<T>(chunk: Chunk<T>, active = true) {
  const loaded = useSyncExternalStore(chunk.subscribe, chunk.get);
  const [seenActive, setSeenActive] = useState(active);
  const [failed, setFailed] = useState<CodeFailure>();
  const [attempt, setAttempt] = useState(0);
  if (seenActive !== active) {
    setSeenActive(active);
    if (active) setFailed(undefined);
  }
  useEffect(() => {
    if (!active || loaded) return;
    let live = true;
    void chunk.load().then((c) => {
      if (live && !c) setFailed(chunk.failure() ?? "offline");
    });
    return () => {
      live = false;
    };
  }, [active, loaded, chunk, attempt]);
  const retry = useCallback(
    () =>
      recover(failed, () => {
        setFailed(undefined);
        setAttempt((n) => n + 1);
      }),
    [failed],
  );
  useEffect(() => {
    if (failed !== "offline") return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [failed, retry]);
  return { loaded, failed, retry };
}

/** Where a load that has not finished stands: what a placeholder draws, and does. */
export type LoadState = { failed: CodeFailure | undefined; retry: () => void };
