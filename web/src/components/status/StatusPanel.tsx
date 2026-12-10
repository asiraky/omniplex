import { ChevronRightIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import type { LiveRow, WorkNode } from "~/lib/work";
import type { ScheduledPrompt } from "~/protocol";

import { ScheduleCards } from "./ScheduleCards";
import { WorkRows } from "./WorkRows";

/** How many work rows show; the rest are behind "All work". */
const ROWS = 8;

export interface StatusPanelProps {
  id: string;
  /** liveRows for the thread, worst first. */
  rows: LiveRow[];
  /** visibleSchedules. */
  schedules: ScheduledPrompt[];
  now: number;
  rootId: string;
  phone: boolean;
  /** Schedules cannot be acted on: the thread is closed or its workspace busy. */
  disabled?: boolean;
  onOpenRow: (row: LiveRow) => void;
  onShowInChat: (node: WorkNode) => void;
  onOpenAll: () => void;
  onEditSchedule: (p: ScheduledPrompt) => void;
  /** A schedule action is on its way: no other can start. */
  scheduleBusy: boolean;
  /** Why the last schedule action failed, or "". */
  scheduleError: string;
  onScheduleAction: (action: string, p: ScheduledPrompt) => void;
  /** Opens a new-thread schedule's last run. */
  onOpenRun: (id: string) => void;
}

/**
 * Everything the status bar sums up, over the transcript's tail above it:
 * the running work, then the schedules, then the way to the Work view. It
 * scrolls on its own past most of the screen.
 */
export function StatusPanel({
  id,
  rows,
  schedules,
  now,
  rootId,
  phone,
  disabled,
  scheduleBusy,
  scheduleError,
  onOpenRow,
  onShowInChat,
  onOpenAll,
  onEditSchedule,
  onScheduleAction,
  onOpenRun,
}: StatusPanelProps) {
  const shown = rows.slice(0, ROWS);
  const more = rows.length - shown.length;
  // Its height, for what floats over the transcript to stand clear of. And
  // no taller than the room above the bar: a tall card or draft under it
  // would otherwise push the panel's top off the screen, out of reach of its
  // own scrolling. Whatever in the layout grows moves the bar.
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const layout = el.closest<HTMLElement>("[data-thread-layout]");
    if (!layout) return;
    const set = () => {
      const room = el.parentElement!.getBoundingClientRect().top - layout.getBoundingClientRect().top - 8;
      el.style.maxHeight = room > 0 ? `min(60dvh, ${room}px)` : "";
      layout.style.setProperty("--status-panel", `${el.offsetHeight}px`);
    };
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    for (const c of layout.children) ro.observe(c);
    return () => {
      ro.disconnect();
      layout.style.removeProperty("--status-panel");
    };
  }, []);
  return (
    <div
      ref={ref}
      id={id}
      role="region"
      aria-label="Work and schedules"
      className="bg-card absolute inset-x-0 bottom-full mb-1 max-h-[60dvh] overflow-y-auto overscroll-contain rounded-xl border shadow-sm"
    >
      {shown.length > 0 && (
        <WorkRows
          rows={shown}
          now={now}
          rootId={rootId}
          phone={phone}
          onOpen={onOpenRow}
          onShowInChat={onShowInChat}
        />
      )}
      {schedules.length > 0 && (
        <div className={shown.length > 0 ? "border-t" : undefined}>
          <ScheduleCards
            schedules={schedules}
            now={now}
            disabled={disabled}
            busy={scheduleBusy}
            error={scheduleError}
            onEdit={onEditSchedule}
            onAction={onScheduleAction}
            onOpenThread={onOpenRun}
          />
        </div>
      )}
      <div className="flex justify-end border-t p-px">
        <button
          type="button"
          onClick={onOpenAll}
          className="text-muted-foreground hover:text-foreground hover:bg-accent/60 focus-visible:ring-ring flex h-11 items-center gap-0.5 rounded-[11px] px-2.5 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-7"
        >
          {more > 0 && <span className="mr-1.5 tabular-nums">+{more} more ·</span>}
          All work
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
