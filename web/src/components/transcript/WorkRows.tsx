import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useThread, useThreadStore } from "~/app/threadStore";
import { RollupChips } from "~/components/RollupChips";
import { KindIcon } from "~/components/work/marks";
import type { WorkNode, WorkRollup } from "~/lib/work";
import { cn } from "~/lib/utils";
import type { Item, ThreadState } from "~/protocol";

import { ApprovalChip } from "./ApprovalChip";
import type { WorkDot, WorkLine } from "./workLine";

// Background work in the transcript, one line each: where it was started and
// how it is going, from the first frame to the last. It never grows, so a live
// one is no taller than its closing line.

const DOT: Record<WorkDot, string> = {
  running: "bg-primary",
  watching: "bg-muted-foreground",
  quiet: "border-muted-foreground border-[1.5px]",
  waiting: "bg-attention",
  failed: "bg-destructive",
  done: "bg-success opacity-80",
  stopped: "bg-muted-foreground",
};

// A finished one says how it went quietly; what wants a look does not.
const TONE: Partial<Record<WorkDot, string>> = {
  waiting: "text-attention-foreground",
  quiet: "text-attention-foreground",
  failed: "text-destructive",
};

export function WorkRows({ children }: { children: ReactNode }) {
  return <ul className="fade-in w-full">{children}</ul>;
}

/** The shape of one line: 44px tall on a phone, its content's from md up. */
export const ROW_LOOK =
  "relative flex min-h-11 w-full min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12px] md:min-h-0";
export const ROW_TAP =
  "hit-44 hover:bg-accent/40 focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2";

/** One piece of work: dot, kind, name, state, chips. A button when there is
    somewhere to go. */
export function WorkRowLine({
  item,
  line,
  kind,
  rollup,
  onOpen,
}: {
  item: Item;
  line: WorkLine;
  kind: WorkNode["kind"];
  rollup?: WorkRollup;
  onOpen?: () => void;
}) {
  const mono = kind === "shell" || kind === "monitor";
  const body = (
    <>
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[line.dot])} />
      <KindIcon kind={kind} className="-mx-0.5" />
      <span className={cn("min-w-0 shrink truncate", mono ? "font-mono text-[11.5px]" : "font-medium")}>{line.name}</span>
      {/* Gives way to the name only past half the line: a reason can be long. */}
      <span className={cn("max-w-[55%] min-w-0 shrink-0 truncate", TONE[line.dot] ?? "text-muted-foreground")}>
        {line.detail}
      </span>
      {rollup && <RollupChips rollup={rollup} />}
    </>
  );
  return (
    <li data-item-id={item.id} className="flex min-w-0 items-center">
      {onOpen ? (
        <button type="button" onClick={onOpen} aria-label={`${line.name}, ${line.detail}`} className={cn(ROW_LOOK, ROW_TAP)}>
          {body}
        </button>
      ) : (
        <div className={ROW_LOOK}>{body}</div>
      )}
      {item.approval === "pending" && (
        <span className="ml-1 flex shrink-0 items-center">
          <ApprovalChip approval="pending" />
        </span>
      )}
    </li>
  );
}

/** Re-renders a live row's caller every half-minute, for the one thing that
    changes with nothing happening: work going quiet. Idle once nothing runs. */
export function useLiveNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [live]);
  return now;
}

// Handed out as a string, so a frame that asks for nothing new leaves it equal.
const pendingKey = (s: ThreadState | null) =>
  (s?.pendingPermissions ?? []).flatMap((p) => p.jobId ?? []).join("\n");

/** The jobs with a request waiting on the user. */
export function usePendingJobs(): ReadonlySet<string> {
  const key = useThread(useThreadStore(), pendingKey);
  return useMemo(() => new Set(key ? key.split("\n") : []), [key]);
}
