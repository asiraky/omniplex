import { CodeError, type CodeFailure } from "./fetchCode";

export interface Chunk<T> {
  /** What the import gave, once it has arrived. */
  get(): T | undefined;
  /** Starts the import, or joins the one under way. Undefined if it failed. */
  load(): Promise<T | undefined>;
  /** Why the last import failed, until another is under way. */
  failure(): CodeFailure | undefined;
  /** Calls back when it arrives, whoever asked for it. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/**
 * A code-split import fetched once. A failed fetch is forgotten, so the next
 * `load` asks again: on a bad link the first try is often the one that drops.
 */
export function chunk<T>(importer: () => Promise<T>): Chunk<T> {
  let value: T | undefined;
  let loading: Promise<T | undefined> | undefined;
  let failure: CodeFailure | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    failure: () => failure,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load: () => {
      failure = undefined;
      return (loading ??= importer().then(
        (v) => {
          value = v;
          for (const listener of listeners) listener();
          return v;
        },
        (e) => {
          loading = undefined;
          // Code that arrived and would not run is no better for asking again.
          failure = e instanceof CodeError ? e.failure : "gone";
          return undefined;
        },
      ));
    },
  };
}
