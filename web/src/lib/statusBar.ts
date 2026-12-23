// What the status bar above the composer says, worked out apart from how it
// is drawn: which segments there are, and which fit.

import type { ScheduledPrompt } from "~/protocol";

import { running, type Beside, type WorkNode } from "./work";

export const missedOrFailed = (s?: string): s is "missed" | "failed" => s === "missed" || s === "failed";

/**
 * Whether a schedule needs looking at: it missed or failed, and nothing will
 * fire it again. A repeating one that missed a firing goes again at the next,
 * so its last outcome is history, not a problem.
 */
export function needsAttention(p: ScheduledPrompt): boolean {
  return !p.cron && missedOrFailed(p.status);
}

/** The schedules the bar shows, soonest first. A limit continuation is the
    usage-limit card's to show and cancel. */
export function visibleSchedules(schedules: readonly ScheduledPrompt[] | undefined): ScheduledPrompt[] {
  return (schedules ?? [])
    .filter((p) => p.kind !== "limit" && p.status !== "sent" && p.status !== "cancelled")
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** One segment of the bar. */
export type BarSegment =
  /** Delegated threads that wait on the user or failed. */
  | { key: "needsYou"; count: number; urgent: true }
  /** Schedules that missed or failed. */
  | { key: "scheduleProblem"; count: number; word: string; urgent: true }
  /** The only thing running, by name. */
  | { key: "named"; node: WorkNode; urgent: false }
  /** How many of a kind run. */
  | { key: "threads" | "agents" | "commands"; count: number; urgent: false }
  /** The soonest schedule still to fire. */
  | { key: "schedule"; time: string; urgent: false };

/**
 * The bar, most urgent first: what needs the user, a schedule that went
 * wrong, then what runs, counted by kind, then when the next schedule goes.
 * One thing running on its own is named rather than counted. What does not
 * fit drops from the end: fitSegments. Empty when there is nothing to say.
 */
export function barSegments({
  work,
  only,
  schedules,
  now,
  timeOf,
}: {
  work: Beside;
  /** The one thing running, when there is one. */
  only?: WorkNode;
  /** visibleSchedules. */
  schedules: readonly ScheduledPrompt[];
  now: number;
  /** shortTime, once its code is in: without it a schedule is its mark alone. */
  timeOf?: (at: number, now: number) => string;
}): BarSegment[] {
  const out: BarSegment[] = [];
  if (work.needsYou) out.push({ key: "needsYou", count: work.needsYou, urgent: true });

  const problems = schedules.filter(needsAttention);
  if (problems.length) {
    const words = new Set(problems.map((p) => p.status));
    const word = words.size === 1 ? problems[0].status : "need attention";
    out.push({ key: "scheduleProblem", count: problems.length, word, urgent: true });
  }

  if (only && running(work) === 1) out.push({ key: "named", node: only, urgent: false });
  else
    for (const key of ["threads", "agents", "commands"] as const)
      if (work[key]) out.push({ key, count: work[key], urgent: false });

  const soonest = schedules.find((p) => p.status === "pending" || p.status === "ready");
  if (soonest) out.push({ key: "schedule", time: timeOf?.(soonest.dueAt, now) ?? "", urgent: false });
  return out;
}

/** A segment as measured: its natural width, and for the one that truncates
    (the named work), the least it may shrink to. */
export interface MeasuredSegment {
  key: string;
  width: number;
  urgent?: boolean;
  minWidth?: number;
}

/**
 * Which segments fit in `available` px with `gap` between each two. When
 * they do not, the name first gives way down to its minimum, then segments
 * drop from the end, counts before the name; urgent ones never drop. Nothing
 * measured yet (no layout) keeps them all.
 */
export function fitSegments(segments: readonly MeasuredSegment[], available: number, gap: number): string[] {
  if (!(available > 0)) return segments.map((s) => s.key);
  const shown = [...segments];
  const need = () =>
    shown.reduce((n, s) => n + Math.min(s.width, s.minWidth ?? s.width), 0) + gap * Math.max(0, shown.length - 1);
  while (need() > available) {
    let i = lastIndex(shown, (s) => !s.urgent && s.minWidth === undefined);
    if (i < 0) i = lastIndex(shown, (s) => !s.urgent);
    if (i < 0) break;
    shown.splice(i, 1);
  }
  return shown.map((s) => s.key);
}

function lastIndex<T>(list: readonly T[], test: (t: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return i;
  return -1;
}
