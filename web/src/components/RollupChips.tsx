import { cn } from "~/lib/utils";
import type { WorkRollup } from "~/lib/work";

type ChipKind = "needsYou" | "failed" | "running" | "watching";

/** Worst first: what waits on the user, what broke, what works, what watches. */
const ORDER: ChipKind[] = ["needsYou", "failed", "running", "watching"];

const WORDS: Record<ChipKind, string> = {
  needsYou: "needs you",
  failed: "failed",
  running: "running",
  watching: "watching",
};

/** The chips a rollup shows, worst first, the empty ones left out. */
export function rollupChips(rollup: WorkRollup): { kind: ChipKind; count: number }[] {
  return ORDER.filter((k) => rollup[k] > 0).map((kind) => ({ kind, count: rollup[kind] }));
}

/** The chips in words, for a screen reader: "1 needs you, 2 running". */
export function rollupLabel(rollup: WorkRollup): string {
  return rollupChips(rollup)
    .map((c) => `${c.count} ${WORDS[c.kind]}`)
    .join(", ");
}

const CHIP =
  "inline-flex h-[18px] shrink-0 items-center gap-[3px] rounded-full px-1.5 font-sans text-[length:10.5px] leading-none tabular-nums whitespace-nowrap";

function Chip({ kind, count }: { kind: ChipKind; count: number }) {
  switch (kind) {
    case "needsYou":
      // Dark ink on amber in both themes: the amber is light in both.
      return <span className={`${CHIP} bg-attention font-semibold text-[color:oklch(0.2_0.02_70)]`}>!{count}</span>;
    case "failed":
      return (
        <span className={`${CHIP} bg-[color-mix(in_oklch,var(--destructive)_85%,black)] font-semibold text-white`}>
          ✕{count}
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
      return <span className={`${CHIP} border-border text-muted-foreground border`}>▸{count}</span>;
  }
}

/**
 * What a thread's work amounts to, as chips: `!N` needs you, `✕N` failed,
 * `●N` running (agents and delegated threads), `▸N` watching (shells and
 * monitors). Nothing at all when there is nothing.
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
