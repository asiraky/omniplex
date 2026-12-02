import { BotIcon, ChevronRightIcon } from "lucide-react";
import { memo, useCallback } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { Elapsed } from "~/components/Elapsed";
import { ProviderLogo } from "~/components/ProviderLogo";
import { Spinner } from "~/components/ui/spinner";
import { fmtTokens } from "~/lib/format";
import { agentStatus, jobDone, jobLabel, type AgentStatus } from "~/lib/jobs";
import { PROVIDER_LOGOS } from "~/lib/providerLogos";
import { cn } from "~/lib/utils";
import type { Item, Job, ThreadState } from "~/protocol";

import { agentLine, blocksTurn } from "./workLine";
import { useLiveNow, usePendingJobs, WorkRowLine, WorkRows } from "./WorkRows";

// A batch of subagents. While the turn is stopped on one of them, a card: it is
// what the turn is doing, and the transcript has nothing under it yet. Otherwise
// one line each, as all background work is: a spawned agent keeps running after
// the turn that started it, so the line reads from the live job rather than the
// tool item where it can. Each agent is its own tap target: it opens the Work
// panel on that agent.
//
// It selects its own agents' jobs from the store, one per item, rather than
// being handed the thread's: jobs tick far more often than anything else in
// the transcript, and this way a tick redraws the card whose agent it is and
// not the transcript, nor the other cards.
export function JobsCard({
  items,
  onOpen,
}: {
  items: Item[];
  onOpen?: (jobId?: string) => void;
}) {
  const jobsOf = useCallback(
    (s: ThreadState | null) =>
      items.map((item) => s?.jobs.find((j) => j.toolCallId === item.id)),
    [items],
  );
  const jobs = useThread(useThreadStore(), jobsOf, shallow);
  const harness = useThread(useThreadStore(), harnessOf);
  const pending = usePendingJobs();
  const now = useLiveNow(jobs.some((j) => j && !jobDone(j.status)));
  if (!items.some((item, i) => blocksTurn(item, jobs[i]))) {
    return (
      <WorkRows>
        {items.map((item, i) => (
          <WorkRowLine
            key={item.id}
            item={item}
            line={agentLine(item, jobs[i], now, pending)}
            kind="agent"
            onOpen={onOpen && (() => onOpen(jobs[i]?.id))}
          />
        ))}
      </WorkRows>
    );
  }
  const rows = items.map((item, i) => ({
    item,
    job: jobs[i],
    status: agentStatus(jobs[i], item),
  }));
  const live = rows.some(
    (r) => r.status === "running" || r.status === "queued",
  );
  const count = items.length === 1 ? "1 agent" : `${items.length} agents`;
  return (
    <div className="fade-in bg-card/60 w-full overflow-hidden rounded-lg border">
      <div className="text-muted-foreground flex items-center gap-2 px-3 pt-2 font-mono text-[10px] tracking-wide uppercase">
        <BotIcon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{count}</span>
        {live ? <Spinner className="text-primary size-3.5" /> : null}
      </div>
      <ul className="py-1">
        {rows.map(({ item, job, status }) => (
          <AgentRow
            key={item.id}
            item={item}
            job={job}
            status={status}
            harness={harness}
            onOpen={onOpen}
          />
        ))}
      </ul>
    </div>
  );
}

const harnessOf = (s: ThreadState | null) => s?.harness ?? "";

// How each status reads: its word, the dot on the avatar, and the word's colour.
const STATUS: Record<
  AgentStatus,
  { label: string; dot: string; tone: string }
> = {
  queued: {
    label: "queued",
    dot: "bg-muted-foreground/60",
    tone: "text-muted-foreground",
  },
  running: {
    label: "running",
    dot: "bg-primary animate-pulse",
    tone: "text-primary",
  },
  waiting: {
    label: "waiting",
    dot: "bg-amber-400",
    tone: "text-amber-500 dark:text-amber-400",
  },
  completed: {
    label: "done",
    dot: "bg-success",
    tone: "text-muted-foreground",
  },
  failed: { label: "failed", dot: "bg-destructive", tone: "text-destructive" },
  stopped: {
    label: "stopped",
    dot: "bg-muted-foreground",
    tone: "text-muted-foreground",
  },
};

/** The harness's mark in a disc, with the agent's status as a dot on its rim. */
function AgentAvatar({
  harness,
  status,
}: {
  harness: string;
  status: AgentStatus;
}) {
  return (
    <span className="bg-muted relative flex size-6 shrink-0 items-center justify-center rounded-full">
      {PROVIDER_LOGOS[harness] ? (
        <ProviderLogo provider={harness} className="size-3.5" />
      ) : (
        <BotIcon className="text-muted-foreground size-3.5" />
      )}
      <span
        aria-hidden
        className={cn(
          "ring-card absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2",
          STATUS[status].dot,
        )}
      />
    </span>
  );
}

/** The second line: why it failed, else what it is doing or last did, and its tokens. */
function AgentActivity({
  job,
  status,
}: {
  job: Job | undefined;
  status: AgentStatus;
}) {
  const text =
    job?.error || job?.activity || (status === "running" ? "working…" : "");
  const tokens = job?.usage.totalTokens;
  if (!text && !tokens) return null;
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-[11px]",
          job?.error ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {text}
      </span>
      {tokens ? (
        <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
          {fmtTokens(tokens)} tok
        </span>
      ) : null}
    </span>
  );
}

// One agent: avatar, task, status and time on the first line, what it is doing
// on the second, so a phone reads it all without the activity being dropped
// for width.
const AgentRow = memo(function AgentRow({
  item,
  job,
  status,
  harness,
  onOpen,
}: {
  item: Item;
  job: Job | undefined;
  status: AgentStatus;
  harness: string;
  onOpen?: (jobId?: string) => void;
}) {
  const label = job ? jobLabel(job) : item.title || "agent";
  const { label: word, tone } = STATUS[status];
  // A settled job the server never stamped would otherwise tick on forever.
  const since =
    job && (!jobDone(job.status) || job.finishedAt) ? job.startedAt : undefined;
  return (
    <li data-item-id={item.id}>
      <button
        type="button"
        onClick={() => onOpen?.(job?.id)}
        aria-label={`${label}, ${word}`}
        className="hover:bg-accent/40 focus-visible:ring-ring flex min-h-11 w-full min-w-0 items-center gap-2.5 px-3 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <AgentAvatar harness={harness} status={status} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
              {label}
            </span>
            <span className={cn("shrink-0 text-[11px]", tone)}>{word}</span>
            <Elapsed
              since={since}
              finishedAt={job?.finishedAt}
              className="text-muted-foreground min-w-[4ch] shrink-0 text-right font-mono text-[11px]"
            />
          </span>
          <AgentActivity job={job} status={status} />
        </span>
        <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
      </button>
    </li>
  );
});
