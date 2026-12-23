import { useMemo } from "react";

import { Markdown } from "~/components/Markdown";
import { mergeChildren, useAgentChildren } from "~/components/panel/useAgentChildren";
import { RetryRow } from "~/components/RetryRow";
import { Spinner } from "~/components/ui/spinner";
import { isLive } from "~/lib/jobs";
import { cn } from "~/lib/utils";
import type { Item, Job } from "~/protocol";

function ToolMark({ it }: { it: Item }) {
  const s = it.status;
  return (
    <span
      className={cn(
        "mt-1.5 size-1.5 shrink-0 rounded-full",
        (s === "pending" || s === "in_progress") && "bg-primary animate-pulse",
        s === "completed" && "bg-success",
        s === "failed" && "bg-destructive",
        s === "cancelled" && "bg-muted-foreground",
      )}
    />
  );
}

/**
 * What one agent did: its tool calls and messages. The snapshot holds part
 * of a running agent's narration and none of a settled one's, so the rest is
 * read on open; `items` is what the page holds (empty for another thread).
 */
export function AgentPane({ threadId, job, items, hasKids }: { threadId: string; job: Job; items: Item[]; hasKids: boolean }) {
  const live = useMemo(
    () => (job.toolCallId ? items.filter((it) => it.parentId === job.toolCallId) : []),
    [items, job.toolCallId],
  );
  const spawn = job.toolCallId ? items.find((it) => it.id === job.toolCallId) : undefined;
  const wanted = !!job.toolCallId && (!spawn || (spawn.childrenBefore ?? 0) > 0);
  const fetched = useAgentChildren(threadId, job.toolCallId, wanted);
  const fetchedItems = fetched.status === "ready" ? fetched.items : undefined;
  const mine = useMemo(() => mergeChildren(fetchedItems, live), [fetchedItems, live]);

  return (
    <div className="space-y-1.5 px-1 py-1">
      {/* Why it stopped, as it was told: whatever started it has this too. */}
      {job.status === "failed" && (
        <p className="bg-muted text-muted-foreground rounded-md px-2.5 py-2 text-[12px] break-words whitespace-pre-wrap">
          This agent stopped early{job.error ? `: ${job.error}` : "."}
        </p>
      )}
      {fetched.status === "loading" && (
        <p className="text-muted-foreground flex items-center gap-1.5 px-1 py-1 text-[12px]">
          <Spinner className="text-primary size-3" />
          Loading this agent's activity…
        </p>
      )}
      {fetched.status === "error" && <RetryRow className="px-1" message={fetched.error} onRetry={fetched.retry} />}
      {fetched.status !== "loading" && fetched.status !== "error" && mine.length === 0 && !hasKids && (
        <p className="text-muted-foreground px-1 py-4 text-center text-[12px]">
          {isLive(job) ? "Nothing recorded for this agent yet." : "This agent left no record of what it did."}
        </p>
      )}
      {mine.map((it) =>
        it.kind === "tool" ? (
          <div key={it.id} className="flex items-start gap-2 px-1 text-[11.5px]">
            <ToolMark it={it} />
            <span className="min-w-0 flex-1 truncate font-mono">{it.title || it.toolKind}</span>
          </div>
        ) : it.kind === "message" && it.text ? (
          <div
            key={it.id}
            className={cn(
              "min-w-0 overflow-hidden rounded-md px-2 py-1 text-[12px] break-words [&_pre]:overflow-x-auto",
              it.contentKind === "thought" ? "text-muted-foreground italic" : "bg-card/60 border",
            )}
          >
            <Markdown text={it.text} />
          </div>
        ) : null,
      )}
    </div>
  );
}
