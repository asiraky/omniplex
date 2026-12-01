import { ChevronUpIcon, ListIcon } from "lucide-react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import type { ThreadMeta, ThreadState } from "~/protocol";
import { liveJobCounts, liveJobsLabel } from "~/lib/jobs";
import { cn } from "~/lib/utils";
import { childStatus, stripLabel } from "~/threadTree";

const NOTHING_WAITS: ThreadMeta[] = [];

/**
 * One line above the composer naming what is running beside the conversation:
 * "2 agents, 1 shell", and the threads this one delegated, "1 thread". It is
 * about liveness, not the turn — it stays while a backgrounded agent works on
 * after the turn that started it has ended. Agents and threads pulse; a lone
 * shell or monitor is a steady dot.
 *
 * A delegated thread waiting on the user says so first, in the warning colour,
 * and the strip goes to it rather than to the jobs panel, where it would be
 * one row among however many the thread delegated: with one waiting, straight
 * to it; with several, a list of just those, and the panel last. With none
 * waiting it opens the jobs panel.
 *
 * It selects what it says rather than the jobs, so a job's progress (its
 * activity line, its token count) rerenders it only when the line changes.
 */
export function JobsStrip({
  onOpen,
  onOpenWaiting,
  delegatedLive = 0,
  needsYou = NOTHING_WAITS,
}: {
  /** Opens the jobs panel. */
  onOpen: () => void;
  /** Goes to a delegated thread that is waiting on the user. */
  onOpenWaiting: (id: string) => void;
  /** Delegated threads still working. */
  delegatedLive?: number;
  /** Delegated threads waiting on the user, in the jobs panel's order. */
  needsYou?: ThreadMeta[];
}) {
  const { agents, shells, monitors, label: jobs } = useThread(useThreadStore(), stripFields, shallow);
  const waiting = needsYou.length;
  if (agents + shells + monitors + delegatedLive + waiting === 0) return null;
  const label = stripLabel(jobs, { live: delegatedLive, needsYou: waiting });
  const warn = waiting > 0;
  const pulsing = warn || agents > 0 || delegatedLive > 0;
  const tone = warn ? "bg-attention" : "bg-primary";
  const list = waiting > 1;
  const pill = (
    <button
      type="button"
      onClick={list ? undefined : waiting === 1 ? () => onOpenWaiting(needsYou[0].id) : onOpen}
      className={cn(
        "bg-card/90 hover:text-foreground focus-visible:ring-ring flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-[12px] shadow-sm backdrop-blur outline-none focus-visible:ring-2",
        warn ? "border-attention/50 text-attention-foreground" : "text-muted-foreground",
      )}
    >
      <span className="relative flex size-2 shrink-0" aria-hidden>
        {pulsing && (
          <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60 motion-reduce:animate-none", tone)} />
        )}
        <span className={cn("relative inline-flex size-2 rounded-full", pulsing ? tone : "bg-primary/60")} />
      </span>
      <span className="truncate">{label}</span>
      {list && <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />}
    </button>
  );
  return (
    <div className="flex justify-center px-3 pb-1.5">
      {list ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>{pill}</DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="center" className="w-72 max-w-[calc(100vw-1.5rem)]">
            <DropdownMenuLabel className="text-muted-foreground text-[11px] font-medium">
              Waiting on you
            </DropdownMenuLabel>
            {needsYou.map((t) => (
              <WaitingItem key={t.id} thread={t} onSelect={() => onOpenWaiting(t.id)} />
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onOpen} className="min-h-10 text-[13px]">
              <ListIcon />
              All jobs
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

function stripFields(state: ThreadState | null) {
  const jobs = state?.jobs ?? [];
  return { ...liveJobCounts(jobs), label: liveJobsLabel(jobs) };
}
