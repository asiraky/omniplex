import type { ComponentProps } from "react";

import { PopoverContent } from "~/components/ui/popover";
import { fmtPct, fmtTokens } from "~/lib/format";
import { cn } from "~/lib/utils";
import type { Usage } from "~/protocol";

import type { Gauge } from "./ContextMeter";

// Brand-neutral segment palette for the by-category bar. Plain Tailwind shades
// so they are legible in both themes without depending on theme tokens.
const SEGMENT = [
  "bg-sky-400",
  "bg-violet-400",
  "bg-emerald-400",
  "bg-amber-400",
  "bg-rose-400",
  "bg-teal-400",
  "bg-fuchsia-400",
  "bg-slate-400",
];

/** The context meter's popover (see ContextMeter), fetched apart from its ring. */
export function ContextMeterDetail({
  g,
  usage,
  model,
  compactAt,
  ...content
}: { g: Gauge; usage: Usage; model?: string; compactAt?: number } & ComponentProps<typeof PopoverContent>) {
  const {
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
    fillPct,
  } = g;
  return (
    <PopoverContent side="top" align="end" sideOffset={8} className="w-64 p-3" {...content}>
      <div className="flex items-baseline justify-between gap-2">
        <span className={cn("text-sm font-medium tabular-nums", near && "text-destructive")}>
          {hasPct ? fmtPct(pct) : "—"}
        </span>
        <span className="text-muted-foreground text-xs tabular-nums">
          {fmtTokens(used)}
          {hasWindow && ` / ${fmtTokens(win)}`}
        </span>
      </div>

      {/* The occupancy bar. Segmented by category when the harness reports
        the breakdown, otherwise a single fill. The compaction threshold,
        when it sits below the model's full window, is a marker on the bar
        rather than a sentence. */}
      <div
        role="progressbar"
        aria-valuenow={hasPct ? Math.round(pct) : undefined}
        aria-valuemin={0}
        aria-valuemax={100}
        className="bg-muted relative mt-2 h-1.5 w-full overflow-hidden rounded-full"
      >
        {hasWindow && categories.length > 0 ? (
          // inset-0, not inset-y-0 left-0: an absolutely positioned box with
          // no right edge shrinks to fit, and its children's percentage
          // widths would then resolve against an indefinite width and
          // collapse. Spanning the full track gives them something to size to.
          <div className="absolute inset-0 flex">
            {categories.map((cat, i) => (
              <div
                key={cat.name}
                className={SEGMENT[i % SEGMENT.length]}
                style={{ width: `${(cat.tokens / barMax) * 100}%` }}
              />
            ))}
          </div>
        ) : (
          <div
            className={cn("absolute inset-y-0 left-0", near ? "bg-destructive" : "bg-primary")}
            style={{ width: `${Math.min(100, fillPct)}%` }}
          />
        )}
        {compactionMarker !== undefined && (
          <div
            className="bg-foreground/70 absolute inset-y-0 w-px"
            style={{ left: `${compactionMarker}%` }}
            aria-hidden
          />
        )}
      </div>

      {categories.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          {categories.map((cat, i) => (
            <span key={cat.name} className="text-muted-foreground flex items-center gap-1 text-[11px]">
              <span className={cn("size-2 rounded-[2px]", SEGMENT[i % SEGMENT.length])} />
              {cat.name}
              <span className="tabular-nums">{fmtTokens(cat.tokens)}</span>
            </span>
          ))}
        </div>
      )}

      <div className="mt-2.5 border-t pt-2.5 text-[11px] leading-relaxed">
        <p className={cn(over ? "text-destructive" : "text-muted-foreground")}>
          {compactAt
            ? over
              ? `Past the agent's compaction point by ${fmtTokens(used - compactAt)} — compaction is imminent.`
              : `Compacts at ${fmtTokens(compactAt)}, as set on the agent.`
            : !hasWindow
              ? "Context window unavailable."
              : autoCompactOff
                ? over
                  ? `Over the ${fmtTokens(win)} context limit by ${fmtTokens(used - win)}.`
                  : `Auto-compaction off — hard limit at ${fmtTokens(win)}.`
                : over
                  ? `Past the compaction point by ${fmtTokens(used - win)} — compaction is imminent.`
                  : compactionMarker !== undefined
                    ? `Auto-compaction near ${fmtTokens(threshold ?? win)}, before the model's ${fmtTokens(limit)} window.`
                    : `Auto-compaction near ${fmtTokens(threshold ?? win)}.`}
        </p>
        {model && <p className="text-muted-foreground/70 mt-1 truncate">{model}</p>}
      </div>

      {/* Cost accounting, walled off from the occupancy above: these are the
        last turn's totals, not what is in the window right now. */}
      {(usage.input > 0 || usage.output > 0 || usage.cacheRead > 0) && (
        <div className="text-muted-foreground/70 mt-2 flex flex-wrap gap-x-3 border-t pt-2 text-[10px] tabular-nums">
          <span>Last turn: {fmtTokens(usage.input + usage.output)} processed</span>
          {usage.cacheRead > 0 && <span>{fmtTokens(usage.cacheRead)} cached</span>}
        </div>
      )}
    </PopoverContent>
  );
}
