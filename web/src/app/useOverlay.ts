import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { Client } from "~/client";
import { toast } from "~/lib/toast";
import type { Wire } from "./useWire";

/**
 * A value shown ahead of the server. Once the server confirms it, it stays
 * only until the next broadcast of the list: the confirmation can arrive
 * before the list that carries the value, and after that list the server's
 * word goes.
 */
type Pending<T> = { value: T; confirmedOn?: readonly unknown[] };

export type OverlayCommand<T> = {
  /** Sends the command that makes `value` the server's. */
  send: (client: Client, id: string, value: T) => Promise<unknown>;
  /** The toast's title when the server refuses it. */
  errorTitle: (value: T) => string;
};

const NONE: ReadonlyMap<string, never> = new Map<string, never>();

/**
 * One per-row value the user has set, shown before the server has it: a
 * thread's title, pin or place, or an agent's pin or place.
 *
 * The value shows at once and stays until the server answers. On a phone the
 * round trip can be seconds, and any broadcast the server sent before
 * it got the command would otherwise put the old value back, which reads as
 * the action not having taken. A failure drops the pending value with a
 * toast, so the list shows whatever the server holds.
 *
 * Each row has at most one command on the wire. The client resends every
 * unanswered command on reconnect and the server runs them concurrently, so
 * two sent together could land in either order. A value set while one is in
 * flight waits for it, and only the latest waiting one is sent. Values are
 * compared with `===`, so `T` should be a primitive.
 *
 * `list` is the wire's own list the values are for (`wire.threads`,
 * `wire.agents`), not whatever list the caller lays `live` over: confirmations
 * are marked against it, since it is the one that changes only when the
 * server speaks.
 *
 * `command` is read when a value is sent; pass a module-level constant.
 */
export function useOverlay<T>(wire: Pick<Wire, "clientRef">, list: readonly unknown[], command: OverlayCommand<T>) {
  const { clientRef } = wire;
  // The latest value asked for, per row, until the server has answered it.
  const wanted = useRef(new Map<string, T>());
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlyMap<string, Pending<T>>>(new Map());
  // The list on screen, for marking which one a confirmation arrived over.
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
    // A confirmed value is dead once a newer list arrives; drop it rather than
    // carry it forever.
    setPending((prev) => {
      let next: Map<string, Pending<T>> | null = null;
      for (const [id, entry] of prev) {
        if (!entry.confirmedOn || entry.confirmedOn === list) continue;
        next ??= new Map(prev);
        next.delete(id);
      }
      return next ?? prev;
    });
  }, [list]);

  const put = useCallback((id: string, entry: Pending<T> | null) => {
    setPending((prev) => {
      const next = new Map(prev);
      if (entry) next.set(id, entry);
      else next.delete(id);
      return next;
    });
  }, []);

  const send = useCallback(
    function send(id: string) {
      if (!wanted.current.has(id)) return;
      const value = wanted.current.get(id) as T;
      inFlight.current.add(id);
      const client = clientRef.current;
      const sent = client
        ? command.send(client, id, value)
        : Promise.reject(new Error("Not connected"));
      sent
        .then(
          () => true,
          (e: Error) => {
            toast.error(command.errorTitle(value), { description: e.message });
            return false;
          },
        )
        .then((saved) => {
          inFlight.current.delete(id);
          if (wanted.current.get(id) !== value) return send(id);
          wanted.current.delete(id);
          put(id, saved ? { value, confirmedOn: listRef.current } : null);
        });
    },
    [clientRef, command, put],
  );

  const set = useCallback(
    (id: string, value: T) => {
      wanted.current.set(id, value);
      put(id, { value });
      if (!inFlight.current.has(id)) send(id);
    },
    [send, put],
  );

  /** The values to show over the list, per row. */
  const live = useMemo((): ReadonlyMap<string, T> => {
    if (pending.size === 0) return NONE;
    const out = new Map<string, T>();
    for (const [id, entry] of pending) {
      if (!entry.confirmedOn || entry.confirmedOn === list) out.set(id, entry.value);
    }
    return out;
  }, [pending, list]);

  return { live, set };
}
