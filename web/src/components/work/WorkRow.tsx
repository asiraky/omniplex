import { ArrowUpRightIcon, ChevronRightIcon, EllipsisIcon, SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Elapsed } from "~/components/Elapsed";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "~/components/ui/sheet";
import { cn } from "~/lib/utils";
import type { WorkNode } from "~/lib/work";

import { jobLive, type NodeAction } from "./actions";
import { ranFor } from "./format";
import { nodeLine, nodeTitle } from "./line";
import { KindIcon, StateDot } from "./marks";

/** Rows deeper than this stop moving right: a phone has no room to give. */
const MAX_INDENT = 3;

/** How long it ran, or has run so far. */
function NodeTime({ n, className }: { n: WorkNode; className?: string }) {
  const j = n.job;
  if (!j?.startedAt) return null;
  return <Elapsed since={j.startedAt} finishedAt={j.finishedAt} className={className} />;
}

/**
 * One row of the Work view. Pressing it does one thing, and its end says
 * which: a thread opens in full ("Open ↗"), a job shows its detail here (›).
 * A live job has its stop beside it on a desktop; the rest is behind ⋯.
 */
export function NodeRow({
  node,
  now,
  phone,
  dim,
  depth = 0,
  actions,
  onAction,
  onOpen,
}: {
  node: WorkNode;
  now: number;
  phone: boolean;
  /** Finished: there to be read, not to be watched. */
  dim?: boolean;
  /** How far under another row it is. */
  depth?: number;
  actions: NodeAction[];
  onAction: (a: NodeAction["key"]) => void;
  onOpen: () => void;
}) {
  const title = nodeTitle(node);
  const line = nodeLine(node, now);
  const mono = node.kind === "shell" || node.kind === "monitor";
  const thread = node.kind === "thread";
  const live = !!node.job && jobLive(node.job);
  const stop = !phone && live && actions.some((a) => a.key === "stop");
  const ran = phone ? ranFor(node) : "";
  return (
    <div
      data-node={node.id}
      style={{ paddingLeft: Math.min(depth, MAX_INDENT) * (phone ? 14 : 18) }}
      className="group/row flex items-center"
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${thread ? "Open thread" : "Show"} ${title}, ${line.text}`}
        className={cn(
          "hover:bg-accent/60 active:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2",
          phone ? "min-h-[52px]" : "min-h-11",
        )}
      >
        <StateDot state={node.state} kind={node.kind} />
        <KindIcon kind={node.kind} />
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate",
              mono ? "font-mono" : "font-medium",
              phone ? (mono ? "text-[13px]" : "text-[14px]") : mono ? "text-[12px]" : "text-[13px]",
              dim && "text-muted-foreground",
            )}
          >
            {title}
          </span>
          <span
            className={cn(
              "block truncate",
              phone ? "text-[12.5px]" : "text-[11.5px]",
              line.tone === "warn" ? "text-attention-foreground" : line.tone === "fail" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {line.text}
            {phone && live && node.job?.startedAt ? (
              <>
                {" · "}
                <Elapsed since={node.job.startedAt} />
              </>
            ) : ran ? (
              ` · ${ran}`
            ) : null}
          </span>
        </span>
        {!phone && <NodeTime n={node} className="text-muted-foreground shrink-0 font-mono text-[11px]" />}
        {thread ? (
          <span aria-hidden className="text-muted-foreground group-hover/row:text-foreground flex shrink-0 items-center gap-0.5 text-[12px] font-medium">
            Open
            <ArrowUpRightIcon className="size-3.5" />
          </span>
        ) : (
          <ChevronRightIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
        )}
      </button>
      {stop && (
        <button
          type="button"
          aria-label={`Stop ${title}`}
          title="Stop"
          onClick={() => onAction("stop")}
          className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 focus-visible:ring-ring hit-44 relative flex size-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2"
        >
          <SquareIcon className="size-3 fill-current" />
        </button>
      )}
      {actions.length > 0 && <RowMenu title={title} actions={actions} onAction={onAction} phone={phone} hidden={!phone} />}
    </div>
  );
}

/**
 * A row's ⋯: a menu on a desktop, an action sheet on a phone, where a menu's
 * small items under a thumb are the wrong shape.
 */
export function RowMenu({
  title,
  actions,
  onAction,
  phone,
  hidden,
  label,
}: {
  title: string;
  actions: NodeAction[];
  onAction: (a: NodeAction["key"]) => void;
  phone: boolean;
  /** Shown on hover only (desktop rows with nothing else at the end). */
  hidden?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = (
    <button
      type="button"
      aria-label={label ?? `More for ${title}`}
      onClick={phone ? () => setOpen(true) : undefined}
      className={cn(
        "text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring hit-44 relative flex size-7 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2",
        hidden && "pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:data-[state=open]:opacity-100",
      )}
    >
      <EllipsisIcon className="size-4" />
    </button>
  );
  if (phone) {
    return (
      <>
        {trigger}
        <ActionSheet
          open={open}
          onOpenChange={setOpen}
          title={title}
          actions={actions}
          onAction={(k) => {
            setOpen(false);
            onAction(k);
          }}
        />
      </>
    );
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {actions.map((a) => (
          <DropdownMenuItem key={a.key} variant={a.destructive ? "destructive" : "default"} onSelect={() => onAction(a.key)}>
            {a.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A phone's action sheet: the actions as full-width 48px rows. */
export function ActionSheet({
  open,
  onOpenChange,
  title,
  actions,
  onAction,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  actions: NodeAction[];
  onAction: (a: NodeAction["key"]) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className="gap-0 rounded-t-[18px] px-2 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]"
      >
        <SheetTitle className="text-muted-foreground truncate px-3 py-2 text-[12px] font-medium">{title}</SheetTitle>
        <SheetDescription className="sr-only">Actions for {title}</SheetDescription>
        {actions.map((a) => (
          <button
            key={a.key}
            type="button"
            onClick={() => onAction(a.key)}
            className={cn(
              "hover:bg-accent flex min-h-12 w-full items-center rounded-lg px-3 text-left text-[15px] outline-none",
              a.destructive && "text-destructive",
            )}
          >
            {a.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => onOpenChange(false)}
          className="hover:bg-accent text-muted-foreground mt-1 flex min-h-12 w-full items-center justify-center rounded-lg border text-[15px] outline-none"
        >
          Cancel
        </button>
      </SheetContent>
    </Sheet>
  );
}

/** A section's header: what it holds, and how many of them are going. */
export function SectionHeader({ children, note, phone }: { children: ReactNode; note?: ReactNode; phone: boolean }) {
  return (
    <h3 className={cn("flex items-baseline gap-1.5 px-1.5 pt-3.5 pb-1 font-semibold", phone ? "text-[13.5px]" : "text-[12.5px]")}>
      {children}
      {note && <span className="text-muted-foreground font-normal tabular-nums">{note}</span>}
    </h3>
  );
}

/** "12 finished", "History": a quiet row that unfolds more. */
export function FoldRow({
  phone,
  onClick,
  children,
  expanded,
}: {
  phone: boolean;
  onClick: () => void;
  children: ReactNode;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      className={cn(
        "text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:ring-ring flex w-full items-center gap-2 rounded-lg px-1.5 text-left outline-none transition-colors focus-visible:ring-2",
        phone ? "min-h-11 text-[13px]" : "min-h-9 text-[12px]",
      )}
    >
      <span className="min-w-0 flex-1 truncate tabular-nums">{children}</span>
      {expanded !== undefined && (
        <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
      )}
    </button>
  );
}

/** Asks before something that cannot be taken back. */
export function Confirm({
  open,
  title,
  description,
  confirm,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  description: string;
  confirm: string;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onCancel()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
