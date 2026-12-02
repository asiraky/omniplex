import { useCallback, useMemo, useSyncExternalStore } from "react";

import type { Attachment } from "~/lib/attachments";
import type { Delivery } from "~/protocol";

/** What a send carries: enough to send it again under the same id. */
export interface OutboxSend {
  commandId: string;
  threadId: string;
  /** The trimmed text that was sent. */
  text: string;
  /** The ready attachments that went with it. */
  attachments: Attachment[];
  /** Steer or queue, when the person picked one for a prompt sent mid-turn. */
  delivery?: Delivery;
}

interface Sent extends OutboxSend {
  /** When it was last sent, in ms. Orders the entries again after a reload,
      and tells a send another tab is still waiting on from an abandoned one. */
  sentAt: number;
}

export interface PendingSend extends Sent {
  status: "pending";
}

/** Sent while some of its files were still uploading: held here, under the
    id it will go with, until they are all up. Nothing has gone to the server
    yet, so nothing resends it. */
export interface WaitingSend extends Sent {
  status: "waiting";
}

export interface FailedSend extends Sent {
  status: "failed";
  reason: string;
  /** It never went, and sending it again as it stands would be wrong: a file
      it carried did not upload, so it would go without it, or its files came
      to more than a message may carry. The fix is made in the composer it came
      back to, and the send from there is a new one. */
  cannotRetry?: true;
  /** The note was put away. The entry stays, so sending the same message
      again is still a retry under its id rather than a second prompt. */
  dismissed?: boolean;
}

/** The server acked it, but its own copy (the user item or queued prompt
    carrying this commandId) may not be in the thread state yet: the ack and
    the event travel separately. Held so the transcript keeps drawing it until
    that copy replaces it, then dropped. Lives in memory only: never stored,
    never resent. */
export interface AckedSend extends Sent {
  status: "acked";
  ackedAt: number;
}

export type OutboxEntry = PendingSend | WaitingSend | AckedSend | FailedSend;

/** What the transcript draws: every send not failed. */
export type ShownSend = PendingSend | WaitingSend | AckedSend;

/** How long an acked send waits for the server's copy before it goes anyway:
    the thread was left, or the copy landed outside the loaded window. */
export const ACKED_EXPIRY_MS = 30_000;

export type Outbox = ReturnType<typeof createOutbox>;

/**
 * The prompts sent but not yet in the thread state, keyed by commandId.
 *
 * Sending clears the composer straight away, so until the server confirms the
 * prompt this is the only copy of what was typed. A send that fails, or whose
 * connection is found dead before it is answered, is marked failed here
 * rather than dropped, and its text goes back to the composer. An acked one
 * stays, as acked, until the transcript sees the server's copy and drops it.
 *
 * Held outside React state like the drafts: it changes once per send and once
 * per ack, and only the thread showing a failure needs to rerender for it.
 */
export function createOutbox(initial: readonly OutboxEntry[] = []) {
  let entries: readonly OutboxEntry[] = initial.slice();
  const listeners = new Set<() => void>();

  const set = (next: readonly OutboxEntry[]) => {
    entries = next;
    for (const listener of listeners) listener();
  };

  const replace = (found: OutboxEntry, next: OutboxEntry) =>
    set(entries.map((e) => (e === found ? next : e)));

  const put = (
    { commandId, threadId, text, attachments, delivery }: OutboxSend,
    status: "pending" | "waiting",
  ) => {
    const fresh: PendingSend | WaitingSend = {
      commandId,
      threadId,
      text,
      attachments,
      ...(delivery ? { delivery } : {}),
      status,
      sentAt: Date.now(),
    };
    set([...entries.filter((e) => e.commandId !== commandId), fresh]);
  };

  const remove = (commandId: string) => {
    const found = entries.find((e) => e.commandId === commandId);
    if (found) set(entries.filter((e) => e !== found));
    return found;
  };

  /** Gone for good, once the server's copy shows the pictures: a failed
      send's previews went back to the composer with it, and a waiting one's
      chips may still be uploading, so only these let theirs go. */
  const drop = (commandId: string) => {
    const found = remove(commandId);
    if (found?.status === "acked" || found?.status === "pending") {
      for (const a of found.attachments) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    return found;
  };

  /** Goes on its own if the server's copy never shows. Only this entry: a
      later one under the same id has its own clock. */
  const expire = (acked: AckedSend) =>
    setTimeout(() => {
      if (entries.includes(acked)) drop(acked.commandId);
    }, ACKED_EXPIRY_MS);

  return {
    get: () => entries,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** A retry sends under the same commandId, so it replaces the failed entry
        and moves to the end: it is now the latest send. A waiting send turns
        pending the same way once its files are up. */
    add: (send: OutboxSend) => put(send, "pending"),
    /** A send held back for its uploads. */
    wait: (send: OutboxSend) => put(send, "waiting"),
    /** Whether the thread has a send held back for its uploads. */
    isWaiting: (threadId: string) =>
      entries.some((e) => e.threadId === threadId && e.status === "waiting"),
    /** The server has it. A pending or waiting send turns acked and stays
        drawn until its copy lands; a failed one, whose text is already back
        in the composer, goes. Returns what it became, or undefined when
        there was nothing to ack. */
    ack: (commandId: string): OutboxEntry | undefined => {
      const found = entries.find((e) => e.commandId === commandId);
      if (!found || found.status === "acked") return undefined;
      if (found.status === "failed") return remove(commandId);
      const acked: AckedSend = { ...found, status: "acked", ackedAt: Date.now() };
      replace(found, acked);
      expire(acked);
      return acked;
    },
    /** The new thread's first message, which went with create_thread: the
        server has it already, so it goes in acked. */
    handover: ({ commandId, threadId, text, attachments, delivery }: OutboxSend) => {
      const now = Date.now();
      const acked: AckedSend = {
        commandId,
        threadId,
        text,
        attachments,
        ...(delivery ? { delivery } : {}),
        status: "acked",
        sentAt: now,
        ackedAt: now,
      };
      set([...entries.filter((e) => e.commandId !== commandId), acked]);
      expire(acked);
    },
    /** Removes the entry whatever its state, as the server's copy replaces
        it in the transcript. */
    drop,
    /** Returns the entry only on the step to failed, from pending or waiting.
        Two sends under the same id can both report a failure; the text must go
        back to the composer once, not twice. A send that waited on its uploads
        fails with its files as they came out, the failed ones marked, which is
        how they go back to the composer. An acked send cannot fail: the
        server has it. */
    fail: (
      commandId: string,
      reason: string,
      opts: { cannotRetry?: boolean; attachments?: Attachment[] } = {},
    ) => {
      const found = entries.find((e) => e.commandId === commandId);
      if (!found || found.status === "failed" || found.status === "acked") return undefined;
      const failed: FailedSend = {
        ...found,
        status: "failed",
        reason,
        ...(opts.attachments ? { attachments: opts.attachments } : {}),
        ...(opts.cannotRetry ? { cannotRetry: true as const } : {}),
      };
      replace(found, failed);
      return failed;
    },
    dismiss: (commandId: string) => {
      const found = entries.find((e) => e.commandId === commandId);
      if (found?.status !== "failed" || found.dismissed) return;
      replace(found, { ...found, dismissed: true });
    },
    /** A new send from the thread supersedes the note about the old one: its
        text is already back in the composer, which is what got sent. */
    takeFailed: (threadId: string) => {
      const isTaken = (e: OutboxEntry): e is FailedSend =>
        e.threadId === threadId && e.status === "failed";
      const taken = entries.filter(isTaken);
      if (taken.length) set(entries.filter((e) => !isTaken(e)));
      return taken;
    },
    prune: (live: (threadId: string) => boolean) => {
      const kept = entries.filter((e) => live(e.threadId));
      if (kept.length !== entries.length) set(kept);
    },
  };
}

/**
 * The thread's most recent failure still showing its note, rerendering only
 * when it changes.
 * Entries are replaced rather than mutated, so an unrelated ack or send hands
 * back the same object and React skips the render.
 */
export function useFailedSend(outbox: Outbox, threadId: string | null) {
  const snapshot = useCallback((): FailedSend | undefined => {
    if (!threadId) return undefined;
    const all = outbox.get();
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i];
      if (e.threadId === threadId && e.status === "failed" && !e.dismissed) return e;
    }
    return undefined;
  }, [outbox, threadId]);
  return useSyncExternalStore(outbox.subscribe, snapshot, snapshot);
}

/**
 * Whether the thread has a send held back for its uploads, rerendering only
 * when that flips. A second send from the thread would overtake it, so the
 * composer holds its own send until this clears.
 */
export function useWaitingSend(outbox: Outbox, threadId: string | null) {
  const snapshot = useCallback(() => !!threadId && outbox.isWaiting(threadId), [outbox, threadId]);
  return useSyncExternalStore(outbox.subscribe, snapshot, snapshot);
}

const NO_SENDS: readonly ShownSend[] = [];

/**
 * The thread's sends not failed, in send order, for the transcript to draw
 * until the server's copy of each lands. The same array comes back until that
 * list changes, so a send on another thread does not rerender this one.
 */
export function useSends(outbox: Outbox, threadId: string | null): readonly ShownSend[] {
  const snapshot = useMemo(() => {
    let last = NO_SENDS;
    return (): readonly ShownSend[] => {
      if (!threadId) return NO_SENDS;
      const next = outbox
        .get()
        .filter((e): e is ShownSend => e.threadId === threadId && e.status !== "failed");
      const same = next.length === last.length && next.every((e, i) => e === last[i]);
      if (!same) last = next.length ? next : NO_SENDS;
      return last;
    };
  }, [outbox, threadId]);
  return useSyncExternalStore(outbox.subscribe, snapshot, snapshot);
}
