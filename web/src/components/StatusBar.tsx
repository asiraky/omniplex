import { ChevronRightIcon, ChevronUpIcon, ClockIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { chunk } from "~/lib/chunk";
import { barSegments, fitSegments, visibleSchedules, type BarSegment, type MeasuredSegment } from "~/lib/statusBar";
import { cn } from "~/lib/utils";
import { onlyLive, running, workSections, type Beside, type WorkNode } from "~/lib/work";
import type { ScheduledPrompt, ThreadState } from "~/protocol";
import type { ThreadTree } from "~/threadTree";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useIsDesktop } from "~/useMediaQuery";
import { useNow } from "~/useNow";

import { Elapsed } from "./Elapsed";
import { nodeLine, nodeTitle } from "./work/line";
import { KindIcon, StateDot } from "./work/marks";

/** The least the named work's title shrinks to before the name drops. */
const TITLE_MIN = 64;

// The schedule's time, in the reader's own clock, takes a formatter the first
// load does without.
const timeChunk = chunk(() => import("~/lib/scheduleTime").then((m) => m.shortTime));

export interface StatusBarProps {
  threadId: string;
  /** Every thread, for the ones this one delegated. */
  tree: ThreadTree;
  /** What runs beside the thread: `beside(tree, id)`. */
  work: Beside;
  /** The thread's schedules, as the state holds them. */
  schedules?: ScheduledPrompt[];
  /** The Work view is on screen: the bar closes it. */
  open?: boolean;
  /** Opens the Work view, or closes it. */
  onOpenWork: () => void;
}

/**
 * The bar above the composer: what goes on beside the conversation, in one
 * line, and the way to the Work view, which has all of it. It is one button
 * and does one thing. Nothing at all when nothing goes on.
 */
export function StatusBar(props: StatusBarProps) {
  const visible = useMemo(() => visibleSchedules(props.schedules), [props.schedules]);
  if (props.work.needsYou + running(props.work) === 0 && visible.length === 0) return null;
  return <Bar {...props} visible={visible} />;
}

function Bar({ threadId, tree, work, visible, open, onOpenWork }: StatusBarProps & { visible: ScheduledPrompt[] }) {
  const desktop = useIsDesktop();
  const now = useNow();
  useIdlePrefetch(timeChunk);
  const { loaded: timeOf } = useChunk(timeChunk, visible.length > 0);
  const only = useOnly(threadId, tree, running(work) === 1, now);

  const segments = barSegments({ work, only, schedules: visible, now, timeOf });
  const shown = useFit(segments);
  const firstShown = segments.find((s) => shown.keys.has(s.key));
  const worst = segments.find((s) => s.urgent)?.key;
  const Chevron = desktop ? ChevronRightIcon : ChevronUpIcon;

  return (
    <div className="mx-auto max-w-3xl px-4 pb-1.5 md:px-5">
      <button
        type="button"
        data-status-bar
        aria-expanded={open}
        aria-label={`Work: ${segments.map((s) => describe(s, now)).join(", ")}`}
        onClick={onOpenWork}
        className={cn(
          "hit-44 bg-card text-muted-foreground hover:text-foreground hover:bg-accent/50 focus-visible:ring-ring relative flex h-8 w-full min-w-0 items-center gap-2 rounded-lg border pr-2 pl-2.5 text-left text-[12px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2",
          worst === "needsYou" && "border-attention/60",
          worst === "scheduleProblem" && "border-destructive/55",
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
                    s.key === "named" ? "min-w-0 shrink" : "shrink-0",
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
        <span aria-hidden className="flex shrink-0 items-center gap-1 font-medium">
          Work
          <Chevron className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </span>
      </button>
    </div>
  );
}

function workFields(s: ThreadState | null) {
  return { threadId: s?.threadId, jobs: s?.jobs };
}

/** The one thing running beside the thread, while it is alone. */
function useOnly(threadId: string, tree: ThreadTree, wanted: boolean, now: number): WorkNode | undefined {
  const state = useThread(useThreadStore(), workFields, shallow);
  return useMemo(() => {
    if (!wanted) return undefined;
    // For a render after a switch the store can still hold the thread left.
    const jobs = (state.threadId === threadId && state.jobs) || [];
    return onlyLive(workSections({ threadId, tree, jobs, pending: [], lastViewedSeq: 0, historyCount: 0, now }));
  }, [state, threadId, tree, wanted, now]);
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

const WORDS = {
  threads: ["thread", "threads"],
  agents: ["agent", "agents"],
  commands: ["command", "commands"],
} as const;
const KINDS = { threads: "thread", agents: "agent", commands: "shell" } as const;

/** One segment of the line. */
function Segment({ segment: s, now, desktop }: { segment: BarSegment; now: number; desktop: boolean }) {
  switch (s.key) {
    case "needsYou":
      return (
        <span className="text-attention-foreground flex shrink-0 items-center gap-[5px] font-semibold tabular-nums">
          <span aria-hidden className="bg-attention size-2 shrink-0 rounded-full" />
          {describe(s, now)}
        </span>
      );
    case "scheduleProblem":
      return (
        <span className="text-destructive flex shrink-0 items-center gap-1 font-semibold tabular-nums">
          <ClockIcon aria-hidden className="size-3.5" />
          {s.count === 1 ? s.word : `${s.count} ${s.word}`}
        </span>
      );
    case "named":
      return <Named node={s.node} now={now} brief={!desktop} />;
    case "schedule":
      return (
        <span className="flex shrink-0 items-center gap-1 tabular-nums">
          <ClockIcon aria-hidden className="size-3.5" />
          {s.time}
        </span>
      );
    default:
      return (
        <span className="flex shrink-0 items-center gap-0.5 tabular-nums">
          <KindIcon kind={KINDS[s.key]} className="-ml-0.5" />
          {describe(s, now)}
        </span>
      );
  }
}

/** The one thing running, by name. Its title and what it is doing give way;
    the rest does not. */
function Named({ node, now, brief }: { node: WorkNode; now: number; brief: boolean }) {
  const line = nodeLine(node, now);
  const since = node.job?.startedAt ?? node.thread?.createdAt;
  return (
    <span className="flex min-w-0 items-center gap-[7px]">
      <StateDot state={node.state} kind={node.kind} />
      <KindIcon kind={node.kind} className="-mx-0.5" />
      <span data-shrink className="text-foreground min-w-0 shrink truncate font-medium">
        {nodeTitle(node)}
      </span>
      {!brief && (
        <span
          data-shrink
          className={cn("min-w-0 shrink-[99] truncate", line.tone === "warn" && "text-attention-foreground")}
        >
          {line.text}
        </span>
      )}
      {since !== undefined && <Elapsed since={since} className="shrink-0 font-mono text-[10.5px]" />}
    </span>
  );
}

/** A segment in words: the whole of it for a screen reader, dropped or not. */
function describe(s: BarSegment, now: number): string {
  switch (s.key) {
    case "needsYou":
      return s.count === 1 ? "1 needs you" : `${s.count} need you`;
    case "scheduleProblem":
      return s.count === 1 ? `schedule ${s.word}` : `${s.count} schedules ${s.word}`;
    case "named":
      return `${nodeTitle(s.node)}, ${nodeLine(s.node, now).text}`;
    case "schedule":
      return s.time ? `next schedule ${s.time}` : "schedule";
    default:
      return `${s.count} ${WORDS[s.key][s.count === 1 ? 0 : 1]}`;
  }
}
