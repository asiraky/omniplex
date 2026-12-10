// What the status bar above the composer says, worked out apart from how it
// is drawn: which segments there are, which fit, and what counts as a new
// problem.

import type { ScheduledPrompt } from "~/protocol";
import type { ThreadTree } from "~/threadTree";

import { stripSegments, type LiveRow, type StripState, type WorkRollup } from "./work";

export const missedOrFailed = (s?: string): s is "missed" | "failed" => s === "missed" || s === "failed";

/**
 * Whether a schedule needs looking at: it missed or failed, or a repeating
 * one's last firing did. A rescheduled one-off keeps its old outcome as
 * history, not as a problem.
 */
export function needsAttention(p: ScheduledPrompt): boolean {
  return missedOrFailed(p.status) || (!!p.cron && missedOrFailed(p.lastOutcome));
}

/** The schedules the bar shows, soonest first. A limit continuation is the
    usage-limit card's to show and cancel. */
export function visibleSchedules(schedules: readonly ScheduledPrompt[] | undefined): ScheduledPrompt[] {
  return (schedules ?? [])
    .filter((p) => p.kind !== "limit" && p.status !== "sent" && p.status !== "cancelled")
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** What went wrong with a schedule, in a word. */
const problemWord = (p: ScheduledPrompt): string => (missedOrFailed(p.status) ? p.status : (p.lastOutcome ?? ""));

/**
 * Each schedule problem, keyed by what went wrong and when, not the status,
 * which moves on to "ready" at a repeating schedule's next firing without
 * anything new wrong.
 */
export function scheduleProblemKeys(visible: readonly ScheduledPrompt[]): string[] {
  return visible.filter(needsAttention).map((p) => `schedule:${p.id}:${problemWord(p)}:${p.lastFiredAt ?? ""}`);
}

/**
 * Each problem in the thread's work: a failed job, and a delegated thread
 * that waits on the user or failed. The thread's own requests are not: each
 * is a card right under the bar already.
 */
export function workProblemKeys(rows: readonly LiveRow[], waiting: readonly { id: string; attention?: string }[]): string[] {
  const keys = new Set<string>();
  for (const r of rows) {
    if (r.state === "failed" || (r.state === "waiting" && r.node.kind === "thread")) keys.add(`work:${r.node.id}:${r.state}`);
  }
  for (const t of waiting) keys.add(`thread:${t.id}:${t.attention ?? ""}`);
  return [...keys];
}

/**
 * Where a waiting row goes: the thread actually asking, which can sit under the
 * row's delegated thread rather than be it. `needsYou` is needsYouUnder's list,
 * parents first, so a row that asks itself goes to itself.
 */
export function askingUnder(tree: ThreadTree, needsYou: readonly { id: string }[], id: string): string {
  for (const t of needsYou) {
    const seen = new Set<string>();
    for (let at = tree.byId.get(t.id); at && !seen.has(at.id); at = at.parentId ? tree.byId.get(at.parentId) : undefined) {
      if (at.id === id) return t.id;
      seen.add(at.id);
    }
  }
  return id;
}

// The problems each thread's bar has opened for, for as long as the page
// lives: leaving a thread and coming back is not a new problem.
const shown = new Map<string, readonly string[]>();

/** The problems the bar for `threadId` last opened for, or saw, this session. */
export function shownProblems(threadId: string): readonly string[] {
  return shown.get(threadId) ?? [];
}

export function rememberShownProblems(threadId: string, keys: readonly string[]) {
  shown.set(threadId, keys);
}

/** For tests: every thread's problems are new again. */
export function forgetShownProblems() {
  shown.clear();
}

/** Whether `next` holds a problem `before` did not: what opens the panel by itself. */
export function hasNewProblem(before: readonly string[], next: readonly string[]): boolean {
  const seen = new Set(before);
  return next.some((k) => !seen.has(k));
}

/** One segment of the closed bar. */
export type BarSegment =
  /** What needs the user or failed, or what runs when nothing is named. */
  | { key: StripState; kind: "count"; state: StripState; count: number; urgent: boolean }
  /** Schedules that missed or failed. */
  | { key: "scheduleProblem"; kind: "scheduleProblem"; count: number; word: string; urgent: true }
  /** The one piece of work most worth watching. */
  | { key: "named"; kind: "named"; row: LiveRow; urgent: false }
  /** How much more runs beside it. */
  | { key: "more"; kind: "more"; count: number; urgent: false }
  /** The soonest schedule still to fire. */
  | { key: "schedule"; kind: "schedule"; time: string; urgent: false };

/**
 * The closed bar, most urgent first: what needs the user, what failed, a
 * schedule that went wrong; then the one thing most worth watching and how
 * many more; then when the next schedule goes. A phone leaves out shells and
 * monitors when there is anything else to say: they are never a reason to
 * look.
 */
export function barSegments({
  rollup,
  rows,
  schedules,
  desktop,
  now,
  timeOf,
}: {
  rollup: WorkRollup;
  /** liveRows for the thread. */
  rows: readonly LiveRow[];
  /** visibleSchedules. */
  schedules: readonly ScheduledPrompt[];
  desktop: boolean;
  now: number;
  /** shortTime, once its code is in: without it a schedule is its mark alone. */
  timeOf?: (at: number, now: number) => string;
}): BarSegment[] {
  const all = stripSegments(rollup);
  const work = desktop || all.length === 1 ? all : all.filter((s) => s.state !== "watching");
  const out: BarSegment[] = [];
  for (const s of work) {
    if (s.state === "needsYou" || s.state === "failed") out.push({ key: s.state, kind: "count", ...s, urgent: true });
  }

  const problems = schedules.filter(needsAttention);
  if (problems.length) {
    const words = new Set(problems.map(problemWord));
    const word = words.size === 1 ? [...words][0] : "need attention";
    out.push({ key: "scheduleProblem", kind: "scheduleProblem", count: problems.length, word, urgent: true });
  }

  // What the bar names: the first that is not counted as loud already. Its
  // count is the rollup's, so the two add up to what the Work tab's badge says.
  const counted = work.filter((s) => s.state === "running" || s.state === "watching");
  const live = counted.length > 0 ? rows.find((r) => r.state !== "waiting" && r.state !== "failed") : undefined;
  const named = live && (!live.muted || counted.some((s) => s.state === "watching")) ? live : undefined;
  if (named) {
    out.push({ key: "named", kind: "named", row: named, urgent: false });
    const more = counted.reduce((n, s) => n + s.count, 0) - 1;
    if (more > 0) out.push({ key: "more", kind: "more", count: more, urgent: false });
  } else {
    for (const s of counted) out.push({ key: s.state, kind: "count", ...s, urgent: false });
  }

  const soonest = schedules.find((p) => p.status === "pending" || p.status === "ready");
  if (soonest) out.push({ key: "schedule", kind: "schedule", time: timeOf?.(soonest.dueAt, now) ?? "", urgent: false });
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
