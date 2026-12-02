import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  EyeIcon,
  MessageSquareIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Elapsed } from "~/components/Elapsed";
import { RollupChips, rollupLabel } from "~/components/RollupChips";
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
import { jobLabel } from "~/lib/jobs";
import { cn } from "~/lib/utils";
import type { WorkNode, WorkRollup, WorkState } from "~/lib/work";
import { formatDuration } from "~/rows";
import { childStatus } from "~/threadTree";

import { jobLive, type NodeAction } from "./actions";

type Kind = WorkNode["kind"];

/** A node's state as an 8px dot (design 2.7). Shells and monitors that run
    are a steady grey: shown, never a reason to look. */
export function StateDot({ state, kind, className }: { state: WorkState; kind: Kind; className?: string }) {
  const watch = kind === "shell" || kind === "monitor";
  const halo =
    (state === "running" && !watch && "bg-primary") || (state === "waiting" && "bg-attention") || undefined;
  return (
    <span aria-hidden className={cn("relative flex size-2 shrink-0", className)}>
      {halo && <span className={cn("attention-ping absolute inset-0 rounded-full", halo)} />}
      <span
        className={cn(
          "relative size-2 rounded-full",
          state === "running" && (watch ? "bg-muted-foreground" : "bg-primary"),
          state === "waiting" && "bg-attention",
          state === "quiet" && "border-muted-foreground border-[1.5px]",
          state === "failed" && "bg-destructive",
          state === "done" && "bg-success opacity-80",
          (state === "stopped" || state === "interrupted") && "bg-muted-foreground",
        )}
      />
    </span>
  );
}

export function KindIcon({ kind, className }: { kind: Kind; className?: string }) {
  const Icon = kind === "thread" ? MessageSquareIcon : kind === "agent" ? BotIcon : kind === "shell" ? TerminalIcon : EyeIcon;
  return (
    <span aria-hidden className={cn("text-muted-foreground flex size-[18px] shrink-0 items-center justify-center", className)}>
      <Icon className="size-3.5" />
    </span>
  );
}

export function nodeTitle(n: WorkNode): string {
  if (n.thread) return n.thread.title || "Untitled";
  return n.job ? jobLabel(n.job) : n.id;
}

/** "34m" from milliseconds, for quiet and ago. */
function minutes(ms: number): string {
  const m = Math.max(1, Math.floor(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** A row's second line (design 2.10), and its tone. */
export function nodeLine(n: WorkNode, now: number): { text: string; tone?: "warn" | "fail" } {
  if (n.kind === "thread") {
    const t = n.thread!;
    const status = childStatus(t);
    if (n.state === "waiting") return { text: `needs you · ${status.toLowerCase()}`, tone: "warn" };
    if (n.state === "failed") return { text: "failed", tone: "fail" };
    if (n.state === "running") return { text: [t.harness, t.model].filter(Boolean).join(" · ") || "working" };
    return { text: status.toLowerCase() };
  }
  const j = n.job!;
  switch (n.state) {
    case "waiting":
      return { text: "waiting on you", tone: "warn" };
    case "quiet":
      return { text: `quiet ${minutes(now - (j.lastActivityAt ?? j.startedAt ?? now))}`, tone: "warn" };
    case "failed":
      return {
        text: [j.exitCode !== undefined ? `exit ${j.exitCode}` : "", lastLine(j.error) || "failed"].filter(Boolean).join(" · "),
        tone: "fail",
      };
    case "done":
      return { text: j.exitCode !== undefined ? `passed · exit ${j.exitCode}` : lastLine(j.activity) || "done" };
    case "stopped":
      return { text: "stopped" };
    case "interrupted":
      return { text: lastLine(j.error) ? `interrupted · ${lastLine(j.error)}` : "interrupted" };
    default:
      return { text: lastLine(j.activity) || (j.kind === "agent" ? "working…" : "running") };
  }
}

function lastLine(s: string | undefined): string {
  if (!s) return "";
  const lines = s.trim().split("\n");
  return lines[lines.length - 1] ?? "";
}

/**
 * A thread row's rollup less what its own line already says, so a phone's
 * line 2 does not read "1 needs you · needs you".
 */
export function beyondItself(n: WorkNode, r: WorkRollup): WorkRollup {
  if (n.kind !== "thread" || n.state !== "waiting") return r;
  return { ...r, needsYou: Math.max(0, r.needsYou - 1) };
}

/** How long it ran, or has run so far. */
function NodeTime({ n, className }: { n: WorkNode; className?: string }) {
  const j = n.job;
  if (!j?.startedAt) return null;
  return <Elapsed since={j.startedAt} finishedAt={j.finishedAt} className={className} />;
}

/** A finished duration as text, for a phone's line 2. */
export function ranFor(n: WorkNode): string {
  const j = n.job;
  if (!j?.startedAt || !j.finishedAt) return "";
  return formatDuration(j.finishedAt - j.startedAt);
}

/**
 * One row of the Work tree (design 2.6). The row opens the node (drills in,
 * or tails a shell); desktop rows carry their rollup chips, their time and a
 * stop on live jobs; a phone's carry a ⋯ for everything instead, and say
 * the time at the end of line 2.
 */
export function NodeRow({
  node,
  now,
  phone,
  dim,
  actions,
  onAction,
  onOpen,
  twisty,
  drill,
}: {
  node: WorkNode;
  now: number;
  phone: boolean;
  dim?: boolean;
  actions: NodeAction[];
  onAction: (a: NodeAction["key"]) => void;
  onOpen: () => void;
  /** Children shown inline, folded or not. */
  twisty?: { open: boolean; toggle: () => void };
  /** Children behind a drill: the row's chevron. */
  drill?: boolean;
}) {
  const title = nodeTitle(node);
  const line = nodeLine(node, now);
  const mono = node.kind === "shell" || node.kind === "monitor";
  const live = !!node.job && jobLive(node.job);
  const stop = !phone && live && actions.some((a) => a.key === "stop");
  const time = phone && node.job?.startedAt ? (node.job.finishedAt ? ranFor(node) : "") : "";
  const roll = node.rollup && rollupLabel(beyondItself(node, node.rollup));
  return (
    <div
      data-node={node.id}
      className={cn(
        "group/row hover:bg-accent/60 flex items-center gap-2 rounded-lg pr-1",
        phone ? "min-h-12 pl-1.5" : "min-h-11 pl-0.5",
        dim && "opacity-[.62]",
      )}
    >
      {!phone && (
        <button
          type="button"
          aria-label={twisty ? (twisty.open ? `Fold ${title}` : `Unfold ${title}`) : undefined}
          aria-expanded={twisty ? twisty.open : undefined}
          tabIndex={twisty ? 0 : -1}
          disabled={!twisty}
          onClick={twisty?.toggle}
          className="text-muted-foreground flex w-3.5 shrink-0 justify-center self-stretch outline-none disabled:pointer-events-none"
        >
          {twisty && (twisty.open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />)}
        </button>
      )}
      <button
        type="button"
        onClick={onOpen}
        className="focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-md py-1 text-left outline-none focus-visible:ring-2"
      >
        <StateDot state={node.state} kind={node.kind} />
        <KindIcon kind={node.kind} />
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate",
              mono ? "font-mono text-[12px]" : "font-medium",
              phone ? (mono ? "text-[13px]" : "text-[13.5px]") : !mono && "text-[12.5px]",
            )}
          >
            {title}
          </span>
          <span
            className={cn(
              "block truncate",
              phone ? "text-[12px]" : "text-[11px]",
              line.tone === "warn" ? "text-attention-foreground" : line.tone === "fail" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {phone && roll ? `${roll} · ` : ""}
            {line.text}
            {phone && live && node.job?.startedAt ? (
              <>
                {" · "}
                <Elapsed since={node.job.startedAt} />
              </>
            ) : time ? (
              ` · ${time}`
            ) : null}
          </span>
        </span>
        {!phone && node.rollup && <RollupChips rollup={node.rollup} />}
        {!phone && <NodeTime n={node} className="text-muted-foreground shrink-0 font-mono text-[10.5px]" />}
        {drill && <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />}
      </button>
      {stop && (
        <button
          type="button"
          aria-label={`Stop ${title}`}
          onClick={() => onAction("stop")}
          className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 hit-44 relative flex size-7 shrink-0 items-center justify-center rounded-md border outline-none"
        >
          <SquareIcon className="size-3 fill-current" />
        </button>
      )}
      {actions.length > 0 && (
        <RowMenu title={title} actions={actions} onAction={onAction} phone={phone} hidden={!phone && !stop} />
      )}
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

/** A section's header (design 2.2), with its action on the right. */
export function SectionHeader({
  id,
  children,
  action,
}: {
  id?: string;
  children: ReactNode;
  action?: { label: string; run: () => void };
}) {
  return (
    <div
      data-work-section={id}
      className="text-muted-foreground flex items-center gap-1.5 px-1.5 pt-2.5 pb-1 text-[10.5px] font-semibold tracking-[.06em] uppercase"
    >
      <h3 className="min-w-0 flex-1 truncate">{children}</h3>
      {action && (
        <button
          type="button"
          onClick={action.run}
          className="text-primary hit-44 relative text-[11.5px] font-medium tracking-normal normal-case outline-none hover:underline"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

/** "+N done", "History · N": a quiet row that unfolds more. */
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
        "text-muted-foreground hover:bg-accent/60 flex w-full items-center gap-2 rounded-lg px-1.5 text-left outline-none",
        phone ? "min-h-11 text-[13px]" : "min-h-9 text-[12px]",
      )}
    >
      {children}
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
