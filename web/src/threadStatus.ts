/**
 * What a sidebar row says about its thread, reduced to the one thing the eye
 * needs from a list: is there something here for me?
 *
 * - `busy`: a turn, the workspace lifecycle, or a subagent or monitor the agent
 *   will come back from. Nobody needs to look; the row stays quiet. A live
 *   shell (a dev server) does not count — the server leaves it out. Waiting
 *   on you beats it; so does a done, unless a turn is running. The row's ring
 *   also turns for the threads it delegated (`ringBusy` in lib/work), and
 *   never for a shell or a monitor.
 * - `new`: waiting on you, or done, asking or failing since you last looked.
 *   The server raises those (`doneSeq`, `askSeq`, `failSeq`); the end of a turn
 *   alone is none of them. A pending approval or question counts while it
 *   waits, read or not.
 * - `unread`: something worth reading that nobody has (`updateSeq`), but
 *   nothing done and nobody waiting: a progress note, a loop's report. Worth a
 *   heavier title, not a badge. A thread with nothing read at all (never
 *   opened, or marked unread) reads this way too.
 * - `failed`: the workspace could not be set up or cleaned up.
 * - `quiet`: read, idle, nobody waiting.
 */

import type { ThreadMeta } from "~/protocol";

export type RowStatus = "busy" | "new" | "unread" | "failed" | "quiet";

/** A turn, the workspace lifecycle, or a subagent still out. */
export function busy(s: ThreadMeta) {
  return s.attention === "working" || s.attention === "background";
}

/**
 * The log has moved past what anyone has read, on any paired device.
 * lastViewedSeq is absent on a server that predates it; treating that as seq 0
 * would light every row, so an absent cursor reads as all-read.
 */
export function unread(s: ThreadMeta) {
  return s.lastViewedSeq !== undefined && s.headSeq > s.lastViewedSeq;
}

/** A signal the server raised at `seq` that nobody has read yet. Absent
    cursor reads as all-read, as in `unread`. */
export function signalUnread(s: ThreadMeta, seq: number | undefined) {
  return s.lastViewedSeq !== undefined && (seq ?? 0) > s.lastViewedSeq;
}

/** Blocked on an approval or an answer from the user. */
export function waitsOnUser(t: ThreadMeta): boolean {
  return t.attention === "needs_permission" || t.attention === "needs_answer";
}

/**
 * Waiting on the person: an approval or a question pending, a question asked
 * in prose, or a failure, the last two until someone has read them. A thread
 * at work again has moved on from its failure.
 */
export function wantsYou(s: ThreadMeta) {
  return (
    waitsOnUser(s) ||
    signalUnread(s, s.askSeq) ||
    (!busy(s) && s.attention !== "closed" && signalUnread(s, s.failSeq))
  );
}

export function rowStatus(s: ThreadMeta): RowStatus {
  if (s.attention === "failed") return "failed";
  // Needing you holds whatever else is running: a turn can end on a question
  // with its own subagents still out.
  if (wantsYou(s)) return "new";
  // A running thread's log moves with every token, so it is always unread;
  // announcing that would light every busy row.
  if (s.attention === "working") return "busy";
  // A done is raised with background work still out only when that work
  // predates the request, so it does not hide the done.
  if (signalUnread(s, s.doneSeq)) return "new";
  if (busy(s)) return "busy";
  if (signalUnread(s, s.updateSeq) || (s.lastViewedSeq === 0 && s.headSeq > 0)) return "unread";
  return "quiet";
}

/**
 * Whether a thread in this phase takes a message, or files for one: not once
 * it has closed, nor while its workspace is being cleaned away or has failed.
 * A workspace still being prepared does; only the send waits for it.
 */
export function phaseTakesMessages(phase: string) {
  return !["closed", "cleaning", "provision_failed", "cleanup_failed"].includes(phase);
}

/** How many of these threads would show the `new` badge. The thread on screen
    is being read, so it never counts. */
export function newCount(threads: ThreadMeta[], activeId: string | null) {
  return threads.filter((s) => s.id !== activeId && rowStatus(s) === "new").length;
}

/** How loud a thread's status is: the colour of its dot on the hover card. */
export type AttentionTone = "busy" | "waiting" | "failed" | "quiet";

/**
 * What the thread is doing, in words. The row says it with a ring or a badge;
 * the hover card has room to say which kind of waiting it is. Null when the
 * server sends no attention signal, rather than guessing from the phase.
 */
export function attentionLabel(s: ThreadMeta): { label: string; tone: AttentionTone } | null {
  switch (s.attention) {
    case "working":
      return { label: "Working", tone: "busy" };
    case "background":
      return { label: "Subagents running", tone: "busy" };
    case "needs_permission":
      return { label: "Waiting for permission", tone: "waiting" };
    case "needs_answer":
      return { label: "Waiting for your answer", tone: "waiting" };
    case "needs_prompt":
      // Red only while the failure still stands: a turn that failed and was
      // recovered from, or belonged to a parent, is a fact, not an alarm.
      return s.turnFailed || s.failSeq
        ? { label: "Last turn failed", tone: s.failSeq ? "failed" : "quiet" }
        : { label: "Finished", tone: "quiet" };
    case "failed":
      return { label: "Workspace failed", tone: "failed" };
    case "closed":
      return { label: "Closed", tone: "quiet" };
    default:
      return null;
  }
}
