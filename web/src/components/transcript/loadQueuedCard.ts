import { chunk } from "~/lib/chunk";

/** The queued card and its editor, fetched on demand (see QueuedPrompts). */
export const queuedCard = chunk(() => import("./QueuedCard").then((m) => m.QueuedCard));

/** For a view about to send into a thread that will queue it: a new thread's
    first message waits in the queue while its harness starts. */
export const preloadQueuedCard = () => void queuedCard.load();
