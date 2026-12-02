import { useCallback, useEffect, useRef, useState } from "react";

import { toast } from "~/lib/toast";
import { useLatest } from "~/useLatest";

import type { Wire } from "./useWire";

/** How far into a thread this page has looked, as reported. */
export interface Seen {
  threadId: string;
  seq: number;
}

/** The thread's log holds nothing past what this page has looked at. */
export function caughtUp(seen: Seen | null, threadId: string, headSeq: number) {
  return seen?.threadId === threadId && headSeq <= seen.seq;
}

/**
 * Read and unread, reported to the server so paired devices agree: read on
 * open, and the explicit flag either way from a row's context menu.
 *
 * `onScreen` is whether the open thread is actually in front of the user. A
 * thread behind a phone's open drawer, the panel or a full-page screen, or in
 * a background tab, is open but unread: a turn ending there earns the same
 * marker as anywhere else, and the read goes out once it comes into view.
 *
 * `seen` is the last read this page reported. The sidebar trusts it over the
 * server's cursor for the open thread: a turn the user watched end is not news
 * in the drawer opened straight after, while the report is still on its way
 * over a slow connection.
 */
export function useReadState(wire: Wire, activeId: string | null, onScreen: boolean) {
  const { clientRef, threadStore, threads } = wire;
  const online = wire.status === "online";
  // Read-on-open. The report carries the seq this page holds, not the
  // server's head: events landing mid-report stay unread. Gated on the phase:
  // while a turn streams, every event bumps seq, and re-reporting each one
  // would chatter on exactly the connections we care about. The turn
  // finishing flips the phase and sends one report for the whole turn.
  //
  // A report counts as sent from the moment it goes out, so a slow ack never
  // doubles it. One that fails is forgotten again and goes out on the next
  // chance: the socket coming back, a frame, or the thread coming on screen.
  // The client already resends in-flight commands across a reconnect, so a
  // failure here means it gave up on one (the socket stayed dead past its
  // deadline), the server refused it, or there was no client to send it.
  const viewedReported = useRef<Record<string, number>>({});
  // Threads whose last report failed and has not gone out again.
  const lost = useRef(new Set<string>());
  const [seen, setSeen] = useState<Seen | null>(null);
  // One chain of read-state commands per thread. The server runs each
  // connection's commands in independent goroutines, so two frames sent
  // back-to-back can execute in either order, and "mark unread" losing to an
  // in-flight read-on-open report would silently undo the user's click.
  // Sending each command only after the previous one's ack pins the order.
  const readStateQueue = useRef<Record<string, Promise<unknown>>>({});
  const sendReadState = useCallback(
    (threadId: string, command: string, args: object) => {
      const next = (readStateQueue.current[threadId] ?? Promise.resolve()).then(() => {
        const client = clientRef.current;
        if (!client) throw new Error("Not connected.");
        return client.command(command, args);
      });
      // Swallowed here so the chain survives a failure; callers hang their own
      // error handling off the returned promise.
      readStateQueue.current[threadId] = next.catch(() => {});
      return next;
    },
    [clientRef],
  );
  const report = useCallback(() => {
    const state = threadStore.get();
    if (!state || state.threadId !== activeId) return;
    if (state.phase === "turn" || state.phase === "provisioning" || state.phase === "cleaning")
      return;
    const { threadId, seq } = state;
    if (seq <= (viewedReported.current[threadId] ?? 0)) return;
    viewedReported.current[threadId] = seq;
    lost.current.delete(threadId);
    setSeen({ threadId, seq });
    sendReadState(threadId, "mark_thread_viewed", { threadId, seq }).catch(() => {
      // Nothing to tell the user: the dot clears when the retry lands. Only
      // this report is forgotten: a later one already covers it, and a mark
      // unread since has cleared the slot itself.
      if (viewedReported.current[threadId] !== seq) return;
      delete viewedReported.current[threadId];
      lost.current.add(threadId);
    });
  }, [activeId, threadStore, sendReadState]);
  // It watches every frame, seq included, so it subscribes to the store rather
  // than selecting from it: a selection that changes with every frame would
  // rerender the app for each one, only to run this.
  useEffect(() => {
    if (!onScreen) return;
    report();
    return threadStore.subscribe(report);
  }, [onScreen, threadStore, report]);
  // The socket coming back resends a lost report, and only that: a thread
  // marked unread while open has an empty slot too, and a reconnect is not the
  // user looking at it.
  useEffect(() => {
    if (online && onScreen && activeId && lost.current.has(activeId)) report();
  }, [online, onScreen, activeId, report]);

  // The explicit flag back the other way, from the row's context menu.
  // Fire-and-forget like the label mutations: the threads broadcast is the
  // authoritative answer. Every sidebar row takes this, so it reads the list
  // through a ref instead of changing with each broadcast and re-rendering
  // every memoised row.
  const threadsRef = useLatest(threads);
  const setThreadUnread = useCallback(
    (threadId: string, unread: boolean) => {
      if (unread) {
        // Forget what this page reported, or `report` would treat the
        // current head as already-sent and never re-mark it read.
        delete viewedReported.current[threadId];
        lost.current.delete(threadId);
        setSeen((s) => (s?.threadId === threadId ? null : s));
        sendReadState(threadId, "mark_thread_unread", { threadId }).catch((e) => {
          toast.error("Could not mark that thread unread", { description: e.message });
        });
        return;
      }
      const head = threadsRef.current.find((s) => s.id === threadId)?.headSeq ?? 0;
      sendReadState(threadId, "mark_thread_viewed", { threadId, seq: head }).catch((e) => {
        toast.error("Could not mark that thread read", { description: e.message });
      });
    },
    [threadsRef, sendReadState],
  );

  return { setThreadUnread, seen };
}
