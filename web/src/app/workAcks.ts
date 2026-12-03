import type { ThreadMeta, ThreadWork } from "~/protocol";

/** A dismissal the server has not confirmed yet: the thread's workAckSeq
    raised to `seq`, leaving `failedLeft` failures. */
export interface WorkAck {
  seq: number;
  failedLeft: number;
}

/** Dismisses failures, on the row at once (useWire's ackWork). Quiet: a
    clear the user did not ask for says nothing when it does not land. */
export type AckWork = (threadId: string, ack: WorkAck, opts?: { quiet?: boolean }) => void;

/** Acks sent, by thread, until a list frame shows the server caught up. */
export type WorkAcks = Map<string, WorkAck>;

/** A rollup with its failed count capped, dropping what is zero, and the
    whole rollup when nothing is left. */
function capFailed(work: ThreadWork | undefined, failedLeft: number): ThreadWork | undefined {
  if (!work?.f || work.f <= failedLeft) return work;
  const next: ThreadWork = { ...work, f: failedLeft || undefined };
  if (!next.f) delete next.f;
  return Object.values(next).some((n) => n) ? next : undefined;
}

/**
 * The list with each unconfirmed ack applied to its row, so a dismissal
 * shows before the server's row does and is not undone by a frame the server
 * sent before it took the ack. An ack whose row has caught up (or gone) is
 * dropped from `acks` here, in place: from then on the server's row is the
 * truth. The same list when no row changes.
 */
export function holdAcks(list: ThreadMeta[], acks: WorkAcks): ThreadMeta[] {
  if (acks.size === 0) return list;
  const ids = new Set(list.map((t) => t.id));
  for (const id of acks.keys()) if (!ids.has(id)) acks.delete(id);
  let out: ThreadMeta[] | undefined;
  list.forEach((t, i) => {
    const ack = acks.get(t.id);
    if (!ack) return;
    if ((t.workAckSeq ?? 0) >= ack.seq) {
      acks.delete(t.id);
      return;
    }
    out ??= [...list];
    out[i] = { ...t, workAckSeq: ack.seq, work: capFailed(t.work, ack.failedLeft) };
  });
  return out ?? list;
}

/** Record an ack, keeping the furthest one per thread. */
export function addAck(acks: WorkAcks, threadId: string, ack: WorkAck) {
  const had = acks.get(threadId);
  if (!had || ack.seq > had.seq) acks.set(threadId, ack);
}
