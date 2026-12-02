import { ArrowLeftIcon, ChevronRightIcon, HistoryIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import type { WorkFocus, WorkSection } from "~/app/usePanel";
import { RetryRow } from "~/components/RetryRow";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { ChildPrompt } from "~/lib/childPrompts";
import { jobLabel } from "~/lib/jobs";
import { useThreadWork } from "~/lib/useThreadWork";
import { useWorkHistory } from "~/lib/useWorkHistory";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import {
  dismissal,
  foldDone,
  jobPath,
  jobState,
  kindCounts,
  threadRollup,
  workSections,
  type WorkNode,
  type WorkRollup,
  type WorkSections,
} from "~/lib/work";
import type {
  Item,
  Job,
  PendingElicitation,
  PendingPermission,
  ThreadMeta,
  ThreadState,
  Turn,
  WorkHistoryTurn,
} from "~/protocol";
import { busy } from "~/threadStatus";
import type { ThreadTree } from "~/threadTree";

import { AgentPane } from "./AgentPane";
import { jobCommand, jobLive, nodeActions, stopsJobs, tails, useNow, type NodeAction, type WorkActions } from "./actions";
import { TailView } from "./TailView";
import { FailedCard, NeedsYouCard, btnClass } from "./WorkCards";
import { Confirm, FoldRow, NodeRow, RowMenu, SectionHeader } from "./WorkRow";

export interface WorkSurfaceProps {
  threadId: string;
  tree: ThreadTree;
  /** lastViewedSeq as it was when the thread was opened (useLatchedViewedSeq). */
  lastViewedSeq: number;
  actions: WorkActions;
  /** A phone's sizes: 48px rows, ⋯ for everything, threads drill in. */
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

/** One step into the tree: a job, or a delegated thread's own work. */
type View =
  | { kind: "job"; threadId: string; jobId: string; job?: Job }
  | { kind: "thread"; threadId: string };

/** What a row can do: its ⋯ actions, and "drill", the row itself. */
type ActKey = NodeAction["key"] | "drill";
type Run = (node: WorkNode, key: ActKey) => void;
type Act = (owner: Owner) => Run;

function stopJob(actions: WorkActions, threadId: string, jobId: string) {
  actions.command("stop_job", { threadId, jobId }).catch((e: unknown) => {
    toast.error("Could not stop it", { description: e instanceof Error ? e.message : String(e) });
  });
}

/** What a view knows of the thread whose jobs it shows. */
interface Owner {
  id: string;
  jobs: readonly Job[];
  workAckSeq: number;
  items: Item[];
}

const NO_JOBS: Job[] = [];
const NO_ITEMS: Item[] = [];
const NO_PERMS: PendingPermission[] = [];
const NO_ELICIT: PendingElicitation[] = [];
const NO_TURNS: Turn[] = [];

function surfaceFields(state: ThreadState | null) {
  return {
    jobs: state?.jobs ?? NO_JOBS,
    items: state?.items ?? NO_ITEMS,
    pending: state?.pendingPermissions ?? NO_PERMS,
    elicitations: state?.pendingElicitations ?? NO_ELICIT,
    historyCount: state?.historyCount ?? 0,
    turns: state?.turns ?? NO_TURNS,
  };
}

/**
 * The Work view (design §2, spec §6): what waits on the user, what failed,
 * what runs (as a tree, delegated threads included), what finished since the
 * reader last looked, and the history behind a fold.
 *
 * The open thread's own work comes from its state, which the page holds and
 * keeps live; a delegated thread's from GET /work (useThreadWork), read only
 * while it is drilled into. The list rows give every count, so the summary
 * agrees with the strip and the tab badge.
 */
export function WorkSurface(props: WorkSurfaceProps) {
  const { threadId, tree, lastViewedSeq, actions, phone, focus, onFocusTaken, onClose, onFullScreen } = props;
  const state = useThread(useThreadStore(), surfaceFields, shallow);
  const now = useNow(30_000);
  const row = tree.byId.get(threadId);
  const workAckSeq = row?.workAckSeq ?? 0;

  const [stack, setStack] = useState<View[]>([]);
  const [section, setSection] = useState<{ id: WorkSection; nonce: number } | null>(null);
  // Each focus is taken once, during render, so what it asks for is on
  // screen in the same paint as the panel or sheet that shows it.
  const [taken, setTaken] = useState<number | undefined>(undefined);
  if (focus && focus.nonce !== taken) {
    setTaken(focus.nonce);
    setStack(focus.jobId ? [{ kind: "job", threadId, jobId: focus.jobId }] : []);
    setSection(focus.section ? { id: focus.section, nonce: focus.nonce } : null);
  }
  useEffect(() => {
    if (taken !== undefined) onFocusTaken?.(taken);
  }, [taken, onFocusTaken]);

  const push = (v: View) => setStack((s) => [...s, v]);
  const pop = () => setStack((s) => s.slice(0, -1));
  const top = stack.at(-1);

  // Close asks first: it ends the thread and everything under it.
  const [closing, setClosing] = useState<ThreadMeta | null>(null);

  const root: Owner = { id: threadId, jobs: state.jobs, workAckSeq, items: state.items };
  const act: Act = (owner) => (node, key) => {
    switch (key) {
      case "drill":
      case "tail":
        if (node.kind === "thread") push({ kind: "thread", threadId: node.id });
        else push({ kind: "job", threadId: owner.id, jobId: node.id, job: node.job });
        return;
      case "open":
        if (node.kind === "thread") actions.openThread(node.id);
        else push({ kind: "job", threadId: owner.id, jobId: node.id, job: node.job });
        return;
      case "stop":
        stopJob(actions, owner.id, node.id);
        return;
      case "copy":
        if (node.job) actions.copy(jobCommand(node.job), "Command");
        return;
      case "jump":
        if (node.job?.toolCallId) actions.jumpToCall(node.job.toolCallId);
        return;
      case "dismiss": {
        const ack = dismissal(owner.jobs, owner.workAckSeq, node.id);
        if (ack) actions.ackWork(owner.id, ack);
        return;
      }
      case "interrupt":
        actions.interruptChild(node.id);
        return;
      case "close":
        if (node.thread) setClosing(node.thread);
        return;
    }
  };

  let body: ReactNode;
  if (top?.kind === "job") {
    body = (
      <JobView
        key={`${top.threadId}:${top.jobId}`}
        view={top}
        root={root}
        tree={tree}
        phone={phone}
        now={now}
        actions={actions}
        act={act}
        onBack={pop}
        onClose={onClose}
        onFullScreen={onFullScreen}
      />
    );
  } else if (top?.kind === "thread") {
    body = (
      <ChildView
        key={top.threadId}
        childId={top.threadId}
        rootId={threadId}
        tree={tree}
        phone={phone}
        now={now}
        actions={actions}
        act={act}
        onBack={pop}
        onClose={onClose}
      />
    );
  } else {
    body = (
      <RootView
        threadId={threadId}
        tree={tree}
        state={state}
        workAckSeq={workAckSeq}
        lastViewedSeq={lastViewedSeq}
        phone={phone}
        now={now}
        actions={actions}
        act={act}
        owner={root}
        section={section}
        onClose={onClose}
        onOpenHistoryJob={(j) => push({ kind: "job", threadId, jobId: j.id, job: j })}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {body}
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

// ---- headers ----

/** A phone sheet's head: a grab handle, "Work", and its X. */
function SheetHead({ onClose, children }: { onClose: () => void; children?: ReactNode }) {
  return (
    <div className="shrink-0">
      <div aria-hidden className="bg-muted-foreground/50 mx-auto mt-2 mb-0.5 h-1 w-[38px] rounded-full" />
      <div className="flex items-center gap-2 py-1 pr-2 pl-3.5">
        <div className="min-w-0 flex-1 truncate text-[15px] font-[650]">{children ?? "Work"}</div>
        <button
          type="button"
          aria-label="Close work"
          onClick={onClose}
          className="text-muted-foreground hover:bg-accent flex size-10 shrink-0 items-center justify-center rounded-[10px] outline-none"
        >
          <XIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

/** "‹ Work · #442": a drill's head, back to the list. */
function DrillHead({
  title,
  onBack,
  onClose,
  menu,
  mono,
}: {
  title: string;
  onBack: () => void;
  onClose?: () => void;
  menu?: ReactNode;
  mono?: boolean;
}) {
  const crumb = (
    <span className="flex min-w-0 items-center">
      <button
        type="button"
        onClick={onBack}
        aria-label="Back to work"
        className="text-muted-foreground hover:text-foreground flex min-h-11 shrink-0 items-center gap-1 pr-1 text-[13px] font-medium outline-none"
      >
        <ArrowLeftIcon className="size-4" />
        Work
      </button>
      <span className={cn("min-w-0 truncate", mono && "font-mono text-[13px] font-medium")}>· {title}</span>
    </span>
  );
  if (onClose) {
    return (
      <SheetHead onClose={onClose}>
        <span className="flex items-center gap-1">
          <span className="min-w-0 flex-1">{crumb}</span>
          {menu}
        </span>
      </SheetHead>
    );
  }
  return (
    <div className="flex min-h-11 shrink-0 items-center gap-1 border-b pr-1.5 pl-2 text-[12.5px] font-semibold">
      <span className="min-w-0 flex-1">{crumb}</span>
      {menu}
    </div>
  );
}

// ---- summary ----

const PILL = "bg-card inline-flex items-center gap-[5px] rounded-full border px-2 py-0.5 text-[11.5px] whitespace-nowrap tabular-nums";

/** The pills at the top (design 2.1), each going to its section. */
function Summary({
  rollup,
  phone,
  onPick,
}: {
  rollup: WorkRollup;
  phone: boolean;
  onPick: (s: WorkSection) => void;
}) {
  const pills: { id: WorkSection; text: string; cls?: string }[] = [];
  if (rollup.needsYou)
    pills.push({
      id: "needsYou",
      text: `${rollup.needsYou} needs you`,
      cls: "border-attention/55 text-attention-foreground bg-attention-surface",
    });
  if (rollup.failed) pills.push({ id: "failed", text: `${rollup.failed} failed`, cls: "border-destructive/55 text-destructive" });
  if (rollup.running) pills.push({ id: "running", text: `${rollup.running} running`, cls: "text-foreground" });
  if (rollup.watching) pills.push({ id: "watching", text: `▸ ${rollup.watching} watching` });
  if (pills.length === 0)
    return <p className={cn("text-muted-foreground px-1.5 pt-1.5 pb-2", phone ? "text-[13px]" : "text-[12px]")}>Nothing running</p>;
  return (
    <div className="flex flex-wrap gap-1.5 px-1.5 pt-1.5 pb-2">
      {pills.map((p) => (
        <button key={p.id} type="button" onClick={() => onPick(p.id)} className={cn(PILL, "text-muted-foreground outline-none", p.cls)}>
          {p.text}
        </button>
      ))}
    </div>
  );
}

// ---- the sections, for the open thread and a drilled one alike ----

function useScrollTo(section: { id: WorkSection; nonce: number } | null) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!section) return;
    const id = section.id === "watching" ? "running" : section.id;
    ref.current
      ?.querySelector(`[data-work-section="${id}"]`)
      ?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, [section]);
  return ref;
}

function Sections({
  s,
  owner,
  rootId,
  tree,
  phone,
  now,
  actions,
  act,
  drilled,
}: {
  s: WorkSections;
  owner: Owner;
  rootId: string;
  tree: ThreadTree;
  phone: boolean;
  now: number;
  actions: WorkActions;
  act: Act;
  /** A drilled thread: Running carries no count. */
  drilled?: boolean;
}) {
  const run = act(owner);
  const [allSince, setAllSince] = useState(false);
  const ctx = { rootId, ownerId: owner.id, workAckSeq: owner.workAckSeq, harness: tree.byId.get(owner.id)?.harness };
  const since = allSince ? { shown: s.sinceLastLooked, more: 0 } : foldDone(s.sinceLastLooked);
  const dismissAll = () => {
    const ack = dismissal(owner.jobs, owner.workAckSeq);
    if (ack) actions.ackWork(owner.id, ack);
  };
  const childPrompt = (t: ThreadMeta): ChildPrompt | undefined =>
    actions.childPrompts.prompts.find((p) => p.child.id === t.id);
  const ownerRow = tree.byId.get(owner.id);
  const prefix = owner.id === rootId ? [] : [ownerRow?.title || "Untitled"];

  return (
    <>
      {s.needsYou.length > 0 && (
        <section>
          <SectionHeader id="needsYou">Needs you</SectionHeader>
          {s.needsYou.map((e) => (
            <NeedsYouCard
              key={e.kind === "thread" ? `t:${e.thread.id}` : `r:${e.request.requestId}`}
              entry={e}
              phone={phone}
              childPrompt={e.kind === "thread" && owner.id === rootId ? childPrompt(e.thread) : undefined}
              onResolve={(r, outcome, optionId) => actions.resolvePermission(owner.id, r.requestId, outcome, optionId)}
              onResolveChild={actions.childPrompts.resolvePermission}
              onAnswer={() => (owner.id === rootId ? actions.answerQuestion() : actions.openThread(owner.id))}
              onOpenThread={actions.openThread}
            />
          ))}
        </section>
      )}
      {s.failed.length > 0 && (
        <section>
          <SectionHeader
            id="failed"
            action={{ label: s.failed.length > 1 ? "Dismiss all" : "Dismiss", run: dismissAll }}
          >
            Failed
          </SectionHeader>
          {s.failed.map((j) => {
            const node: WorkNode = { kind: j.kind as WorkNode["kind"], id: j.id, state: "failed", job: j, children: [], moreDone: 0 };
            return (
              <FailedCard
                key={j.id}
                job={j}
                threadId={owner.id}
                command={actions.command}
                phone={phone}
                crumb={[...prefix, ...jobPath(owner.jobs, j.parentJobId).map((p) => `agent: ${jobLabel(p)}`)]}
                onDismiss={() => run(node, "dismiss")}
                onOpen={() => run(node, "open")}
                onCopy={j.kind === "shell" ? () => run(node, "copy") : undefined}
              />
            );
          })}
        </section>
      )}
      {s.running.length > 0 && (
        <section>
          <SectionHeader id="running">{drilled ? "Running" : `Running · ${s.runningCount}`}</SectionHeader>
          <RunTree nodes={s.running} tree={tree} phone={phone} now={now} ctx={ctx} act={act} owner={owner} />
        </section>
      )}
      {s.sinceLastLooked.length > 0 && (
        <section>
          <SectionHeader id="since">Since you last looked</SectionHeader>
          {since.shown.map((n) => (
            <NodeRow
              key={n.id}
              node={n}
              now={now}
              phone={phone}
              dim
              actions={nodeActions(n, ctx)}
              onAction={(k) => run(n, k)}
              onOpen={() => run(n, "drill")}
            />
          ))}
          {since.more > 0 && (
            <FoldRow phone={phone} onClick={() => setAllSince(true)}>
              +{since.more} done
            </FoldRow>
          )}
        </section>
      )}
    </>
  );
}

/**
 * The running tree. A desktop shows one level of children inline under a
 * twisty, and deeper ones behind a drill; a phone shows the top level only,
 * and every row drills in.
 *
 * A delegated thread's children inline are its own live jobs as well as the
 * threads under it. Those jobs are not in the list, so a thread starts
 * folded and reads its work (GET /work) only while unfolded.
 */
function RunTree({
  nodes,
  tree,
  phone,
  now,
  ctx,
  act,
  owner,
}: {
  nodes: WorkNode[];
  tree: ThreadTree;
  phone: boolean;
  now: number;
  ctx: { rootId: string; ownerId: string; workAckSeq: number };
  act: Act;
  owner: Owner;
}) {
  const run = act(owner);
  // The rows whose fold the user flipped: jobs start unfolded, threads folded.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setFlipped((f) => {
      const next = new Set(f);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <>
      {nodes.map((n) => {
        const thread = n.kind === "thread" && !!n.thread;
        const kids = n.children.length > 0 || n.moreDone > 0 || (thread && ownWorkLive(n.thread!));
        const open = !phone && kids && (thread ? flipped.has(n.id) : !flipped.has(n.id));
        return (
          <div key={n.id}>
            <NodeRow
              node={n}
              now={now}
              phone={phone}
              actions={nodeActions(n, ctx)}
              onAction={(k) => run(n, k)}
              onOpen={() => run(n, "drill")}
              twisty={!phone && kids ? { open, toggle: () => toggle(n.id) } : undefined}
              drill={phone && (kids || n.kind === "thread")}
            />
            {open && (
              <div className="border-border relative ml-[13px] border-l pl-2.5">
                {thread ? (
                  <ThreadKids node={n} tree={tree} phone={phone} now={now} rootId={ctx.rootId} act={act} />
                ) : (
                  <>
                    <KidRows nodes={n.children} phone={phone} now={now} ctx={ctx} run={run} />
                    {n.moreDone > 0 && (
                      <FoldRow phone={phone} onClick={() => run(n, "drill")}>
                        +{n.moreDone} done
                      </FoldRow>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** A thread's own agents, shells or monitors are going: unfolding it shows
    something even with no thread under it. */
function ownWorkLive(t: ThreadMeta): boolean {
  const w = t.work;
  return busy(t) || (w?.a ?? 0) + (w?.s ?? 0) + (w?.m ?? 0) + (w?.w ?? 0) > 0;
}

/** The second level of the tree: rows that drill, never unfold. */
function KidRows({
  nodes,
  phone,
  now,
  ctx,
  run,
}: {
  nodes: readonly WorkNode[];
  phone: boolean;
  now: number;
  ctx: { rootId: string; ownerId: string; workAckSeq: number };
  run: Run;
}) {
  return (
    <>
      {nodes.map((c) => (
        <NodeRow
          key={c.id}
          node={c}
          now={now}
          phone={phone}
          dim={c.state === "done" || c.state === "stopped" || c.state === "interrupted"}
          actions={nodeActions(c, ctx)}
          onAction={(k) => run(c, k)}
          onOpen={() => run(c, "drill")}
          drill={c.kind === "thread" || c.children.length > 0 || c.moreDone > 0}
        />
      ))}
    </>
  );
}

/**
 * An unfolded delegated thread: the top level of its running tree, read from
 * its work, with the threads under it from the list until that lands. Its
 * jobs' actions go to it, not to the thread whose panel this is.
 */
function ThreadKids({
  node,
  tree,
  phone,
  now,
  rootId,
  act,
}: {
  node: WorkNode;
  tree: ThreadTree;
  phone: boolean;
  now: number;
  rootId: string;
  act: Act;
}) {
  const { work, failed, refetch } = useThreadWork(node.id, node.thread);
  const s = useMemo(
    () =>
      work &&
      workSections({
        threadId: node.id,
        tree,
        jobs: work.jobs,
        pending: work.pending,
        workAckSeq: work.workAckSeq,
        lastViewedSeq: work.lastViewedSeq,
        historyCount: work.historyCount,
        now,
      }),
    [node.id, tree, work, now],
  );
  const owner: Owner = { id: node.id, jobs: work?.jobs ?? NO_JOBS, workAckSeq: work?.workAckSeq ?? 0, items: NO_ITEMS };
  const ctx = { rootId, ownerId: node.id, workAckSeq: owner.workAckSeq, harness: node.thread?.harness };
  const rows = s ? s.running : node.children;
  return (
    <>
      <KidRows nodes={rows} phone={phone} now={now} ctx={ctx} run={act(owner)} />
      {!work && !failed && (
        <p className="text-muted-foreground flex min-h-11 items-center gap-1.5 px-1.5 text-[12px]">
          <Spinner className="size-3" /> Loading…
        </p>
      )}
      {!work && failed && <RetryRow className="px-1.5" message="Could not load this thread's work." onRetry={refetch} />}
      {work && rows.length === 0 && <p className="text-muted-foreground px-1.5 py-2 text-[12px]">Nothing running</p>}
    </>
  );
}

// ---- the open thread ----

function RootView({
  threadId,
  tree,
  state,
  workAckSeq,
  lastViewedSeq,
  phone,
  now,
  actions,
  act,
  owner,
  section,
  onClose,
  onOpenHistoryJob,
}: {
  threadId: string;
  tree: ThreadTree;
  state: ReturnType<typeof surfaceFields>;
  workAckSeq: number;
  lastViewedSeq: number;
  phone: boolean;
  now: number;
  actions: WorkActions;
  act: Act;
  owner: Owner;
  section: { id: WorkSection; nonce: number } | null;
  onClose?: () => void;
  onOpenHistoryJob: (j: Job) => void;
}) {
  const s = useMemo(
    () =>
      workSections({
        threadId,
        tree,
        jobs: state.jobs,
        pending: state.pending,
        elicitations: state.elicitations,
        workAckSeq,
        lastViewedSeq,
        historyCount: state.historyCount,
        now,
      }),
    [threadId, tree, state.jobs, state.pending, state.elicitations, workAckSeq, lastViewedSeq, state.historyCount, now],
  );
  const rollup = useMemo(() => threadRollup(tree, threadId), [tree, threadId]);
  const [picked, setPicked] = useState<{ id: WorkSection; nonce: number } | null>(null);
  const scrollRef = useScrollTo(picked ?? section);
  const [stopping, setStopping] = useState(false);

  // Finished jobs the snapshot holds but no section shows (seen, or folded
  // under a running parent) are history too.
  const shown = useMemo(() => shownIds(s), [s]);
  const unseen = state.jobs.filter((j) => !jobLive(j) && !j.hidden && j.kind !== "inert" && !shown.has(j.id)).length;
  const historyCount = s.historyCount + unseen;

  const live = liveTotals(s.running);
  const stoppable = stopTargets(state.jobs, s.running, tree.byId.get(threadId)?.harness);
  const empty = !s.needsYou.length && !s.failed.length && !s.running.length && !s.sinceLastLooked.length;

  const stopAll = () => {
    setStopping(false);
    for (const j of stoppable.jobs) stopJob(actions, threadId, j.id);
    for (const t of stoppable.threads) actions.interruptChild(t.id);
  };

  return (
    <>
      {onClose && <SheetHead onClose={onClose} />}
      <div
        ref={scrollRef}
        className={cn(
          "scroll-thin flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain",
          phone ? "px-2.5 pb-2.5" : "px-2 pt-2 pb-2.5",
        )}
      >
        <Summary rollup={rollup} phone={phone} onPick={(id) => setPicked({ id, nonce: Date.now() })} />
        {empty && historyCount === 0 ? (
          <div className="text-muted-foreground flex flex-col items-center gap-1.5 px-6 py-10 text-center">
            <p className="text-[13px]">No work yet.</p>
            <p className="text-[12px]">Subagents, delegated threads, background shells and monitors show up here.</p>
          </div>
        ) : (
          <>
            <Sections s={s} owner={owner} rootId={threadId} tree={tree} phone={phone} now={now} actions={actions} act={act} />
            {historyCount > 0 && (
              <History
                threadId={threadId}
                count={historyCount}
                phone={phone}
                turns={state.turns}
                hide={shown}
                onOpen={onOpenHistoryJob}
              />
            )}
          </>
        )}
      </div>
      {(live.text || s.sinceLastLooked.length > 0) && (
        <div className="text-muted-foreground flex min-h-9 shrink-0 items-center gap-2 border-t px-3 py-1.5 text-[11px]">
          <span className="min-w-0 flex-1 truncate tabular-nums">{live.text || `${s.sinceLastLooked.length} new`}</span>
          {stoppable.jobs.length + stoppable.threads.length > 0 && (
            <button
              type="button"
              onClick={() => setStopping(true)}
              className="text-destructive hit-44 relative shrink-0 font-medium outline-none hover:underline"
            >
              Stop all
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

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "4 threads · 2 agents · 3 shells · 1 monitor": what is live in the tree. */
export function liveTotals(nodes: readonly WorkNode[]): { text: string } {
  const c = { thread: 0, agent: 0, shell: 0, monitor: 0 };
  const walk = (ns: readonly WorkNode[]) => {
    for (const n of ns) {
      if (n.state === "running" || n.state === "quiet" || n.state === "waiting") c[n.kind]++;
      walk(n.children);
    }
  };
  walk(nodes);
  const parts = [
    c.thread && plural(c.thread, "thread"),
    c.agent && plural(c.agent, "agent"),
    c.shell && plural(c.shell, "shell"),
    c.monitor && plural(c.monitor, "monitor"),
  ].filter(Boolean);
  return { text: parts.join(" · ") };
}

/** What "Stop all" stops: every live job of the thread, and every direct
    child thread still going (its cascade takes what is under it). No jobs
    on a harness that cannot stop one. */
export function stopTargets(jobs: readonly Job[], running: readonly WorkNode[], harness: string | undefined) {
  return {
    jobs: stopsJobs(harness) ? jobs.filter((j) => jobLive(j) && !j.hidden && j.kind !== "inert") : [],
    threads: running
      .filter((n) => n.kind === "thread" && n.thread && (busy(n.thread) || n.state === "running" || n.state === "waiting"))
      .map((n) => n.thread!),
  };
}

// ---- history ----

/** Every job id the sections show, at any depth: a history page lists every
    finished job, and one already on screen above is not history. */
function shownIds(s: { running: readonly WorkNode[]; sinceLastLooked: readonly WorkNode[]; failed: readonly Job[] }): Set<string> {
  const ids = new Set<string>();
  const mark = (ns: readonly WorkNode[]) => ns.forEach((n) => (ids.add(n.id), mark(n.children)));
  mark(s.running);
  mark(s.sinceLastLooked);
  s.failed.forEach((j) => ids.add(j.id));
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
    <section data-work-section="history" className="pt-2">
      <FoldRow phone={phone} onClick={toggle} expanded={open}>
        <HistoryIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate tabular-nums">
          History · {count}
          {!phone && " · grouped by turn"}
        </span>
        <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
      </FoldRow>
      {open && (
        <div className="space-y-1 pt-1">
          {pages.map((t) => (
            <div key={t.turnId || "none"}>
              <p className="text-muted-foreground px-1.5 pt-1.5 pb-0.5 text-[10.5px] font-medium">{turnLabel(t, turns)}</p>
              {t.jobs.map((j) => {
                const n: WorkNode = {
                  kind: (j.kind === "inert" ? "agent" : j.kind) as WorkNode["kind"],
                  id: j.id,
                  state: jobState(j, Date.now(), new Set()),
                  job: j,
                  children: [],
                  moreDone: 0,
                };
                return (
                  <NodeRow key={j.id} node={n} now={0} phone={phone} dim actions={[]} onAction={() => {}} onOpen={() => onOpen(j)} />
                );
              })}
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

// ---- a delegated thread, drilled into ----

function ChildView({
  childId,
  rootId,
  tree,
  phone,
  now,
  actions,
  act,
  onBack,
  onClose,
}: {
  childId: string;
  rootId: string;
  tree: ThreadTree;
  phone: boolean;
  now: number;
  actions: WorkActions;
  act: Act;
  onBack: () => void;
  onClose?: () => void;
}) {
  const row = tree.byId.get(childId);
  const { work, failed, refetch } = useThreadWork(childId, row);
  const owner: Owner = { id: childId, jobs: work?.jobs ?? NO_JOBS, workAckSeq: work?.workAckSeq ?? 0, items: NO_ITEMS };
  const s = useMemo(
    () =>
      workSections({
        threadId: childId,
        tree,
        jobs: work?.jobs ?? NO_JOBS,
        pending: work?.pending ?? NO_PERMS,
        workAckSeq: work?.workAckSeq ?? 0,
        lastViewedSeq: work?.lastViewedSeq ?? 0,
        historyCount: work?.historyCount ?? 0,
        now,
      }),
    [childId, tree, work, now],
  );
  const rollup = useMemo(() => threadRollup(tree, childId), [tree, childId]);
  const [picked, setPicked] = useState<{ id: WorkSection; nonce: number } | null>(null);
  const scrollRef = useScrollTo(picked);
  const title = row?.title || "Untitled";
  const node: WorkNode | undefined = row && { kind: "thread", id: childId, state: "running", thread: row, children: [], moreDone: 0 };
  const menuActions = node ? nodeActions(node, { rootId, ownerId: rootId, workAckSeq: 0 }) : [];
  const interruptible = menuActions.some((a) => a.key === "interrupt");
  const b = btnClass(phone);

  return (
    <>
      <DrillHead
        title={title}
        onBack={onBack}
        onClose={onClose}
        menu={
          node && (
            <RowMenu
              title={title}
              actions={menuActions.filter((a) => a.key !== "open")}
              onAction={(k) => act({ id: rootId, jobs: NO_JOBS, workAckSeq: 0, items: NO_ITEMS })(node, k)}
              phone={phone}
            />
          )
        }
      />
      <div
        ref={scrollRef}
        className={cn(
          "scroll-thin flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain",
          phone ? "px-2.5 pb-2.5" : "px-2 pt-1 pb-2.5",
        )}
      >
        <Summary rollup={rollup} phone={phone} onPick={(id) => setPicked({ id, nonce: Date.now() })} />
        {!work && !failed && (
          <p className="text-muted-foreground flex items-center gap-1.5 px-1.5 py-2 text-[12px]">
            <Spinner className="size-3" /> Loading…
          </p>
        )}
        {!work && failed && <RetryRow className="px-1.5" message="Could not load this thread's work." onRetry={refetch} />}
        {work && (
          <Sections s={s} owner={owner} rootId={rootId} tree={tree} phone={phone} now={now} actions={actions} act={act} drilled />
        )}
        {work && work.historyCount > 0 && (
          <History
            threadId={childId}
            count={work.historyCount}
            phone={phone}
            turns={NO_TURNS}
            hide={shownIds(s)}
            onOpen={(j) =>
              act(owner)({ kind: j.kind as WorkNode["kind"], id: j.id, state: "done", job: j, children: [], moreDone: 0 }, "drill")
            }
          />
        )}
        <div className="flex gap-1.5 px-1 py-3">
          <Button className={cn(b, !phone && "flex-1")} onClick={() => actions.openThread(childId)}>
            Open {title}
          </Button>
          {interruptible && (
            <Button variant="outline" className={cn(b, !phone && "flex-1")} onClick={() => actions.interruptChild(childId)}>
              Interrupt
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

// ---- one job, drilled into ----

function JobView({
  view,
  root,
  tree,
  phone,
  now,
  actions,
  act,
  onBack,
  onClose,
  onFullScreen,
}: {
  view: Extract<View, { kind: "job" }>;
  root: Owner;
  tree: ThreadTree;
  phone: boolean;
  now: number;
  actions: WorkActions;
  act: Act;
  onBack: () => void;
  onClose?: () => void;
  onFullScreen?: (full: boolean) => void;
}) {
  const mine = view.threadId === root.id;
  const remote = useThreadWork(mine ? null : view.threadId, tree.byId.get(view.threadId));
  const owner: Owner = mine
    ? root
    : { id: view.threadId, jobs: remote.work?.jobs ?? NO_JOBS, workAckSeq: remote.work?.workAckSeq ?? 0, items: NO_ITEMS };
  const job = owner.jobs.find((j) => j.id === view.jobId) ?? view.job;
  const ctx = {
    rootId: root.id,
    ownerId: owner.id,
    workAckSeq: owner.workAckSeq,
    harness: tree.byId.get(owner.id)?.harness,
  };
  const run = act(owner);
  const kids = useMemo(
    () =>
      owner.jobs
        .filter((j) => j.parentJobId === view.jobId && j.id !== view.jobId && !j.hidden && j.kind !== "inert")
        .map<WorkNode>((j) => ({
          kind: j.kind as WorkNode["kind"],
          id: j.id,
          state: jobState(j, now, new Set()),
          job: j,
          children: [],
          moreDone: 0,
        })),
    [owner.jobs, view.jobId, now],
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
        <DrillHead title="…" onBack={onBack} onClose={onClose} />
        <p className="text-muted-foreground px-4 py-6 text-center text-[12px]">Waiting for this job…</p>
      </>
    );
  }
  const node: WorkNode = { kind: job.kind as WorkNode["kind"], id: job.id, state: jobState(job, now, new Set()), job, children: [], moreDone: 0 };
  const menu = nodeActions(node, ctx).filter((a) => a.key !== "open" && a.key !== "tail");

  if (tails(job)) {
    return (
      <TailView
        threadId={owner.id}
        job={job}
        command={actions.command}
        workAckSeq={owner.workAckSeq}
        phone={phone}
        actions={menu}
        onAction={(k) => run(node, k)}
        onBack={onBack}
        onCopy={(text) => actions.copy(text, "Output")}
        canJump={mine && !!job.toolCallId}
      />
    );
  }
  return (
    <>
      <DrillHead
        title={jobLabel(job)}
        onBack={onBack}
        onClose={onClose}
        mono={job.kind !== "agent"}
        menu={menu.length > 0 && <RowMenu title={jobLabel(job)} actions={menu} onAction={(k) => run(node, k)} phone={phone} />}
      />
      <div className={cn("scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain", phone ? "px-2.5 pb-2.5" : "p-2")}>
        {kids.length > 0 && (
          <section>
            <SectionHeader>Subagents and shells</SectionHeader>
            {kids.map((k) => (
              <NodeRow
                key={k.id}
                node={k}
                now={now}
                phone={phone}
                dim={k.state === "done" || k.state === "stopped" || k.state === "interrupted"}
                actions={nodeActions(k, ctx)}
                onAction={(a) => run(k, a)}
                onOpen={() => run(k, "drill")}
              />
            ))}
          </section>
        )}
        {job.kind === "agent" && <AgentPane threadId={owner.id} job={job} items={owner.items} hasKids={kids.length > 0} />}
      </div>
    </>
  );
}
