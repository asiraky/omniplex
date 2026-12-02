import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useThread, useThreadStore } from "~/app/threadStore";
import { stripSegments, threadRollup, workSections } from "~/lib/work";
import type { Job, ThreadState } from "~/protocol";
import type { ThreadTree } from "~/threadTree";

// A phone's way into the Work sheet when nothing runs (spec 6.4, mockup A):
// the strip above the composer is gone, so the header carries "3 new". The
// count is the Work footer's "N new", which needs the thread list and the
// latched lastViewedSeq the thread view holds; the header is its sibling, so
// the thread view puts the count here and the header reads it, by thread.

export type WorkNews = { threadId: string; count: number };

let news: WorkNews | null = null;
const listeners = new Set<() => void>();

function publish(next: WorkNews | null) {
  if (news?.threadId === next?.threadId && news?.count === next?.count) return;
  news = next;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => news;

/** How many things finished since the reader last looked at `threadId`,
    while nothing there runs; 0 when something does, or nobody said. */
export function useWorkNews(threadId: string | null): number {
  const n = useSyncExternalStore(subscribe, snapshot);
  return n && n.threadId === threadId ? n.count : 0;
}

/**
 * What the header's chip says: nothing while the strip shows (it is the way
 * in then), else the length of the Work view's "Since you last looked",
 * the same list its footer counts.
 */
export function newsCount(input: {
  threadId: string;
  tree: ThreadTree;
  jobs: readonly Job[];
  lastViewedSeq: number;
}): number {
  const { threadId, tree, jobs, lastViewedSeq } = input;
  if (stripSegments(threadRollup(tree, threadId)).length > 0) return 0;
  return workSections({
    threadId,
    tree,
    jobs,
    pending: [],
    workAckSeq: tree.byId.get(threadId)?.workAckSeq ?? 0,
    lastViewedSeq,
    historyCount: 0,
    now: Date.now(),
  }).sinceLastLooked.length;
}

const NO_JOBS: Job[] = [];

/** Puts the open thread's count where the header reads it, for as long as
    it is mounted. Renders nothing; its own subscription to the jobs keeps a
    job's progress from rerendering the view around it. */
export function WorkNewsSource(props: { threadId: string; tree: ThreadTree; lastViewedSeq: number }) {
  const { threadId, tree, lastViewedSeq } = props;
  // The store still holds the last thread for a moment after a switch.
  const jobs = useThread(useThreadStore(), (s: ThreadState | null) => (s?.threadId === threadId ? s.jobs : NO_JOBS));
  const count = useMemo(() => newsCount({ threadId, tree, jobs, lastViewedSeq }), [threadId, tree, jobs, lastViewedSeq]);
  useEffect(() => {
    publish({ threadId, count });
  }, [threadId, count]);
  useEffect(
    () => () => {
      if (news?.threadId === threadId) publish(null);
    },
    [threadId],
  );
  return null;
}
