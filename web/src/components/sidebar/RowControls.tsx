import { GripVerticalIcon, PinIcon, PinOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import type { RowDrag } from "./SortableRows";

// The corner controls and the reorder grip, shared by thread and agent rows
// so a pinned agent among pinned threads has the same pin in the same place.

/**
 * One of the row's corner controls. The button is a 32px square, which sets
 * the rail's spacing and, on touch, the base the 44px hit area grows from.
 * What a pointer lights up is the 24px box inside it, centred on the title
 * line: the square is taller than that line, so a hover filling all of it
 * hangs over the detail line and the provider logo under the X. All three
 * controls light the same neutral box, not the row's own accent, and bring
 * their glyph up; the colour it comes up to is the control's. Keyboard focus
 * lights the same box and draws its ring around it rather than the square,
 * for the same reason.
 */
export function RowControl({
  label,
  tooltip,
  onClick,
  className,
  children,
}: {
  label: string;
  tooltip: string;
  onClick: () => void;
  /** Where in the rail, when it shows, and what the glyph turns to. */
  className: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          onClick={onClick}
          className={cn(
            "group/ctl hit-44 absolute top-0.5 size-8 shrink-0 hover:bg-transparent focus-visible:ring-0 md:size-8 dark:hover:bg-transparent mouse:opacity-0 mouse:group-hover:opacity-100 mouse:focus-visible:opacity-100",
            className,
          )}
        >
          <span className="group-hover/ctl:bg-foreground/[0.07] group-focus-visible/ctl:bg-foreground/[0.07] group-focus-visible/ctl:ring-ring/50 dark:group-hover/ctl:bg-foreground/10 dark:group-focus-visible/ctl:bg-foreground/10 flex size-6 items-center justify-center rounded-md transition-colors group-focus-visible/ctl:ring-2">
            {children}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The pin toggle. From md up only, and with a mouse on hover like the row's
 * other controls, pinned or not: the Pinned section already says what is
 * pinned, so the row needs no mark of its own. A phone pins through the
 * long-press menu, for the pencil's reason.
 */
export function PinControl({
  label,
  pinned,
  onToggle,
  className,
}: {
  /** What is being pinned, for the label: "thread Fix the build". */
  label: string;
  pinned: boolean;
  onToggle: () => void;
  /** Where in the rail. */
  className: string;
}) {
  return (
    <RowControl
      label={`${pinned ? "Unpin" : "Pin"} ${label}`}
      tooltip={pinned ? "Unpin" : "Pin"}
      onClick={onToggle}
      className={cn(
        "text-muted-foreground hover:text-foreground focus-visible:text-foreground hidden md:inline-flex",
        className,
      )}
    >
      {/* Filled when pinned; pointed at or focused, a pin turns into what
          the click will do. */}
      {pinned ? (
        <>
          <PinIcon className="size-3.5 fill-current group-hover/ctl:hidden group-focus-visible/ctl:hidden" />
          <PinOffIcon className="hidden size-3.5 group-hover/ctl:block group-focus-visible/ctl:block" />
        </>
      ) : (
        <PinIcon className="size-3.5" />
      )}
    </RowControl>
  );
}

/**
 * The grip a row is dragged by in reorder mode, down its left edge inside the
 * row. 44px wide and the row's full height, so a thumb finds it without
 * aiming; the row's other controls are put away while it is up.
 *
 * touch-none gives the gesture to the drag instead of the scroller from the
 * first pixel.
 */
export function DragHandle({
  label,
  id,
  drag,
}: {
  /** What is being moved, for the label: "thread Fix the build". */
  label: string;
  id: string;
  drag: RowDrag | undefined;
}) {
  return (
    <button
      type="button"
      aria-label={`Move ${label}`}
      disabled={!drag}
      onPointerDown={drag && ((e) => drag.onHandlePointerDown(e, id))}
      onKeyDown={drag && ((e) => drag.onHandleKeyDown(e, id))}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute inset-y-0 left-0 flex w-11 cursor-grab touch-none items-center justify-center rounded-lg outline-none select-none [-webkit-touch-callout:none] focus-visible:ring-2 active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
    >
      <GripVerticalIcon aria-hidden className="size-3.5" />
    </button>
  );
}
