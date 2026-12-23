/**
 * When a thread you are not looking at deserves a toast, and what it says.
 * The rule is a diff between two sightings of the same thread's meta, so it
 * fires on the change and never on a state the thread was already in.
 *
 * Two things are worth it: the thread needs you, or it is done with what you
 * asked. The end of a turn alone is neither: a loop ticking over, or a parent
 * whose turn ends while its delegated threads still run, has not finished
 * anything. The server says which by moving a seq: `doneSeq` when a request
 * has settled, `askSeq` when a turn ended on a question, `failSeq` when the
 * thread started failing. `updateSeq` is news to read, not to interrupt for.
 */

import type { AlertSound } from "~/lib/alertSound";
import type { ThreadMeta } from "~/protocol";
import { signalUnread } from "~/threadStatus";

export type AlertKind = "finished" | "failed" | "permission" | "question";

export interface Alert {
  kind: AlertKind;
  /** What the agent said it needs, when it said so with notify. */
  text?: string;
}

/**
 * What changed between the last sighting of a thread and this one that is
 * worth interrupting for, or null.
 *
 * A first sighting never alerts: on load, or for a thread just created, there
 * is no "before" to have changed from. A waiting state alerts on arrival only,
 * so a thread sitting on an approval says so once, whatever else is running.
 * A signal alerts when its seq moves on, so each is said once however many
 * sightings follow. A thread that leaves an approval for needs_prompt was
 * answered by someone, maybe on another device, and is not news unless a
 * signal also moved. If one sighting carries several, the loudest wins:
 * needing you, then failing, then done.
 */
export function alertFor(prev: ThreadMeta | undefined, next: ThreadMeta): Alert | null {
  if (!prev) return null;
  const was = prev.attention;
  const now = next.attention;
  const moved = (k: "doneSeq" | "askSeq" | "failSeq") => (next[k] ?? 0) > (prev[k] ?? 0);
  if (now === "needs_permission" && was !== now) return { kind: "permission" };
  // A question tool waiting is what the person has to answer now, so it wins
  // over an ask in the same sighting (after a reconnect, an ask turns back),
  // and none of the row's notify text is its.
  if (now === "needs_answer" && was !== now) return { kind: "question" };
  if (moved("askSeq")) return { kind: "question", text: next.notifyText };
  if ((now === "failed" && was !== now) || moved("failSeq")) return { kind: "failed" };
  if (moved("doneSeq")) {
    // A question or a failure nobody has read yet was said when it was
    // raised; a done arriving after it would only say less, over it.
    if (signalUnread(next, next.askSeq)) return null;
    if (!next.turnFailed) return { kind: "finished" };
    // With no failure standing, the failed turn was a delegated thread's
    // parent's to deal with, or has been recovered from.
    if (!next.failSeq) return null;
    return signalUnread(next, next.failSeq) ? null : { kind: "failed" };
  }
  return null;
}

export interface AlertToast {
  variant: "success" | "error" | "warning";
  /** What happened, or what the thread said it needs when it said. */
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

/**
 * A thread that says what it needs leads with that: "Question waiting" over
 * the thread's name leaves the person opening it to find out. The name stays
 * underneath, as the thread it came from.
 */
export function alertToast(alert: Alert, thread: ThreadMeta): AlertToast {
  const base = content[alert.kind];
  return { ...base, title: alert.text || base.title, description: thread.title?.trim() || "Untitled thread" };
}
