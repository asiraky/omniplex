import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import type { WorkFocus } from "~/app/usePanel";
import { RetryRow } from "~/components/RetryRow";
import { Spinner } from "~/components/ui/spinner";
import { jobLabel } from "~/lib/jobs";
import { visibleSchedules } from "~/lib/statusBar";
import { useWorkHistory } from "~/lib/useWorkHistory";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { foldDone, kindCounts, listed, nodeState, workSections, type WorkNode, type WorkSections } from "~/lib/work";
import type {
  Item,
  Job,
  PendingElicitation,
  PendingPermission,
  ScheduledPrompt,
  ThreadMeta,
  ThreadState,
  Turn,
  WorkHistoryTurn,
} from "~/protocol";
import type { ThreadTree } from "~/threadTree";

import { AgentPane } from "./AgentPane";
import { jobLive, nodeActions, shownInChat, stopTargets, tails, useNow, type NodeAction, type WorkActions } from "./actions";
import { TailView } from "./TailView";
import { liveCount, spentText } from "./format";
import { plural } from "./line";
import { Schedules } from "./Schedules";
import { SheetHead } from "./SheetHead";
import { NeedsYouCard } from "./WorkCards";
import { Confirm, FoldRow, NodeRow, RowMenu, SectionHeader } from "./WorkRow";

export interface WorkSurfaceProps {
  threadId: string;
  tree: ThreadTree;
  /** lastViewedSeq as it was when the thread was opened (useLatchedViewedSeq). */
  lastViewedSeq: number;
  actions: WorkActions;
  /** Schedules cannot be acted on: the thread is closed or its workspace busy. */
  schedulesDisabled?: boolean;
  /** A phone's sizes, and ⋯ for everything. */
  phone: boolean;
  /** What to show, asked for from outside; each new nonce applies again. */
  focus?: WorkFocus | null;
  /** The focus with this nonce is on screen. */
  onFocusTaken?: (nonce: number) => void;
  /** In the phone sheet: its close. */
  onClose?: () => void;
  /** A phone's tail takes the whole screen; the sheet hears so. */
  onFullScreen?: (full: boolean) => void;
}

/** A job on screen on its own, as last seen by whoever opened it: one out of
    the history is not among the thread's. */
interface JobRef {
  jobId: string;
  job?: Job;
}

/** What a row can do: its ⋯ actions, and "show", the row itself. */
type Run = (node: WorkNode, key: NodeAction["key"] | "show") => void;

function stopJob(actions: WorkActions, threadId: string, jobId: string) {
  actions.command("stop_job", { threadId, jobId }).catch((e: unknown) => {
    toast.error("Could not stop it", { description: e instanceof Error ? e.message : String(e) });
  });
}

/** A job as a row of its own, whatever ran under it left out. */
function leaf(j: Job, now: number): WorkNode {
  return {
    kind: (j.kind === "inert" ? "agent" : j.kind) as WorkNode["kind"],
    id: j.id,
    state: nodeState(j, now, new Set()),
    job: j,
    children: [],
    moreDone: 0,
  };
}

const over = (n: WorkNode) => n.state === "done" || n.state === "stopped" || n.state === "interrupted";

const NO_JOBS: Job[] = [];
const NO_ITEMS: Item[] = [];
const NO_PERMS: PendingPermission[] = [];
const NO_ELICIT: PendingElicitation[] = [];
const NO_TURNS: Turn[] = [];
const NO_SCHEDULES: ScheduledPrompt[] = [];

function surfaceFields(state: ThreadState | null) {
  return {
    jobs: state?.jobs ?? NO_JOBS,
    items: state?.items ?? NO_ITEMS,
    pending: state?.pendingPermissions ?? NO_PERMS,
    elicitations: state?.pendingElicitations ?? NO_ELICIT,
    schedules: state?.scheduledPrompts ?? NO_SCHEDULES,
    historyCount: state?.historyCount ?? 0,
    turns: state?.turns ?? NO_TURNS,
  };
}

/**
 * The Work view: everything that goes on beside this thread's conversation.
 * What needs the user comes first, then what runs, by kind, then what is
 * scheduled, what finished, and the rest behind a fold.
 *
 * There are two places a row can lead. A thread is a conversation, so its row
 * goes to it. An agent or a command is part of this one, so its row shows its
 * detail here, with one way back.
 *
 * The thread's own work comes from its state, which the page holds and keeps
 * live; the threads under it from the list. What one of those runs for itself
 * is on its own page.
 */
export function WorkSurface(props: WorkSurfaceProps) {
  const { threadId, tree, lastViewedSeq, actions, schedulesDisabled, phone, focus, onFocusTaken, onClose, onFullScreen } = props;
  const state = useThread(useThreadStore(), surfaceFields, shallow);
  const now = useNow(30_000);
  const harness = tree.byId.get(threadId)?.harness;

  const [stack, setStack] = useState<JobRef[]>([]);
  // Each focus is taken once, during render, so what it asks for is on
  // screen in the same paint as the panel or sheet that shows it.
  const [taken, setTaken] = useState<number | undefined>(undefined);
  if (focus && focus.nonce !== taken) {
    setTaken(focus.nonce);
    setStack(focus.jobId ? [{ jobId: focus.jobId }] : []);
  }
  useEffect(() => {
    if (taken !== undefined) onFocusTaken?.(taken);
  }, [taken, onFocusTaken]);

  const show = (job: Job) => setStack((s) => [...s, { jobId: job.id, job }]);
  const pop = () => setStack((s) => s.slice(0, -1));
  const top = stack.at(-1);

  // Close asks first: it ends the thread and everything under it.
  const [closing, setClosing] = useState<ThreadMeta | null>(null);

  const run: Run = (node, key) => {
    switch (key) {
      case "show":
      case "tail":
      case "open":
        if (node.kind === "thread") actions.openThread(node.id);
        else if (node.job) show(node.job);
        return;
      case "stop":
        stopJob(actions, threadId, node.id);
        return;
      case "copy":
        if (node.job) actions.copy(jobLabel(node.job), "Command");
        return;
      case "jump":
        actions.showInChat(node);
        return;
      case "interrupt":
        actions.interruptChild(node.id);
        return;
      case "close":
        if (node.thread) setClosing(node.thread);
        return;
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {top ? (
        <JobView
          key={top.jobId}
          view={top}
          threadId={threadId}
          harness={harness}
          jobs={state.jobs}
          items={state.items}
          phone={phone}
          now={now}
          actions={actions}
          run={run}
          back={stack.length > 1 ? "Back" : "All work"}
          onBack={pop}
          onClose={onClose}
          onFullScreen={onFullScreen}
        />
      ) : (
        <List
          threadId={threadId}
          tree={tree}
          harness={harness}
          state={state}
          lastViewedSeq={lastViewedSeq}
          schedulesDisabled={schedulesDisabled}
          phone={phone}
          now={now}
          actions={actions}
          run={run}
          onClose={onClose}
          onShow={show}
        />
      )}
      <Confirm
        open={!!closing}
        title={`Close ${closing?.title || "this thread"}?`}
        description="This stops it and every thread under it, and closes them. Their transcripts stay."
        confirm="Close"
        onCancel={() => setClosing(null)}
        onConfirm={() => {
          if (closing) actions.closeChild(closing.id);
          setClosing(null);
        }}
      />
    </div>
  );
}

// ---- the list ----

function List({
  threadId,
  tree,
  harness,
  state,
  lastViewedSeq,
  schedulesDisabled,
  phone,
  now,
  actions,
  run,
  onClose,
  onShow,
}: {
  threadId: string;
  tree: ThreadTree;
  harness: string | undefined;
  state: ReturnType<typeof surfaceFields>;
  lastViewedSeq: number;
  schedulesDisabled?: boolean;
  phone: boolean;
  now: number;
  actions: WorkActions;
  run: Run;
  onClose?: () => void;
  onShow: (j: Job) => void;
}) {
  const s = useMemo(
    () =>
      workSections({
        threadId,
        tree,
        jobs: state.jobs,
        pending: state.pending,
        elicitations: state.elicitations,
        lastViewedSeq,
        historyCount: state.historyCount,
        now,
      }),
    [threadId, tree, state.jobs, state.pending, state.elicitations, lastViewedSeq, state.historyCount, now],
  );
  const schedules = useMemo(() => visibleSchedules(state.schedules), [state.schedules]);
  const [stopping, setStopping] = useState(false);

  // Finished jobs the snapshot holds but no section shows (seen, or folded
  // under a running parent) are history too.
  const shown = useMemo(() => shownIds(s), [s]);
  const historyCount = s.historyCount + state.jobs.filter((j) => !jobLive(j) && listed(j) && !shown.has(j.id)).length;

  const threads = s.threads.length + s.finishedThreads.news.length + s.finishedThreads.rest.length;
  const spent = spentText(state.jobs, s.historyCount > 0);
  const stoppable = stopTargets(state.jobs, s.threads, harness);
  const nothing =
    !s.needsYou.length && !threads && !s.agents.length && !s.commands.length && !s.recent.length && !schedules.length;

  const stopAll = () => {
    setStopping(false);
    for (const j of stoppable.jobs) stopJob(actions, threadId, j.id);
    for (const t of stoppable.threads) actions.interruptChild(t.id);
  };
  const rows = { threadId, harness, phone, now, run };
  const going = (n: number) => (n ? `${n} running` : undefined);

  return (
    <>
      {onClose && <SheetHead onClose={onClose} />}
      <div
        className={cn(
          "scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
          phone ? "px-2.5 pb-4" : "px-2 pb-3",
        )}
      >
        {nothing && (
          <div className="text-muted-foreground flex flex-col items-center gap-1.5 px-6 py-10 text-center">
            <p className="text-foreground text-[13px] font-medium">Nothing running</p>
            <p className="max-w-[34ch] text-[12.5px]">
              Agents, delegated threads, background commands and schedules show up here.
            </p>
          </div>
        )}
        {s.needsYou.length > 0 && (
          <section className="space-y-1.5">
            <SectionHeader phone={phone}>Needs you</SectionHeader>
            {s.needsYou.map((e) => (
              <NeedsYouCard
                key={e.kind === "thread" ? `t:${e.thread.id}` : `r:${e.request.requestId}`}
                entry={e}
                phone={phone}
                childPrompt={
                  e.kind === "thread" ? actions.childPrompts.prompts.find((p) => p.child.id === e.thread.id) : undefined
                }
                onResolve={(r, outcome, optionId) => actions.resolvePermission(threadId, r.requestId, outcome, optionId)}
                onResolveChild={actions.childPrompts.resolvePermission}
                onAnswer={actions.answerQuestion}
                onOpenThread={actions.openThread}
              />
            ))}
          </section>
        )}
        {threads > 0 && (
          <section>
            <SectionHeader phone={phone} note={going(liveCount(s.threads, "thread"))}>
              Threads
            </SectionHeader>
            <Rows {...rows} nodes={s.threads} />
            <Rows {...rows} nodes={s.finishedThreads.news} />
            <Finished {...rows} nodes={s.finishedThreads.rest} more={s.finishedThreads.news.length > 0} />
          </section>
        )}
        {s.agents.length > 0 && (
          <section>
            <SectionHeader phone={phone} note={going(liveCount(s.agents, "agent"))}>
              Agents
            </SectionHeader>
            <Rows {...rows} nodes={s.agents} />
          </section>
        )}
        {s.commands.length > 0 && (
          <section>
            <SectionHeader phone={phone} note={going(liveCount(s.commands, "shell", "monitor"))}>
              Commands
            </SectionHeader>
            <Rows {...rows} nodes={s.commands} />
          </section>
        )}
        {schedules.length > 0 && (
          <section>
            <SectionHeader phone={phone}>Scheduled</SectionHeader>
            <Schedules
              schedules={schedules}
              disabled={schedulesDisabled}
              phone={phone}
              onEdit={actions.editSchedule}
              onRun={actions.runSchedule}
              onOpenThread={actions.openThread}
            />
          </section>
        )}
        {s.recent.length > 0 && (
          <section>
            <SectionHeader phone={phone}>Finished since you last looked</SectionHeader>
            <Recent {...rows} nodes={s.recent} />
          </section>
        )}
        {historyCount > 0 && (
          <History threadId={threadId} count={historyCount} phone={phone} turns={state.turns} hide={shown} onOpen={onShow} />
        )}
      </div>
      {(spent || stoppable.jobs.length + stoppable.threads.length > 0) && (
        <div className="text-muted-foreground flex min-h-10 shrink-0 items-center gap-2 border-t px-3.5 py-1.5 text-[12px]">
          <span className="min-w-0 flex-1 truncate tabular-nums">{spent}</span>
          {stoppable.jobs.length + stoppable.threads.length > 0 && (
            <button
              type="button"
              onClick={() => setStopping(true)}
              className="text-destructive focus-visible:ring-ring hit-44 relative shrink-0 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2"
            >
              Stop all…
            </button>
          )}
        </div>
      )}
      <Confirm
        open={stopping}
        title="Stop all work?"
        description="This stops every running job here and interrupts every delegated thread still going."
        confirm="Stop all"
        onCancel={() => setStopping(false)}
        onConfirm={stopAll}
      >
        <ul className="scroll-thin max-h-48 space-y-1 overflow-y-auto text-[12.5px]">
          {stoppable.threads.map((t) => (
            <li key={t.id} className="truncate">
              Interrupt {t.title || "Untitled"}
            </li>
          ))}
          {stoppable.jobs.map((j) => (
            <li key={j.id} className={cn("truncate", j.kind !== "agent" && "font-mono text-[12px]")}>
              Stop {jobLabel(j)}
            </li>
          ))}
        </ul>
      </Confirm>
    </>
  );
}

interface RowsProps {
  nodes: readonly WorkNode[];
  threadId: string;
  harness: string | undefined;
  phone: boolean;
  now: number;
  run: Run;
}

/** Rows, each with what it started under it, indented. */
function Rows({ nodes, depth = 0, ...rest }: RowsProps & { depth?: number }) {
  const { threadId, harness, phone, now, run } = rest;
  return (
    <>
      {nodes.map((n) => (
        <div key={n.id}>
          <NodeRow
            node={n}
            now={now}
            phone={phone}
            depth={depth}
            dim={over(n) && n.children.length === 0}
            actions={nodeActions(n, threadId, harness)}
            onAction={(k) => run(n, k)}
            onOpen={() => run(n, "show")}
          />
          {n.children.length > 0 && <Rows {...rest} nodes={n.children} depth={depth + 1} />}
          {n.moreDone > 0 && (
            <div className={phone ? "pl-3.5" : "pl-[18px]"}>
              <FoldRow phone={phone} onClick={() => run(n, "show")}>
                {n.moreDone} more finished
              </FoldRow>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/** How many finished threads one press adds: a backlog thread has hundreds. */
const FINISHED_STEP = 20;

/** The other finished threads, behind a fold. `more`: some are above it. */
function Finished({ nodes, more: above, ...rest }: RowsProps & { more: boolean }) {
  const [showing, setShowing] = useState(0);
  if (nodes.length === 0) return null;
  const { shown, more } = foldDone(nodes, showing);
  return (
    <>
      <FoldRow phone={rest.phone} expanded={showing > 0} onClick={() => setShowing(showing ? 0 : FINISHED_STEP)}>
        {nodes.length} {above ? "more finished" : "finished"}
      </FoldRow>
      <Rows {...rest} nodes={shown} />
      {showing > 0 && more > 0 && (
        <FoldRow phone={rest.phone} onClick={() => setShowing(showing + FINISHED_STEP)}>
          {more} more
        </FoldRow>
      )}
    </>
  );
}

/** What finished and nobody has read yet: the newest few, then all. */
function Recent({ nodes, ...rest }: RowsProps) {
  const [all, setAll] = useState(false);
  const { shown, more } = all ? { shown: nodes, more: 0 } : foldDone(nodes);
  return (
    <>
      <Rows {...rest} nodes={shown} />
      {more > 0 && (
        <FoldRow phone={rest.phone} onClick={() => setAll(true)}>
          {more} more
        </FoldRow>
      )}
    </>
  );
}

// ---- history ----

/** Every job id the sections show, at any depth: a history page lists every
    finished job, and one already on screen above is not history. */
function shownIds(s: WorkSections): Set<string> {
  const ids = new Set<string>();
  const mark = (ns: readonly WorkNode[]) => ns.forEach((n) => (ids.add(n.id), mark(n.children)));
  for (const ns of [s.agents, s.commands, s.recent]) mark(ns);
  return ids;
}

/** "Turn 14 · 3 agents · 2 shells". */
function turnLabel(t: WorkHistoryTurn, turns: readonly Turn[]): string {
  const i = t.turnId ? turns.findIndex((x) => x.id === t.turnId) : -1;
  const c = kindCounts(t.jobs);
  const head = !t.turnId ? "Outside a turn" : i >= 0 ? `Turn ${i + 1}` : "Earlier turn";
  return [head, c.agent && plural(c.agent, "agent"), c.shell && plural(c.shell, "shell"), c.monitor && plural(c.monitor, "monitor")]
    .filter(Boolean)
    .join(" · ");
}

function History({
  threadId,
  count,
  phone,
  turns,
  hide,
  onOpen,
}: {
  threadId: string;
  count: number;
  phone: boolean;
  turns: readonly Turn[];
  /** Jobs a section above already shows. */
  hide: ReadonlySet<string>;
  onOpen: (j: Job) => void;
}) {
  const history = useWorkHistory(threadId);
  const pages = history.turns
    .map((t) => ({ ...t, jobs: t.jobs.filter((j) => !hide.has(j.id)) }))
    .filter((t) => t.jobs.length > 0);
  const [open, setOpen] = useState(false);
  const toggle = () => {
    if (!open && history.turns.length === 0) history.more();
    setOpen((o) => !o);
  };
  return (
    <section className="pt-3">
      <FoldRow phone={phone} onClick={toggle} expanded={open}>
        Earlier work · {count}
      </FoldRow>
      {open && (
        <div className="space-y-1 pt-1">
          {pages.map((t) => (
            <div key={t.turnId || "none"}>
              <p className="text-muted-foreground px-1.5 pt-1.5 pb-0.5 text-[11.5px] font-medium">{turnLabel(t, turns)}</p>
              {t.jobs.map((j) => (
                <NodeRow key={j.id} node={leaf(j, 0)} now={0} phone={phone} dim actions={[]} onAction={() => {}} onOpen={() => onOpen(j)} />
              ))}
            </div>
          ))}
          {history.loading && (
            <p className="text-muted-foreground flex items-center gap-1.5 px-1.5 py-1 text-[12px]">
              <Spinner className="size-3" /> Loading history…
            </p>
          )}
          {history.failed && <RetryRow className="px-1.5" message="Could not load the history." onRetry={history.more} />}
          {!history.loading && !history.failed && !history.done && history.turns.length > 0 && (
            <FoldRow phone={phone} onClick={history.more}>
              Load older
            </FoldRow>
          )}
        </div>
      )}
    </section>
  );
}

// ---- one job ----

/** "‹ All work   fix the flaky test": the head over one job, with the way back. */
function DrillHead({
  title,
  back,
  onBack,
  onClose,
  menu,
  mono,
}: {
  title: string;
  back: string;
  onBack: () => void;
  onClose?: () => void;
  menu?: ReactNode;
  mono?: boolean;
}) {
  const row = (
    <span className="flex min-w-0 items-center gap-1">
      <button
        type="button"
        onClick={onBack}
        className="text-primary focus-visible:ring-ring flex min-h-11 shrink-0 items-center gap-1 rounded-md pr-2 text-[13px] font-medium outline-none hover:underline focus-visible:ring-2"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        {back}
      </button>
      <span className={cn("min-w-0 flex-1 truncate text-[13px] font-semibold", mono && "font-mono font-medium")}>{title}</span>
      {menu}
    </span>
  );
  if (onClose) return <SheetHead onClose={onClose}>{row}</SheetHead>;
  return <div className="min-h-11 shrink-0 border-b pr-1.5 pl-2">{row}</div>;
}

function JobView({
  view,
  threadId,
  harness,
  jobs,
  items,
  phone,
  now,
  actions,
  run,
  back,
  onBack,
  onClose,
  onFullScreen,
}: {
  view: JobRef;
  threadId: string;
  harness: string | undefined;
  jobs: readonly Job[];
  items: Item[];
  phone: boolean;
  now: number;
  actions: WorkActions;
  run: Run;
  /** Where the way back goes. */
  back: string;
  onBack: () => void;
  onClose?: () => void;
  onFullScreen?: (full: boolean) => void;
}) {
  const job = jobs.find((j) => j.id === view.jobId) ?? view.job;
  const kids = useMemo(
    () => jobs.filter((j) => j.parentJobId === view.jobId && j.id !== view.jobId && listed(j)).map((j) => leaf(j, now)),
    [jobs, view.jobId, now],
  );
  // A tail takes a phone's whole screen; the sheet goes back on leaving.
  const tailing = phone && !!job && tails(job);
  useEffect(() => {
    onFullScreen?.(tailing);
    return () => onFullScreen?.(false);
  }, [tailing, onFullScreen]);

  if (!job) {
    // Asked for before the snapshot holds it: the list until it arrives.
    return (
      <>
        <DrillHead title="" back={back} onBack={onBack} onClose={onClose} />
        <p className="text-muted-foreground flex items-center justify-center gap-1.5 px-4 py-6 text-[12.5px]">
          <Spinner className="size-3" /> Loading…
        </p>
      </>
    );
  }
  const node = leaf(job, now);
  const menu = nodeActions(node, threadId, harness).filter((a) => a.key !== "open" && a.key !== "tail");

  if (tails(job)) {
    return (
      <TailView
        threadId={threadId}
        job={job}
        command={actions.command}
        phone={phone}
        actions={menu}
        onAction={(k) => run(node, k)}
        back={back}
        onBack={onBack}
        onCopy={(text) => actions.copy(text, "Output")}
        canJump={shownInChat(node, threadId)}
      />
    );
  }
  return (
    <>
      <DrillHead
        title={jobLabel(job)}
        back={back}
        onBack={onBack}
        onClose={onClose}
        mono={job.kind !== "agent"}
        menu={menu.length > 0 && <RowMenu title={jobLabel(job)} actions={menu} onAction={(k) => run(node, k)} phone={phone} />}
      />
      <div className={cn("scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain", phone ? "px-2.5 pb-4" : "px-2 pb-3")}>
        {kids.length > 0 && (
          <section>
            <SectionHeader phone={phone}>Started by this agent</SectionHeader>
            <Rows nodes={kids} threadId={threadId} harness={harness} phone={phone} now={now} run={run} />
          </section>
        )}
        {job.kind === "agent" && <AgentPane threadId={threadId} job={job} items={items} hasKids={kids.length > 0} />}
      </div>
    </>
  );
}
