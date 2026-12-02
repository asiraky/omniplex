import { ChevronRightIcon, ChevronUpIcon, ListIcon } from "lucide-react";
import { Fragment, useRef } from "react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { cn } from "~/lib/utils";
import { stripSegments, type StripState, type WorkRollup } from "~/lib/work";
import type { ThreadMeta } from "~/protocol";
import { childStatus } from "~/threadTree";
import { useIsDesktop } from "~/useMediaQuery";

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

/**
 * One line above the composer of what this thread's work amounts to, its own
 * and its delegated threads': "1 needs you · 1 failed · 4 running · 2
 * watching ›", worst first, the same counts as the Work tab's badge (both
 * read the thread's rollup). Each segment opens the Work view at its section.
 *
 * Needs you goes to what waits rather than to the list, where it would be
 * one row among however many the thread delegated: with one delegated thread
 * waiting, straight to it; with several, a list of just those, and the Work
 * view last. This thread's own requests are above the composer already, so
 * with any of those it opens the Work view's Needs you.
 */
export function JobsStrip({
  rollup,
  needsYou,
  onOpen,
  onOpenWaiting,
}: {
  /** The thread's rollup: `threadRollup(tree, id)`. */
  rollup: WorkRollup;
  /** Delegated threads waiting on the user: `needsYouUnder`. */
  needsYou: ThreadMeta[];
  /** Opens the Work view, at a section. */
  onOpen: (section?: StripState) => void;
  /** Goes to a delegated thread that is waiting on the user. */
  onOpenWaiting: (id: string) => void;
}) {
  const desktop = useIsDesktop();
  // A pick from the list runs once the menu has gone. Closing hands focus
  // back to the segment, which would take it straight off a card the pick
  // has just focused.
  const picked = useRef<(() => void) | null>(null);
  // A phone drops "watching" when there is anything else to say: shells
  // and monitors are never a reason to look.
  const all = stripSegments(rollup);
  const segments = desktop || all.length === 1 ? all : all.filter((s) => s.state !== "watching");
  if (segments.length === 0) return null;

  const waiting = needsYou.length;
  const own = rollup.needsYou > waiting;
  const menu = !own && waiting > 1;
  const worst = segments[0].state;

  const segment = (state: StripState, count: number) => {
    const text = (
      <>
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[state])} />
        <span className="tabular-nums">
          {count} {WORDS[state]}
        </span>
      </>
    );
    const cls = cn(
      "hit-44 relative flex shrink-0 items-center gap-[5px] rounded-full outline-none focus-visible:ring-ring focus-visible:ring-2 hover:text-foreground",
      state === "needsYou" && "text-attention-foreground font-semibold",
      state === "failed" && "text-destructive font-semibold",
    );
    if (state === "needsYou" && menu) {
      return (
        <DropdownMenuTrigger asChild>
          <button type="button" className={cls}>
            {text}
            <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
          </button>
        </DropdownMenuTrigger>
      );
    }
    const go =
      state === "needsYou" && !own && waiting === 1 ? () => onOpenWaiting(needsYou[0].id) : () => onOpen(state);
    return (
      <button type="button" onClick={go} className={cls}>
        {text}
      </button>
    );
  };

  const pill = (
    <div
      className={cn(
        "bg-card text-muted-foreground flex max-w-full items-center gap-[7px] overflow-hidden rounded-full border py-1 pr-1.5 pl-2.5 text-[12px] whitespace-nowrap",
        worst === "needsYou" && "border-attention/60",
        worst === "failed" && "border-destructive/55",
      )}
    >
      {segments.map((s, i) => (
        <Fragment key={s.state}>
          {i > 0 && (
            <span aria-hidden className="opacity-50">
              ·
            </span>
          )}
          {segment(s.state, s.count)}
        </Fragment>
      ))}
      <button
        type="button"
        aria-label="Open work"
        onClick={() => onOpen()}
        className="hit-44 hover:text-foreground relative flex shrink-0 items-center rounded-full outline-none"
      >
        <ChevronRightIcon className="size-3.5" />
      </button>
    </div>
  );

  return (
    <div className="flex justify-center px-3 pb-1.5">
      {menu ? (
        <DropdownMenu modal={false}>
          {pill}
          <DropdownMenuContent
            side="top"
            align="center"
            className="w-72 max-w-[calc(100vw-1.5rem)]"
            onCloseAutoFocus={(e) => {
              const run = picked.current;
              if (!run) return;
              picked.current = null;
              e.preventDefault();
              run();
            }}
          >
            <DropdownMenuLabel className="text-muted-foreground text-[11px] font-medium">Needs you</DropdownMenuLabel>
            {needsYou.map((t) => (
              <WaitingItem
                key={t.id}
                thread={t}
                onSelect={() => {
                  picked.current = () => onOpenWaiting(t.id);
                }}
              />
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                picked.current = () => onOpen("needsYou");
              }}
              className="min-h-11 text-[13px]"
            >
              <ListIcon />
              All work
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        pill
      )}
    </div>
  );
}

/** One waiting thread in the strip's list: its title, and what it waits on. */
function WaitingItem({ thread: t, onSelect }: { thread: ThreadMeta; onSelect: () => void }) {
  const status = childStatus(t);
  const failed = status === "Failed";
  return (
    <DropdownMenuItem onSelect={onSelect} className="min-h-11 items-center gap-2.5">
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", failed ? "bg-destructive" : "bg-attention")} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px]">{t.title || "Untitled"}</span>
        <span className={cn("block truncate text-[11px]", failed ? "text-destructive" : "text-attention-foreground")}>
          {status}
        </span>
      </span>
    </DropdownMenuItem>
  );
}
