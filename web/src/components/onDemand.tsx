import { ArrowLeftIcon, XIcon } from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";

import { chunk, type Chunk } from "~/lib/chunk";
import { cn } from "~/lib/utils";
import { useChunk, type LoadState } from "~/useChunk";
import { storedPanelWidth } from "~/lib/panelWidth";
import { useDocksPanel, useIsDesktop } from "~/useMediaQuery";

import { ChunkFallback } from "./ChunkFallback";
import { IconButton } from "./IconButton";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { EnteredContext } from "./ui/entered";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "./ui/sheet";

/**
 * What the placeholder stands in for:
 * - dialog: a card at every size
 * - task: a card, the whole screen on a phone
 * - sheet: a card, a sheet from the bottom on a phone
 * - bottom: a sheet from the bottom at every size
 * - page: over the whole viewport
 * - pane: the column beside the sidebar
 * - panel: the panel beside the chat, or over it where there is no room
 */
type Shape = "dialog" | "task" | "sheet" | "bottom" | "page" | "pane" | "panel";

/** Takes a place in the layout or all of it, rather than sliding in over the app. */
const isPage = (shape: Shape) => shape === "page" || shape === "pane";

interface Surface<P> {
  shape: Shape;
  title: string;
  /** Hides the title where the real one shows none there. */
  bare?: boolean;
  className?: string;
  /** How the user leaves. Left out, the surface's own `onClose` or `onOpenChange`. */
  close?: (props: P) => void;
}

/** What to draw while the code is missing: a surface's shape, or anything else. */
type Placeholder<P> = Surface<P> | ((load: LoadState, props: P) => ReactNode);

type Closable = { open?: boolean; onClose?: () => void; onOpenChange?: (open: boolean) => void };

/**
 * A component whose code arrives the first time it is shown, in place of
 * React.lazy: until then a placeholder answers the tap, and if the download
 * fails it says so and offers another try, rather than taking the app down.
 * One with an `open` prop fetches nothing before it first opens, and stays
 * mounted after, so it can animate closed. `code` is for fetching it early.
 */
export function onDemand<P extends object>(
  importer: () => Promise<ComponentType<P>>,
  placeholder: Placeholder<P>,
): ComponentType<P> & { code: Chunk<ComponentType<P>> } {
  const code = chunk(importer);
  function OnDemand(props: P) {
    const { open = true, onClose, onOpenChange }: Closable = props;
    const [opened, setOpened] = useState(open);
    // Whether a placeholder is on screen for this opening, so what replaces it
    // does not make its entrance a second time.
    const [stoodIn, setStoodIn] = useState(false);
    if (open && !opened) setOpened(true);
    const { loaded: Loaded, ...load } = useChunk(code, open);
    const standsIn = open && !Loaded;
    if (standsIn !== stoodIn && (standsIn || !open)) setStoodIn(standsIn);

    if (!opened) return null;
    if (Loaded) {
      return (
        // Only over the app is there an entrance to skip.
        <EnteredContext value={stoodIn && typeof placeholder !== "function" && !isPage(placeholder.shape)}>
          <Loaded {...props} />
        </EnteredContext>
      );
    }
    if (typeof placeholder === "function") return placeholder(load, props);
    const { close, ...surface } = placeholder;
    return (
      <StandIn
        {...surface}
        {...load}
        open={open}
        onClose={() => (close ? close(props) : onClose ? onClose() : onOpenChange?.(false))}
      />
    );
  }
  return Object.assign(OnDemand, { code });
}

/** A surface with its code still to come: its title, a way out, and how the download is going. */
function StandIn({
  shape,
  title,
  bare,
  className,
  open,
  onClose,
  ...load
}: LoadState & Omit<Surface<never>, "close"> & { open: boolean; onClose: () => void }) {
  const isDesktop = useIsDesktop();
  const docked = useDocksPanel();
  const body = <ChunkFallback {...load} className="flex-1 p-6 text-sm" />;
  if (isPage(shape)) {
    const page = shape === "page";
    return (
      <section
        aria-label={title}
        className={cn("flex min-w-0 flex-1 flex-col", page && "bg-background fixed inset-0 z-50")}
      >
        <header className="flex items-center gap-2 px-2 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2 md:px-4">
          <IconButton label="Close" onClick={onClose}>
            {page ? <XIcon /> : <ArrowLeftIcon />}
          </IconButton>
          <h1 className="text-[15px] font-semibold">{title}</h1>
        </header>
        {body}
      </section>
    );
  }
  if (shape === "panel" && docked) {
    if (!open) return null;
    return (
      <aside aria-label={title} style={{ width: storedPanelWidth() }} className="flex min-w-0 shrink flex-col border-l">
        <IconButton label="Close" onClick={onClose} className="m-1 self-end">
          <XIcon />
        </IconButton>
        {body}
      </aside>
    );
  }
  const onOpenChange = (o: boolean) => !o && onClose();
  if (shape === "bottom" || shape === "panel" || (shape === "sheet" && !isDesktop)) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side={shape === "panel" ? "right" : "bottom"}
          aria-describedby={undefined}
          className={cn("gap-0", shape === "panel" && "w-full sm:max-w-none", className)}
        >
          <SheetHeader className={cn(bare && "sr-only")}>
            <SheetTitle>{title}</SheetTitle>
          </SheetHeader>
          {body}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        fullscreenOnMobile={shape === "task"}
        className={cn("flex flex-col gap-0 p-0", className)}
      >
        <DialogHeader
          className={cn(
            "px-6 pt-[calc(1rem+env(safe-area-inset-top))] pr-16 text-left md:pt-4",
            bare && "sr-only",
          )}
        >
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
