import { useEffect } from "react";

import { LoadingBar } from "~/components/LoadingBar";
import { chunk } from "~/lib/chunk";
import type { WorkNode } from "~/lib/work";
import { useChunk, useIdlePrefetch } from "~/useChunk";

const code = chunk(() => import("./showInChat"));

type State = Parameters<typeof import("./showInChat").showInChat>[1];

/**
 * Carries out "Show in chat" for `node`, from the strip and the Work panel.
 * It runs once the code is in and whatever covered the transcript has gone;
 * until then a bar says how the download is going.
 */
export function ShowInChat({
  threadId,
  node,
  getState,
  onDone,
}: {
  threadId: string;
  node: WorkNode | null;
  getState: () => State;
  onDone: () => void;
}) {
  useIdlePrefetch(code);
  const { loaded, ...load } = useChunk(code, !!node);
  useEffect(() => {
    if (!loaded || !node) return;
    onDone();
    void loaded.showInChat(threadId, getState(), node);
  }, [loaded, node, threadId, getState, onDone]);
  if (!node || loaded) return null;
  return <LoadingBar {...load} what="where this started" onClose={onDone} />;
}
