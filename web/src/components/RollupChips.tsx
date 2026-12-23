import { BellIcon, SquareTerminalIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { WorkRollup } from "~/lib/work";

import { rollupChips, rollupLabel, type ChipKind } from "./rollup";

const CHIP =
  "inline-flex h-[18px] shrink-0 items-center gap-[3px] rounded-full px-1.5 font-sans text-[length:10.5px] leading-none tabular-nums whitespace-nowrap";

function Chip({ kind, count }: { kind: ChipKind; count: number }) {
  switch (kind) {
    case "needsYou":
      // Dark ink on amber in both themes: the amber is light in both.
      return (
        <span className={`${CHIP} bg-attention font-semibold text-[color:oklch(0.2_0.02_70)]`}>
          <BellIcon className="size-2.5" />
          {count}
        </span>
      );
    case "running":
      return (
        <span className={`${CHIP} bg-muted text-foreground`}>
          <span className="bg-primary size-1.5 rounded-full" />
          {count}
        </span>
      );
    case "watching":
      // Ghost: shells and monitors are shown, never a reason to look.
      return (
        <span className={`${CHIP} border-border text-muted-foreground border`}>
          <SquareTerminalIcon className="size-2.5" />
          {count}
        </span>
      );
  }
}

/**
 * What a thread's work amounts to, as chips: what needs you
 * (amber), what runs (agents and delegated threads), and the shells and
 * monitors in the background. Nothing at all when there is nothing.
 */
export function RollupChips({ rollup, className }: { rollup: WorkRollup; className?: string }) {
  const chips = rollupChips(rollup);
  if (chips.length === 0) return null;
  return (
    <span role="img" aria-label={rollupLabel(rollup)} className={cn("inline-flex shrink-0 items-center gap-1", className)}>
      {chips.map((c) => (
        <Chip key={c.kind} kind={c.kind} count={c.count} />
      ))}
    </span>
  );
}
