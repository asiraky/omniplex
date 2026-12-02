type QueuedCardModule = typeof import("./QueuedCard");

let loaded: QueuedCardModule | undefined;

/** The queued card and its editor, fetched on demand (see QueuedPrompts). */
export const loadQueuedCard = () =>
  import("./QueuedCard").then((m) => {
    loaded = m;
    return m;
  });

/** For React.lazy: once fetched, a thenable that answers as it is asked, so
    the first card renders in the frame it is sent rather than suspending a
    tick and waiting out Suspense's reveal throttle behind the composer. */
export const queuedCardModule = (): Promise<{ default: QueuedCardModule["QueuedCard"] }> => {
  if (loaded) {
    const value = { default: loaded.QueuedCard };
    // lazy is typed for a Promise but only calls `then`, and a Promise's
    // never answers in the same tick.
    const now = { then: (done) => Promise.resolve(done ? done(value) : value) } as PromiseLike<typeof value>;
    return now as Promise<typeof value>;
  }
  return loadQueuedCard().then((m) => ({ default: m.QueuedCard }));
};

/** For a view about to send into a thread that will queue it: a new thread's
    first message waits in the queue while its harness starts. */
export const preloadQueuedCard = () => void loadQueuedCard();
