import { FolderGit2Icon, FolderIcon, GitBranchIcon } from "lucide-react";
import type { ReactNode } from "react";

import { HarnessBadge } from "~/components/HarnessBadge";
import { fmtAgo } from "~/lib/format";
import { cn } from "~/lib/utils";
import type { ThreadMeta } from "~/protocol";
import { attentionLabel } from "~/threadStatus";
import { useNow } from "~/useNow";

export type CardProps = {
  s: ThreadMeta;
  /** The row's own `new` badge: the card says it in words, never on its own reckoning. */
  isNew: boolean;
  projectName: (id?: string) => string | undefined;
  accentOf: (harness: string) => string | undefined;
};

function Line({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span className="flex h-4 shrink-0 items-center">{icon}</span>
      <span className="min-w-0 break-all">{children}</span>
    </div>
  );
}

/**
 * The card itself. Everything on it is already in the sidebar's summary of
 * the thread: hovering never asks the server for anything.
 */
export function ThreadHoverCardBody({ s, isNew, projectName, accentOf }: CardProps) {
  const now = useNow();
  const status = attentionLabel(s);
  const project = projectName(s.projectId);
  const ago = fmtAgo(s.updatedAt, now);
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[13px] leading-snug font-medium [overflow-wrap:anywhere]">
        {s.title || "Untitled"}
      </div>
      {status && (
        <div className="flex items-center gap-2 text-xs">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              status.tone === "busy" && "bg-primary motion-safe:animate-pulse",
              status.tone === "waiting" && "bg-attention",
              status.tone === "failed" && "bg-destructive",
              status.tone === "quiet" && "bg-muted-foreground/50",
            )}
          />
          <span>{status.label}</span>
          {isNew && <span className="text-muted-foreground">· new since you last looked</span>}
        </div>
      )}
      <div className="text-muted-foreground grid gap-1 font-mono text-[11px]">
        {project && <Line icon={<FolderIcon aria-hidden className="size-3" />}>{project}</Line>}
        {/* The row shortens the checkout to two segments, or drops it for the
            branch; the whole path is what tells two worktrees of one project
            apart. */}
        <Line icon={<FolderGit2Icon aria-hidden className="size-3" />}>{s.cwd}</Line>
        {s.branch && <Line icon={<GitBranchIcon aria-hidden className="size-3" />}>{s.branch}</Line>}
        <Line icon={<HarnessBadge harness={s.harness} accent={accentOf(s.harness)} className="size-3" />}>
          {[s.model || s.harness, s.mode].filter(Boolean).join(" · ")}
        </Line>
      </div>
      <div className="text-muted-foreground flex flex-wrap gap-x-2 text-[11px]">
        <span>Updated {ago === "now" ? "just now" : `${ago} ago`}</span>
        {!!s.scheduledCount && (
          <span>
            · {s.scheduledCount} scheduled message
            {s.scheduledCount === 1 ? "" : "s"}
          </span>
        )}
      </div>
    </div>
  );
}
