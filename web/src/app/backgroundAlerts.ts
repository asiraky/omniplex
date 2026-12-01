/**
 * When a thread you are not looking at deserves a toast, and what it says.
 * The rule is a diff between two sightings of the same thread's meta, so it
 * fires on the change and never on a state the thread was already in.
 *
 * Two things are worth it: the thread needs you, or it is done with what you
 * asked. The end of a turn alone is neither. A loop ticking over, or a parent
 * whose turn ends while its delegated threads still run, has not finished
 * anything; the server says when a request has settled by moving `doneSeq`.
 */

import type { AlertSound } from "~/lib/alertSound";
import type { ThreadMeta } from "~/protocol";

export type AlertKind = "finished" | "failed" | "permission" | "question";

export interface Alert {
  kind: AlertKind;
}

/**
 * What changed between the last sighting of a thread and this one that is
 * worth interrupting for, or null.
 *
 * A first sighting never alerts: on load, or for a thread just created, there
 * is no "before" to have changed from. A waiting state alerts on arrival only,
 * so a thread sitting on an approval says so once, and it does whatever else
 * is running. Done alerts when `doneSeq` moves on: once per request the person
 * sent, when the thread and everything it delegated has stopped. A thread that
 * leaves an approval for needs_prompt was answered by someone, maybe on another
 * device, and is not news unless that also settled the request. If one sighting
 * carries both, the thread needing you is the louder of the two.
 */
export function alertFor(prev: ThreadMeta | undefined, next: ThreadMeta): Alert | null {
  if (!prev) return null;
  const was = prev.attention;
  switch (next.attention) {
    case "needs_permission":
      if (was !== "needs_permission") return { kind: "permission" };
      break;
    case "needs_answer":
      if (was !== "needs_answer") return { kind: "question" };
      break;
    case "failed":
      if (was !== "failed") return { kind: "failed" };
      break;
  }
  if ((next.doneSeq ?? 0) > (prev.doneSeq ?? 0)) {
    return { kind: next.turnFailed ? "failed" : "finished" };
  }
  return null;
}

export interface AlertToast {
  variant: "success" | "error" | "warning";
  title: string;
  /** The thread's name, as the tab title shows it. */
  description: string;
  sound: AlertSound;
  /** How long it stays up, in ms. */
  duration: number;
}

// A toast that asks for you stays up longer than one that only reports: on a
// phone it is often caught in a glance up from something else, and a thread
// blocked on an approval loses more to a missed toast than a finished one.
const NEEDS_YOU_MS = 10_000;
const REPORT_MS = 6_000;

const content: Record<AlertKind, Pick<AlertToast, "variant" | "title" | "sound" | "duration">> = {
  finished: { variant: "success", title: "Thread finished", sound: "done", duration: REPORT_MS },
  // A failure needs you as much as a question does, so it does not get the
  // same chime as a clean finish.
  failed: { variant: "error", title: "Thread failed", sound: "needs", duration: REPORT_MS },
  permission: {
    variant: "warning",
    title: "Approval needed",
    sound: "needs",
    duration: NEEDS_YOU_MS,
  },
  question: { variant: "warning", title: "Question waiting", sound: "needs", duration: NEEDS_YOU_MS },
};

export function alertToast(alert: Alert, thread: ThreadMeta): AlertToast {
  return { ...content[alert.kind], description: thread.title?.trim() || "Untitled thread" };
}
