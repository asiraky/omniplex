import { ChunkFallback } from "~/components/ChunkFallback";
import { contextMeterDetail } from "~/components/lazyLists";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { fmtPct, fmtTokens } from "~/lib/format";
import { cn } from "~/lib/utils";
import type { Usage } from "~/protocol";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useHoverPopover } from "~/useHoverPopover";

// The one threshold, shared by the ring and the bar: below it the meter is
// quiet, at or above it the meter turns to the destructive colour because the
// next compaction is close. A single line, deliberately — a traffic-light
// gradient reads as three states when there are only two that matter.
const WARN_AT = 90;

/**
 * The context gauge: a donut ring in the composer footer that fills as the
 * window does, and — on hover, focus, or tap — a popover that says exactly
 * where the conversation stands against auto-compaction. The ring alone never
 * shows a number; the popover carries the detail, kept strictly separate from
 * the thread's cost accounting so the two can never be confused (the mistake
 * that let a summed-per-turn total read as a full window in the first place).
 */
export function ContextMeter({
  usage,
  model,
  compactAt,
  bare = false,
}: {
  usage: Usage;
  model?: string;
  /** An agent's own compaction point. It replaces the window as what the
      meter measures against, because it is the number the user chose. */
  compactAt?: number;
  /** The ring alone, with the agent's count left to the popover: a phone's
      toolbar has no room for both the count and the model's name. */
  bare?: boolean;
}) {
  const counted = !!compactAt && !bare;
  const { open, setOpen, trigger, content } = useHoverPopover();
  // The ring is the first paint; what the popover says follows once idle.
  useIdlePrefetch(contextMeterDetail);
  const { loaded: Detail, ...load } = useChunk(contextMeterDetail, open);

  const g = gauge(usage, compactAt);
  const { used, hasPct, pct, near, ringPct } = g;
  const ringTone = near ? "text-destructive" : "text-muted-foreground";

  const r = 6;
  const c = 2 * Math.PI * r;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        {...trigger}
        aria-label={hasPct ? `Context ${fmtPct(pct)} used` : "Context usage unavailable"}
        className={cn(
          "flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
          counted ? "px-1.5" : "w-8",
          ringTone,
        )}
      >
        <svg aria-hidden viewBox="0 0 16 16" className="size-4 -rotate-90">
          <circle cx="8" cy="8" r={r} fill="none" strokeWidth="2.5" className="stroke-border" />
          <circle
            cx="8"
            cy="8"
            r={r}
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            stroke="currentColor"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - ringPct / 100)}
          />
        </svg>
        {/* An agent's compaction point is the user's own number, so the
            meter says it out loud rather than behind a tap. */}
        {counted && (
          <span className="font-mono text-[11px] tabular-nums">
            {fmtTokens(used)} / {fmtTokens(compactAt)}
          </span>
        )}
      </PopoverTrigger>

      {Detail ? (
        <Detail g={g} usage={usage} model={model} compactAt={compactAt} {...content} />
      ) : (
        <PopoverContent side="top" align="end" sideOffset={8} {...content} className="w-64 p-3">
          <ChunkFallback {...load} className="text-[12px]" />
        </PopoverContent>
      )}
    </Popover>
  );
}

/** Where the window stands, for the ring and for the popover's bar and words. */
export function gauge(usage: Usage, compactAt?: number) {
  const used = usage.contextUsed ?? 0;
  const win = compactAt ?? usage.contextWindow ?? 0;
  const hasWindow = win > 0;
  const hasPct = hasWindow || usage.contextPct !== undefined;
  // Measured against the compaction window, computed from the raw tokens rather
  // than a supplied percentage so an adapter that clamps its own pct (Codex)
  // still reads as over-limit here. It answers "how close am I to compaction".
  const pct = hasWindow ? (used / win) * 100 : (usage.contextPct ?? 0);
  const over = hasWindow ? used > win : pct > 100;
  const near = hasPct && pct >= WARN_AT;

  // Whether the harness will compact on its own. Undefined (an adapter that
  // does not report it) is treated as "unknown", not "off".
  const autoCompactOff = usage.autoCompact === false;

  // The bar is drawn against the model's full window when that is larger than
  // the compaction window, so the compaction point can sit as an interior
  // marker rather than pinned to the right edge.
  const limit = !compactAt && usage.contextLimit && usage.contextLimit > win ? usage.contextLimit : win;
  // The threshold marker: the reported auto-compaction trigger if there is one,
  // otherwise the compaction window when it sits below the model's full window.
  const threshold =
    !compactAt && usage.autoCompactThreshold && usage.autoCompactThreshold > 0
      ? usage.autoCompactThreshold
      : limit > win && win > 0
        ? win
        : undefined;
  const barMax = Math.max(limit, used, threshold ?? 0, 1);
  const compactionMarker =
    !autoCompactOff && threshold !== undefined ? (threshold / barMax) * 100 : undefined;

  const categories = (usage.contextCategories ?? []).filter((c) => c.tokens > 0);
  const ringPct = hasPct ? Math.min(100, Math.max(0, pct)) : 0;
  const fillPct = hasWindow ? (used / barMax) * 100 : ringPct;
  return {
    used,
    win,
    hasWindow,
    hasPct,
    pct,
    over,
    near,
    autoCompactOff,
    limit,
    threshold,
    compactionMarker,
    categories,
    barMax,
    ringPct,
    fillPct,
  };
}

export type Gauge = ReturnType<typeof gauge>;
