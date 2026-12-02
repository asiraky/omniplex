import type { WorkRollup } from "~/lib/work";

export type ChipKind = "needsYou" | "failed" | "running" | "watching";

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
