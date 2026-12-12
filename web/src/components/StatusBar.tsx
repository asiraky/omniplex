import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { chunk } from "~/lib/chunk";
import {
  barSegments,
  fitSegments,
  hasNewProblem,
  rememberShownProblems,
  scheduleProblemKeys,
  shownProblems,
  visibleSchedules,
  workProblemKeys,
  type BarSegment,
  type MeasuredSegment,
} from "~/lib/statusBar";
import { cn } from "~/lib/utils";
import { liveRows, stripSegments, workSections, type LiveRow, type StripState, type WorkNode, type WorkRollup } from "~/lib/work";
import type { ScheduledPrompt, ThreadMeta, ThreadState } from "~/protocol";
import { askingUnder, type ThreadTree } from "~/threadTree";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useIsDesktop } from "~/useMediaQuery";
import { useNow } from "~/useNow";

import { ChunkFallback } from "~/components/ChunkFallback";
import { Elapsed } from "./Elapsed";
import { nodeTitle, rowLine, rowSince } from "./work/line";
import { KindIcon, RowDot } from "./work/marks";

const WORDS: Record<StripState, string> = {
  needsYou: "needs you",
  failed: "failed",
  running: "running",
  watching: "watching",
};

const DOT: Record<StripState, string> = {
  needsYou: "bg-attention",
  failed: "bg-destructive",
  running: "bg-primary",
  watching: "bg-muted-foreground/70",
};

/** The least the named work's title shrinks to before the name drops. */
const TITLE_MIN = 64;

// The panel stays out of the first load: the bar is what is on screen until
// it is tapped. It is fetched once there is something to list.
const panelChunk = chunk(() => import("./status/StatusPanel").then((m) => m.StatusPanel));
// The schedule's time, in the reader's own clock, takes a formatter the first
// load does without.
const timeChunk = chunk(() => import("~/lib/scheduleTime").then((m) => m.shortTime));

function workFields(s: ThreadState | null) {
  return {
    threadId: s?.threadId,
    jobs: s?.jobs,
    pending: s?.pendingPermissions,
    elicitations: s?.pendingElicitations,
  };
}

export interface StatusBarProps {
  threadId: string;
  /** Every thread, for the ones this one delegated. */
  tree: ThreadTree;
  /** The thread's rollup: `threadRollup(tree, id)`. */
  rollup: WorkRollup;
  /** Delegated threads waiting on the user, or failed: `needsYouUnder`. */
  needsYou: ThreadMeta[];
  /** The thread's schedules, as the state holds them. */
  schedules?: ScheduledPrompt[];
  /** Schedules cannot be acted on: the thread is closed or its workspace busy. */
  schedulesDisabled?: boolean;
  /** Opens the Work view. */
  onOpenWork: () => void;
  /** Opens the Work view on one job. */
  onOpenJob: (jobId: string) => void;
  /** Opens a thread: a delegated one, or a schedule's last run. */
  onOpenThread: (id: string) => void;
  /** Goes to a delegated thread that is waiting on the user. */
  onOpenWaiting: (id: string) => void;
  /** Scrolls the transcript to what started a piece of work. */
  onShowInChat: (node: WorkNode) => void;
  onEditSchedule: (p: ScheduledPrompt) => void;
  onScheduleAction: (action: string, p: ScheduledPrompt) => Promise<void>;
}

/**
 * The one bar above the composer: what this thread waits on, its own work
 * and its delegated threads', and its schedules. Nothing at all when there is
 * nothing: its counts are the thread's rollup, as the Work tab's badge is.
 */
export function StatusBar(props: StatusBarProps) {
  const visible = useMemo(() => visibleSchedules(props.schedules), [props.schedules]);
  if (stripSegments(props.rollup).length === 0 && visible.length === 0) return null;
  return <Bar {...props} visible={visible} />;
}

/**
 * Closed, one line of segments, most urgent first, dropping from the end
 * when the line runs out. Tapped, one panel over the transcript's tail above
 * it lists everything, so neither opening it nor a row coming or going moves
 * anything. A new problem opens it by itself, once.
 */
function Bar({
  threadId,
  tree,
  rollup,
  needsYou,
  visible,
  schedulesDisabled,
  onOpenWork,
  onOpenJob,
  onOpenThread,
  onOpenWaiting,
  onShowInChat,
  onEditSchedule,
  onScheduleAction,
}: StatusBarProps & { visible: ScheduledPrompt[] }) {
  const desktop = useIsDesktop();
  const now = useNow();
  useIdlePrefetch(panelChunk, timeChunk);
  const { loaded: timeOf } = useChunk(timeChunk, visible.length > 0);
  const state = useThread(useThreadStore(), workFields, shallow);
  const workAckSeq = tree.byId.get(threadId)?.workAckSeq ?? 0;
  const rows = useMemo(() => {
    // For a render after a switch the store can still hold the thread left.
    const mine = state.threadId === threadId;
    const sections = workSections({
      threadId,
      tree,
      jobs: (mine && state.jobs) || [],
      pending: (mine && state.pending) || [],
      elicitations: (mine && state.elicitations) || [],
      workAckSeq,
      lastViewedSeq: 0,
      historyCount: 0,
      now,
    });
    return liveRows(sections, now);
  }, [state, threadId, tree, workAckSeq, now]);

  const [open, setOpen] = useState(false);
  // The problems the bar has opened for: a new one opens it again, even after
  // the user closed it; one clearing up does not. Opened for a problem, it
  // stays open once the problem is dealt with, so nothing vanishes under the
  // thumb that just pressed Retry.
  // Kept past a thread switch, so coming back to an old problem is not a new one.
  const [opened, setOpened] = useState(() => shownProblems(threadId));
  const problemKeys = [...workProblemKeys(rows, needsYou), ...scheduleProblemKeys(visible)];
  if (problemKeys.join() !== opened.join()) {
    setOpened(problemKeys);
    if (hasNewProblem(opened, problemKeys)) setOpen(true);
  }
  useEffect(() => rememberShownProblems(threadId, opened), [threadId, opened]);

  const { loaded: Panel, ...load } = useChunk(panelChunk, open);
  const close = useCallback(() => setOpen(false), []);
  // Held here, not in the panel: closing it mid-action must neither free the
  // buttons for a second press nor lose what went wrong. An error opens it.
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState("");
  const runScheduleAction = async (action: string, p: ScheduledPrompt) => {
    setActing(true);
    setActionError("");
    try {
      await onScheduleAction(action, p);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
      setOpen(true);
    } finally {
      setActing(false);
    }
  };
  useEffect(() => {
    if (!open) return;
    // Bubbling, after a menu or dialog has had the key: those claim it with
    // preventDefault. Claimed here, it does not also stop the turn.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest("[role=dialog],[role=menu]")) return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const segments = barSegments({ rollup, rows, schedules: visible, now, timeOf });
  const shown = useFit(segments);
  const firstShown = segments.find((s) => shown.keys.has(s.key));
  const worst = segments.find((s) => s.urgent);
  const tone =
    worst?.kind === "count" && worst.state === "needsYou" ? "attention" : worst ? "destructive" : undefined;
  const panelId = `status-panel-${threadId}`;
  const label = segments.map((s) => describe(s, now)).join(", ");
  // A pick that goes somewhere else closes the panel; a schedule action does not.
  const going =
    <A extends unknown[]>(go: (...a: A) => void) =>
    (...a: A) => {
      close();
      go(...a);
    };
  const openRow = (row: LiveRow) => {
    const { node } = row;
    if (node.kind !== "thread") onOpenJob(node.id);
    else if (row.state === "waiting") onOpenWaiting(askingUnder(tree, needsYou, node.id));
    else onOpenThread(node.id);
  };

  return (
    <div className="mx-auto max-w-3xl px-4 pb-1.5 md:px-5">
      <div className="relative">
        {open && !Panel && (
          <div id={panelId} className="bg-card absolute inset-x-0 bottom-full mb-1 rounded-xl border shadow-sm">
            <ChunkFallback {...load} className="p-3 text-[12px]" />
          </div>
        )}
        {open && Panel && (
          <Panel
            id={panelId}
            rows={rows}
            schedules={visible}
            now={now}
            rootId={threadId}
            phone={!desktop}
            disabled={schedulesDisabled}
            onOpenRow={going(openRow)}
            onShowInChat={going(onShowInChat)}
            onOpenAll={going(onOpenWork)}
            onEditSchedule={onEditSchedule}
            scheduleBusy={acting}
            scheduleError={actionError}
            onScheduleAction={(action, p) => void runScheduleAction(action, p)}
            onOpenRun={going(onOpenThread)}
          />
        )}
        <button
          type="button"
          data-status-bar
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={label}
          onClick={() => setOpen(!open)}
          className={cn(
            "hit-44 bg-card text-muted-foreground hover:text-foreground focus-visible:ring-ring relative flex h-7 w-full min-w-0 items-center gap-[7px] rounded-full border pr-2 pl-2.5 text-left text-[12px] whitespace-nowrap outline-none focus-visible:ring-2",
            tone === "attention" && "border-attention/60",
            tone === "destructive" && "border-destructive/55",
          )}
        >
          <span ref={shown.row} className="relative flex h-full min-w-0 flex-1 items-center gap-[7px] overflow-hidden">
            {segments.map((s) => {
              const fits = shown.keys.has(s.key);
              return (
                <Fragment key={s.key}>
                  {fits && s !== firstShown && <Sep />}
                  {/* One that does not fit stays, out of sight at its full
                      width, to be measured for the next fit. */}
                  <span
                    data-seg={s.key}
                    data-urgent={s.urgent || undefined}
                    aria-hidden={!fits || undefined}
                    className={cn(
                      "flex items-center",
                      s.kind === "named" ? "min-w-0 shrink" : "shrink-0",
                      !fits && "invisible absolute top-0 left-0 h-full w-max",
                    )}
                  >
                    <Segment segment={s} now={now} desktop={desktop} />
                  </span>
                </Fragment>
              );
            })}
            <Sep measure />
          </span>
          {open ? (
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <ChevronUpIcon aria-hidden className="size-3.5 shrink-0" />
          )}
        </button>
      </div>
    </div>
  );
}

/**
 * Which segments fit the line, measured: each segment's full width (one
 * that is cut short by how much it overflows, one that did not fit as it
 * sits out of sight) against the width the line has. Again on every render
 * and whenever the line changes size. Before the first measure, and wherever
 * nothing is laid out, all of them.
 */
function useFit(segments: BarSegment[]) {
  const row = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<string | null>(null);

  const run = useCallback(() => {
    const line = row.current;
    if (!line) return;
    const sep = line.querySelector<HTMLElement>("[data-sep]")?.offsetWidth ?? 0;
    const measured: MeasuredSegment[] = [...line.querySelectorAll<HTMLElement>("[data-seg]")].map((el) => {
      const key = el.dataset.seg!;
      const shrinks = [...el.querySelectorAll<HTMLElement>("[data-shrink]")];
      const width = el.offsetWidth + shrinks.reduce((n, s) => n + s.scrollWidth - s.clientWidth, 0);
      if (!shrinks.length) return { key, width, urgent: "urgent" in el.dataset };
      const give = shrinks.reduce((n, s) => n + s.scrollWidth, 0);
      return { key, width, minWidth: width - give + Math.min(shrinks[0].scrollWidth, TITLE_MIN) };
    });
    // The gap either side of the dot between two segments.
    const keys = fitSegments(measured, line.clientWidth, sep + 14);
    setFit(keys.length === measured.length ? null : keys.join());
  }, []);

  useLayoutEffect(run);
  useEffect(() => {
    const line = row.current;
    if (!line) return;
    const ro = new ResizeObserver(run);
    ro.observe(line);
    return () => ro.disconnect();
  }, [run]);

  const keys = new Set(fit === null ? segments.map((s) => s.key) : fit.split(","));
  return { row, keys };
}

/** The dot between two segments; with `measure`, the one out of sight that
    the fit measures. */
function Sep({ measure }: { measure?: boolean }) {
  return (
    <span
      aria-hidden
      data-sep={measure || undefined}
      className={cn("shrink-0 opacity-50", measure && "invisible absolute top-0 left-0")}
    >
      ·
    </span>
  );
}

/** One segment of the closed line. */
function Segment({
  segment: s,
  now,
  desktop,
}: {
  segment: BarSegment;
  now: number;
  desktop: boolean;
}) {
  switch (s.kind) {
    case "count":
      return (
        <span
          className={cn(
            "flex shrink-0 items-center gap-[5px] tabular-nums",
            s.state === "needsYou" && "text-attention-foreground font-semibold",
            s.state === "failed" && "text-destructive font-semibold",
          )}
        >
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[s.state])} />
          {s.count} {WORDS[s.state]}
        </span>
      );
    case "scheduleProblem":
      return (
        <span className="text-destructive shrink-0 font-semibold tabular-nums">
          ◷ {s.count === 1 ? s.word : `${s.count} ${s.word}`}
        </span>
      );
    case "named":
      return <Named row={s.row} now={now} brief={!desktop} />;
    case "more":
      return <span className="shrink-0 tabular-nums">+{s.count}</span>;
    case "schedule":
      return <span className="shrink-0 tabular-nums">◷{s.time && ` ${s.time}`}</span>;
  }
}

/** The one thing the closed line names: "● Ticker · Reading work.go · 46s".
    Its title and what it is doing give way; the rest does not. */
function Named({ row, now, brief }: { row: LiveRow; now: number; brief: boolean }) {
  const line = rowLine(row, now);
  return (
    <span className="flex min-w-0 items-center gap-[7px]">
      <RowDot row={row} />
      <KindIcon kind={row.node.kind} className="-mx-0.5" />
      <span data-shrink className="text-foreground min-w-0 shrink truncate font-medium">
        {nodeTitle(row.node)}
      </span>
      {!brief && (
        <span
          data-shrink
          className={cn("min-w-0 shrink-[99] truncate", line.tone === "warn" && "text-attention-foreground")}
        >
          {line.text}
        </span>
      )}
      <Elapsed since={rowSince(row)} className="shrink-0 font-mono text-[10.5px]" />
    </span>
  );
}

/** A segment for a screen reader: the whole of it, dropped or not. */
function describe(s: BarSegment, now: number): string {
  switch (s.kind) {
    case "count":
      return `${s.count} ${WORDS[s.state]}`;
    case "scheduleProblem":
      return s.count === 1 ? `schedule ${s.word}` : `${s.count} schedules ${s.word}`;
    case "named":
      return `${nodeTitle(s.row.node)}, ${rowLine(s.row, now).text}`;
    case "more":
      return `${s.count} more`;
    case "schedule":
      return s.time ? `next schedule ${s.time}` : "schedule";
  }
}
