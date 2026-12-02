import { memo } from "react";

import { RollupChips } from "~/components/RollupChips";
import { cn } from "~/lib/utils";

import type { ChildEntry, ChildState } from "./rowWork";

const DOT: Record<ChildState, string> = {
  waiting: "bg-attention shadow-[0_0_0_3px_color-mix(in_oklch,var(--attention)_35%,transparent)]",
  failed: "bg-destructive",
  running: "bg-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary)_25%,transparent)]",
  // A shell or a monitor still going, and nothing else: the steady grey dot.
  watching: "bg-muted-foreground",
};

const WORD: Record<ChildState, string> = {
  waiting: "needs you",
  failed: "failed",
  running: "running",
  watching: "watching",
};

/**
 * A parent row's disclosure, open: the threads it delegated that are live,
 * waiting or failed, each a dot, a title and its own chips, worst first; then
 * how many finished. Tapping one opens it. One level: a child's chips carry
 * what is under it, and opening it shows the rest.
 */
export const ChildRows = memo(function ChildRows({
  kids,
  done,
  activeId,
  onSelect,
}: {
  kids: ChildEntry[];
  done: number;
  /** The open thread when it is one of these, else null. */
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Delegated threads"
      className="before:bg-border relative mb-1 ml-3 pl-2 before:absolute before:top-0 before:bottom-3.5 before:left-0 before:w-px"
    >
      {kids.map(({ thread: t, state, rollup }) => (
        <button
          key={t.id}
          type="button"
          onClick={() => onSelect(t.id)}
          aria-current={t.id === activeId ? "true" : undefined}
          className={cn(
            "focus-visible:ring-ring text-muted-foreground flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-[13px] outline-none focus-visible:ring-2 md:min-h-7 md:text-[12px]",
            t.id === activeId ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
          )}
        >
          <span aria-hidden className={cn("mx-[5px] size-2 shrink-0 rounded-full", DOT[state])} />
          <span className="text-foreground/90 min-w-0 flex-1 truncate">
            {t.title || "Untitled"}
            <span className="sr-only">, {WORD[state]}</span>
          </span>
          <RollupChips rollup={rollup} />
        </button>
      ))}
      {done > 0 && (
        <div className="text-muted-foreground flex min-h-[26px] items-center pl-[30px] text-[11.5px] md:pl-7">
          +{done} done
        </div>
      )}
    </div>
  );
});
