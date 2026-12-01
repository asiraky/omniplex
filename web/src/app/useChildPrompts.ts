import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { elicitationDrafts } from "~/lib/elicitationDraft";
import {
  childPrompts,
  pendingKey,
  waitingChildren,
  withoutRequest,
  type ChildPending,
  type ChildPrompt,
} from "~/lib/childPrompts";
import type { ThreadTree } from "~/threadTree";
import { useLatest } from "~/useLatest";

export interface ChildResolvers {
  resolvePermissionIn(threadId: string, requestId: string, outcome: string, optionId: string): Promise<void>;
  resolveElicitationIn(threadId: string, requestId: string, action: string, value: unknown): Promise<void>;
}

export interface ChildPromptControls {
  /** One per direct child waiting on the user, oldest child first. */
  prompts: ChildPrompt[];
  resolvePermission(prompt: ChildPrompt, outcome: string, optionId: string): void;
  resolveElicitation(prompt: ChildPrompt, action: string, value: unknown): void;
}

const EMPTY = new Map<string, ChildPending>();
const RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * The open thread's children's approvals and questions, read for the children
 * the list says are waiting and no others, and answered in the child.
 *
 * A child is read again when its list entry moves (see pendingKey), and once
 * more after an answer to it lands, for a request that was queued behind the
 * one answered. Reads are keyed by child, and a child has one parent, so
 * moving between threads never shows one thread's children under another.
 */
export function useChildPrompts(tree: ThreadTree, parentId: string | null, resolve: ChildResolvers): ChildPromptControls {
  const waiting = useMemo(() => waitingChildren(tree, parentId), [tree, parentId]);
  const [loaded, setLoaded] = useState<ReadonlyMap<string, ChildPending>>(EMPTY);
  // The key each child was last asked at, so a list broadcast that did not
  // touch it asks nothing. Reads of a child are numbered as they start, and a
  // response lands only if it is newer than what is on screen: an older read
  // still shows while a newer one is out, so a child that keeps moving on a
  // slow link is never starved of an answer, but never overwrites a newer one.
  const asked = useRef(new Map<string, string>());
  const started = useRef(new Map<string, number>());
  const shownAt = useRef(new Map<string, number>());
  const retries = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = retries.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  // A child blocked on the user does not move in the list, so a read that
  // failed is not asked again by the list moving: it is retried here, further
  // apart each time, until one lands or a newer read or answer takes over.
  const read = useCallback((id: string) => {
    const attempt = async (tries: number) => {
      const n = (started.current.get(id) ?? 0) + 1;
      started.current.set(id, n);
      const stale = () => n <= (shownAt.current.get(id) ?? 0);
      try {
        const response = await fetch(`/api/threads/${encodeURIComponent(id)}/pending`);
        if (!response.ok) throw new Error(`pending failed (${response.status})`);
        const body = (await response.json()) as Partial<ChildPending>;
        if (stale()) return;
        shownAt.current.set(id, n);
        const pending: ChildPending = {
          pendingPermissions: body.pendingPermissions ?? [],
          pendingElicitations: body.pendingElicitations ?? [],
        };
        elicitationDrafts.keepOnly(id, pending.pendingElicitations.map((e) => e.requestId));
        setLoaded((prev) => new Map(prev).set(id, pending));
      } catch (error) {
        if (stale() || started.current.get(id) !== n) return;
        console.warn("loading a delegated thread's requests failed", error);
        const timer = setTimeout(
          () => {
            retries.current.delete(timer);
            if (started.current.get(id) === n) void attempt(tries + 1);
          },
          RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
        );
        retries.current.add(timer);
      }
    };
    void attempt(0);
  }, []);

  // Nothing read of a child so far lands, and no retry of it fires.
  const drop = useCallback((id: string) => {
    const n = (started.current.get(id) ?? 0) + 1;
    started.current.set(id, n);
    shownAt.current.set(id, n);
  }, []);

  // A string, so the effect reruns when what is waiting moves and not on every
  // list broadcast that hands over equal entries.
  const wanted = waiting.map((t) => `${t.id}=${pendingKey(t)}`).join(" ");
  const waitingNow = useLatest(waiting);
  useEffect(() => {
    // A child that stopped waiting is forgotten, with any read of it still on
    // the way: what it waited on is settled, and showing it again while the
    // child's next request is read would offer an answer to nothing.
    const now = new Set(waitingNow.current.map((t) => t.id));
    for (const id of asked.current.keys()) if (!now.has(id)) asked.current.delete(id);
    for (const id of started.current.keys()) if (!now.has(id)) drop(id);
    setLoaded((prev) => {
      let next: Map<string, ChildPending> | undefined;
      for (const id of prev.keys()) {
        if (now.has(id)) continue;
        next ??= new Map(prev);
        next.delete(id);
      }
      return next ?? prev;
    });
    for (const t of waitingNow.current) {
      const key = pendingKey(t);
      if (asked.current.get(t.id) === key) continue;
      asked.current.set(t.id, key);
      read(t.id);
    }
  }, [wanted, read, drop, waitingNow]);

  const answered = useCallback(
    (prompt: ChildPrompt, send: Promise<void>) => {
      const id = prompt.child.id;
      // Gone from view at once; the read after the answer lands brings back
      // anything still pending, this one too if the answer failed. A read
      // already on its way predates the answer and would put it back.
      drop(id);
      setLoaded((prev) => {
        const cur = prev.get(id);
        return cur ? new Map(prev).set(id, withoutRequest(cur, prompt.request.requestId)) : prev;
      });
      void send.then(() => read(id));
    },
    [read, drop],
  );

  const { resolvePermissionIn, resolveElicitationIn } = resolve;
  const resolvePermission = useCallback(
    (prompt: ChildPrompt, outcome: string, optionId: string) =>
      answered(prompt, resolvePermissionIn(prompt.child.id, prompt.request.requestId, outcome, optionId)),
    [answered, resolvePermissionIn],
  );
  const resolveElicitation = useCallback(
    (prompt: ChildPrompt, action: string, value: unknown) =>
      answered(prompt, resolveElicitationIn(prompt.child.id, prompt.request.requestId, action, value)),
    [answered, resolveElicitationIn],
  );

  const prompts = useMemo(() => childPrompts(waiting, loaded), [waiting, loaded]);
  return { prompts, resolvePermission, resolveElicitation };
}
