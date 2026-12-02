import { BotIcon, EyeIcon, MessageSquareIcon, TerminalIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { LiveRow, WorkNode, WorkState } from "~/lib/work";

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

/** A strip row's dot: grey for work nobody waits on. */
export function RowDot({ row }: { row: LiveRow }) {
  return <StateDot state={row.state} kind={row.muted ? "shell" : row.node.kind} />;
}

export function KindIcon({ kind, className }: { kind: Kind; className?: string }) {
  const Icon = kind === "thread" ? MessageSquareIcon : kind === "agent" ? BotIcon : kind === "shell" ? TerminalIcon : EyeIcon;
  return (
    <span aria-hidden className={cn("text-muted-foreground flex size-[18px] shrink-0 items-center justify-center", className)}>
      <Icon className="size-3.5" />
    </span>
  );
}
