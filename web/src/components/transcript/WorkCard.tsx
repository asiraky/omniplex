import { EyeIcon, MessageSquareIcon, TerminalIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { Elapsed } from "~/components/Elapsed";
import { RollupChips } from "~/components/RollupChips";
import { Spinner } from "~/components/ui/spinner";
import { threadRollup, type WorkRollup } from "~/lib/work";
import { OpenThreadContext } from "~/lib/threadMentions";
import { cn } from "~/lib/utils";
import type { Item, Job, ThreadState } from "~/protocol";
import type { WorkKind } from "~/rows";

import { ApprovalChip } from "./ApprovalChip";
import { jobByCall } from "./workCalls";
import {
  delegateLine,
  moreLabel,
  shellLine,
  shortDuration,
  ThreadTreeContext,
  worstFirst,
  type DelegateLine,
  type WorkDot,
  type WorkLine,
} from "./workLine";

// Work a turn started in the background, as a card that stays in the
// transcript where it was started: a shell, a monitor, or the threads it
// delegated. Live, each row says what its work is doing; ended, it settles to
// one line saying how it went, and that line is kept. The transcript is where
// you see why something ran; the Work panel is where you see what is running,
// and tapping a row takes you there (or, for a thread, to the thread).

/** How many delegated threads show before the rest fold behind "+N more". */
const SHOWN = 3;

export function WorkCard({
  work,
  items,
  onOpenJobs,
}: {
  work: WorkKind;
  items: Item[];
  onOpenJobs?: (jobId?: string) => void;
}) {
  if (work === "delegate") return <DelegateCard items={items} />;
  return <ShellCard kind={work} items={items} onOpen={onOpenJobs} />;
}

const DOT: Record<WorkDot, string> = {
  running: "bg-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary)_25%,transparent)]",
  watching: "bg-muted-foreground",
  quiet: "border-muted-foreground border-[1.5px]",
  waiting: "bg-attention shadow-[0_0_0_3px_color-mix(in_oklch,var(--attention)_35%,transparent)]",
  failed: "bg-destructive",
  done: "bg-success opacity-80",
  stopped: "bg-muted-foreground",
};

function Frame({
  icon: Icon,
  label,
  live,
  children,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  live?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="fade-in bg-card/60 w-full overflow-hidden rounded-lg border">
      <div className="text-muted-foreground flex items-center gap-1.5 px-2.5 pt-[7px] pb-0.5 font-mono text-[10px] tracking-[0.06em] uppercase">
        <Icon className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {live ? <Spinner className="text-primary size-3.5" /> : null}
      </div>
      <ul className="py-1">{children}</ul>
    </div>
  );
}

/** One row: dot, kind, name over what it is doing, chips, time. A button when
    there is somewhere to go. */
function Node({
  line,
  icon: Icon,
  mono,
  rollup,
  onOpen,
  after,
}: {
  line: WorkLine;
  icon: ComponentType<{ className?: string }>;
  mono?: boolean;
  rollup?: WorkRollup;
  onOpen?: () => void;
  /** Beside the row, not in it: a button of its own. */
  after?: ReactNode;
}) {
  const body = (
    <>
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[line.dot])} />
      <Icon className="text-muted-foreground size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate", mono ? "font-mono text-[12px]" : "text-[12.5px] font-medium")}>
          {line.name}
        </span>
        <span
          className={cn(
            "block truncate text-[11px]",
            line.dot === "quiet" ? "text-attention-foreground" : "text-muted-foreground",
          )}
        >
          {line.detail}
        </span>
      </span>
      {rollup && <RollupChips rollup={rollup} />}
      {line.since !== undefined ? (
        <Elapsed since={line.since} className="text-muted-foreground shrink-0 font-mono text-[10.5px]" />
      ) : line.ranFor !== undefined ? (
        <span className="text-muted-foreground shrink-0 font-mono text-[10.5px] tabular-nums">
          {shortDuration(line.ranFor)}
        </span>
      ) : null}
    </>
  );
  const look = "flex min-h-11 w-full min-w-0 flex-1 items-center gap-2 px-2.5 py-1 text-left";
  return (
    <li className="flex min-w-0 items-center">
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={`${line.name}, ${line.detail}`}
          className={cn(
            look,
            "hover:bg-accent/40 focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset",
          )}
        >
          {body}
        </button>
      ) : (
        <div className={look}>{body}</div>
      )}
      {after && <span className="flex shrink-0 items-center pr-2.5">{after}</span>}
    </li>
  );
}

// Re-renders a live row's caller every half-minute, for the one thing that
// changes with nothing happening: a shell going quiet. Idle once nothing runs.
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [live]);
  return now;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);

/**
 * Background shells or monitors. Each selects its own job from the store, so
 * a job tick redraws the card whose job it is and nothing else.
 */
function ShellCard({
  kind,
  items,
  onOpen,
}: {
  kind: "shell" | "monitor";
  items: Item[];
  onOpen?: (jobId?: string) => void;
}) {
  const jobsOf = useCallback(
    (s: ThreadState | null): (Job | undefined)[] => {
      const by = s ? jobByCall(s.jobs) : undefined;
      return items.map((item) => by?.get(item.id));
    },
    [items],
  );
  const jobs = useThread(useThreadStore(), jobsOf, shallow);
  const live = jobs.some((j) => j && (j.status === "running" || j.status === "paused"));
  const now = useNow(live);
  const label = kind === "shell" ? plural(items.length, "shell", "shells") : plural(items.length, "monitor", "monitors");
  return (
    <Frame icon={kind === "shell" ? TerminalIcon : EyeIcon} label={label}>
      {items.map((item, i) => (
        <Node
          key={item.id}
          line={shellLine(item, jobs[i], kind, now)}
          icon={kind === "shell" ? TerminalIcon : EyeIcon}
          mono
          onOpen={onOpen && (() => onOpen(jobs[i]?.id))}
          after={item.approval === "pending" ? <ApprovalChip approval="pending" /> : undefined}
        />
      ))}
    </Frame>
  );
}

/**
 * The threads a turn delegated, worst first: what needs you, what failed, what
 * still runs, then what is done. Past the first few the rest fold behind one
 * line that says what they are, and open in place.
 */
function DelegateCard({ items }: { items: Item[] }) {
  const tree = useContext(ThreadTreeContext);
  const open = useContext(OpenThreadContext);
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(
    () =>
      worstFirst(
        items.map((item): DelegateLine & { item: Item; rollup?: WorkRollup } => {
          const line = delegateLine(item, tree);
          const rollup = tree && line.threadId && tree.byId.has(line.threadId) ? threadRollup(tree, line.threadId) : undefined;
          return { ...line, item, rollup };
        }),
      ),
    [items, tree],
  );
  const shown = expanded ? lines : lines.slice(0, SHOWN);
  const hidden = lines.slice(shown.length);
  const live = lines.some((l) => l.dot === "running");
  return (
    <Frame icon={MessageSquareIcon} label={`delegated ${items.length} ${items.length === 1 ? "thread" : "threads"}`} live={live}>
      {shown.map((l) => (
        <Node
          key={l.item.id}
          line={l}
          icon={MessageSquareIcon}
          rollup={l.rollup}
          onOpen={open && l.threadId ? () => open(l.threadId!) : undefined}
          after={l.item.approval === "pending" ? <ApprovalChip approval="pending" /> : undefined}
        />
      ))}
      {hidden.length > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="text-muted-foreground hover:bg-accent/40 focus-visible:ring-ring flex min-h-11 w-full items-center py-1 pr-2.5 pl-[30px] text-left text-[12px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:min-h-9"
          >
            {moreLabel(hidden)}
          </button>
        </li>
      )}
    </Frame>
  );
}
