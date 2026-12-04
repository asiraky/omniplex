import { Tooltip as TooltipPrimitive } from "radix-ui";
import { useRef, useState, type ReactNode } from "react";

import { chunk } from "~/lib/chunk";
import { CAN_HOVER, DESKTOP } from "~/useMediaQuery";

import type { CardProps } from "./ThreadHoverCardBody";

/** Long enough that sweeping the pointer down the list opens nothing. */
const OPEN_DELAY_MS = 500;

// The card's contents, fetched once a mouse is over the list rather than with
// the first paint: a phone never shows one, and a mouse resting on a row for
// the open delay gives the fetch long enough to land.
const body = chunk(() => import("./ThreadHoverCardBody").then((m) => m.ThreadHoverCardBody));

/** Fetch the card's contents now, for a caller that cannot wait for the first hover. */
export const loadThreadHoverCard = () => body.load();

/**
 * Only with a mouse, and only beside a docked sidebar. Touch has no hover;
 * below md the sidebar is a sheet that fills the screen, so a card beside it
 * would open off the edge, and the row there is wide enough to say most of
 * what the card would. Read when the card is about to open rather than held in
 * a hook, so a list of rows keeps no media listeners for it.
 */
function previewable() {
  return window.matchMedia(CAN_HOVER).matches && window.matchMedia(DESKTOP).matches;
}

/**
 * The preview a sidebar row opens when a mouse rests on it: the whole title,
 * what the thread is doing, and where it works. Desktop only (see
 * `previewable`); a tap still just opens the thread.
 *
 * Built on the tooltip primitive rather than a hover card: a tooltip closes the
 * moment the row is pressed and does not reopen from the focus that press
 * gives the row. It opens only while the pointer is actually on the row, so
 * focus arriving any other way — the window regaining focus, a menu handing
 * it back — does not put a card over the transcript.
 *
 * Its own provider, so every row waits out the delay: the app's shared one
 * would skip it within moments of any tooltip closing, and the card would
 * flash open for every row the pointer crossed.
 */
export function ThreadHoverCard({
  disabled,
  children,
  ...card
}: CardProps & {
  /** No card at all: the row is in reorder mode, something to move. */
  disabled?: boolean;
  /** The row's button: the card's trigger. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pointerOn = useRef(false);
  if (disabled) return children;
  const Body = body.get();
  return (
    <TooltipPrimitive.Provider delayDuration={OPEN_DELAY_MS} skipDelayDuration={0} disableHoverableContent>
      <TooltipPrimitive.Root
        open={open}
        onOpenChange={(next) => {
          const show = next && pointerOn.current && previewable();
          // Not here yet: open once it is, if the pointer stayed.
          if (show && !body.get()) void body.load().then((got) => got && pointerOn.current && setOpen(true));
          else setOpen(show);
        }}
      >
        <TooltipPrimitive.Trigger
          asChild
          onPointerMove={(e) => {
            if (e.pointerType === "touch") return;
            pointerOn.current = true;
            void body.load();
          }}
          onPointerLeave={() => {
            pointerOn.current = false;
          }}
        >
          {children}
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            data-slot="thread-hover-card"
            side="right"
            align="start"
            sideOffset={8}
            collisionPadding={8}
            className="bg-popover text-popover-foreground animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 z-50 w-72 max-w-(--radix-tooltip-content-available-width) origin-(--radix-tooltip-content-transform-origin) rounded-lg border p-3 shadow-md"
          >
            {Body && <Body {...card} />}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
