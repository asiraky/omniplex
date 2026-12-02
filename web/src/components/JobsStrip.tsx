import { ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, ListIcon } from "lucide-react";
import { useMemo, useRef, type ReactNode } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { chunk } from "~/lib/chunk";
import { pref, useBoolPref } from "~/lib/devicePref";
import { cn } from "~/lib/utils";
import { liveRows, stripSegments, workSections, type LiveRow, type StripState, type WorkNode, type WorkRollup } from "~/lib/work";
import type { ThreadMeta, ThreadState } from "~/protocol";
import { childStatus, type ThreadTree } from "~/threadTree";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useIsDesktop } from "~/useMediaQuery";
import { useNow } from "~/useNow";

import { Elapsed } from "./Elapsed";
import { nodeTitle, rowLine, rowSince } from "./work/line";
import { KindIcon, RowDot } from "./work/marks";

const WORDS: Record<StripState, string> = {
  needsYou: "needs you",
  failed: "failed",
  running: "running",
  watching: "watching",
};

const DOT: Record<StripState, string> = {
  needsYou: "bg-attention",
  failed: "bg-destructive",
  running: "bg-primary",
  watching: "bg-muted-foreground/70",
};

// The open list stays out of the first load: the bar is what is on screen
// until it is tapped. It is fetched once there is work to list.
const listChunk = chunk(() => import("./work/StripList").then((m) => m.StripList));

/** Open or closed, kept on this device: how much room work may take is about
    the screen, not the thread. */
const openPref = pref("omniplex.strip-open", false);

function stripFields(s: ThreadState | null) {
  return {
    threadId: s?.threadId,
    jobs: s?.jobs,
    pending: s?.pendingPermissions,
    elicitations: s?.pendingElicitations,
  };
}

export interface JobsStripProps {
  threadId: string;
  /** Every thread, for the ones this one delegated. */
  tree: ThreadTree;
  /** The thread's rollup: `threadRollup(tree, id)`. */
  rollup: WorkRollup;
  /** Delegated threads waiting on the user: `needsYouUnder`. */
  needsYou: ThreadMeta[];
  /** Opens the Work view, at a section. */
  onOpen: (section?: StripState) => void;
  /** Opens the Work view on one job. */
  onOpenJob: (jobId: string) => void;
  /** Opens a delegated thread. */
  onOpenThread: (id: string) => void;
  /** Goes to a delegated thread that is waiting on the user. */
  onOpenWaiting: (id: string) => void;
  /** Scrolls the transcript to what started a piece of work. */
  onShowInChat: (node: WorkNode) => void;
}

/**
 * What this thread waits on, its own work and its delegated threads', always
 * in view above the composer. Nothing at all when there is nothing: its
 * counts are the thread's rollup, as the Work tab's badge is.
 */
export function JobsStrip(props: JobsStripProps) {
  if (stripSegments(props.rollup).length === 0) return null;
  return <Strip {...props} />;
}

/**
 * Closed, one line: what needs you and what failed as counts, then the one
 * most worth watching, and how many more. Open, the line is the counts alone
 * and the list lies over the transcript's tail above it, so neither opening it
 * nor a row coming or going moves anything.
 *
 * Needs you goes to what waits rather than to the list, where it would be
 * one row among however many the thread delegated: with one delegated thread
 * waiting, straight to it; with several, a list of just those, and the Work
 * view last. This thread's own requests are above the composer already, so
 * with any of those it opens the Work view's Needs you.
 */
function Strip({
  threadId,
  tree,
  rollup,
  needsYou,
  onOpen,
  onOpenJob,
  onOpenThread,
  onOpenWaiting,
  onShowInChat,
}: JobsStripProps) {
  const desktop = useIsDesktop();
  const now = useNow();
  useIdlePrefetch(listChunk);
  const [wantsOpen, setOpen] = useBoolPref(openPref);
  const state = useThread(useThreadStore(), stripFields, shallow);
  const workAckSeq = tree.byId.get(threadId)?.workAckSeq ?? 0;
  const rows = useMemo(() => {
    // For a render after a switch the store can still hold the thread left.
    const mine = state.threadId === threadId;
    const sections = workSections({
      threadId,
      tree,
      jobs: (mine && state.jobs) || [],
      pending: (mine && state.pending) || [],
      elicitations: (mine && state.elicitations) || [],
      workAckSeq,
      lastViewedSeq: 0,
      historyCount: 0,
      now,
    });
    return liveRows(sections, now);
  }, [state, threadId, tree, workAckSeq, now]);

  // A pick from the list runs once the menu has gone. Closing hands focus
  // back to the segment, which would take it straight off a card the pick
  // has just focused.
  const picked = useRef<(() => void) | null>(null);
  // A phone drops "watching" when there is anything else to say: shells
  // and monitors are never a reason to look.
  const all = stripSegments(rollup);
  const segments = desktop || all.length === 1 ? all : all.filter((s) => s.state !== "watching");
  const loud = segments.filter((s) => s.state === "needsYou" || s.state === "failed");
  const counted = segments.filter((s) => s.state === "running" || s.state === "watching");

  const open = wantsOpen && rows.length > 0;
  const { loaded: List } = useChunk(listChunk, open);
  // What the closed line names: the first that is not counted as loud already.
  // Its count is the rollup's, so the two add up to what the badge says.
  const live = counted.length > 0 ? rows.find((r) => r.state !== "waiting" && r.state !== "failed") : undefined;
  const named = live && (!live.muted || counted.some((s) => s.state === "watching")) ? live : undefined;
  const more = named ? counted.reduce((n, s) => n + s.count, 0) - 1 : 0;

  const waiting = needsYou.length;
  const own = rollup.needsYou > waiting;
  const menu = !own && waiting > 1;
  const worst = segments[0].state;

  const segment = (state: StripState, count: number) => {
    const text = (
      <>
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[state])} />
        <span className="tabular-nums">
          {count} {WORDS[state]}
        </span>
      </>
    );
    const cls = cn(
      "hit-44 relative flex shrink-0 items-center gap-[5px] rounded-full outline-none focus-visible:ring-ring focus-visible:ring-2 hover:text-foreground",
      state === "needsYou" && "text-attention-foreground font-semibold",
      state === "failed" && "text-destructive font-semibold",
    );
    if (state === "needsYou" && menu) {
      return (
        <DropdownMenuTrigger asChild>
          <button type="button" className={cls}>
            {text}
            <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
          </button>
        </DropdownMenuTrigger>
      );
    }
    const go =
      state === "needsYou" && !own && waiting === 1 ? () => onOpenWaiting(needsYou[0].id) : () => onOpen(state);
    return (
      <button type="button" onClick={go} className={cls}>
        {text}
      </button>
    );
  };

  const shownCounts = open || !named ? segments : loud;
  const parts: ReactNode[] = shownCounts.flatMap((s, i) => [
    i > 0 && <Sep key={`${s.state}·`} />,
    <span key={s.state} className="contents">
      {segment(s.state, s.count)}
    </span>,
  ]);

  const bar = (
    <div
      className={cn(
        "bg-card text-muted-foreground flex h-7 w-full min-w-0 items-center gap-[7px] rounded-full border pl-2.5 text-[12px] whitespace-nowrap",
        worst === "needsYou" && "border-attention/60",
        worst === "failed" && "border-destructive/55",
      )}
    >
      {parts}
      {rows.length > 0 && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Hide running work" : "Show running work"}
          onClick={() => setOpen(!open)}
          className="hit-44 hover:text-foreground focus-visible:ring-ring relative flex h-full min-w-0 flex-1 items-center gap-[7px] rounded-full pr-2 text-left outline-none focus-visible:ring-2"
        >
          {!open && named && (
            <>
              {loud.length > 0 && <Sep />}
              <Named row={named} now={now} brief={!desktop && loud.length > 0} />
              {more > 0 && <span className="shrink-0 tabular-nums">+{more}</span>}
            </>
          )}
          <span className="ml-auto flex shrink-0">
            {open ? <ChevronDownIcon aria-hidden className="size-3.5" /> : <ChevronUpIcon aria-hidden className="size-3.5" />}
          </span>
        </button>
      )}
      {(open || rows.length === 0) && (
        <button
          type="button"
          aria-label="All work"
          onClick={() => onOpen()}
          className="hit-44 hover:text-foreground focus-visible:ring-ring relative ml-auto flex shrink-0 items-center gap-0.5 rounded-full pr-2 outline-none focus-visible:ring-2"
        >
          {open && "All work"}
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </button>
      )}
    </div>
  );

  return (
    <div className="mx-auto max-w-3xl px-4 pb-1.5 md:px-5">
      <div className="relative">
        {open && List && (
          <List
            rows={rows}
            now={now}
            rootId={threadId}
            phone={!desktop}
            onOpenJob={onOpenJob}
            onOpenThread={onOpenThread}
            onShowInChat={onShowInChat}
          />
        )}
        {menu ? (
          <DropdownMenu modal={false}>
            {bar}
            <DropdownMenuContent
              side="top"
              align="start"
              className="w-72 max-w-[calc(100vw-1.5rem)]"
              onCloseAutoFocus={(e) => {
                const run = picked.current;
                if (!run) return;
                picked.current = null;
                e.preventDefault();
                run();
              }}
            >
              <DropdownMenuLabel className="text-muted-foreground text-[11px] font-medium">Needs you</DropdownMenuLabel>
              {needsYou.map((t) => (
                <WaitingItem
                  key={t.id}
                  thread={t}
                  onSelect={() => {
                    picked.current = () => onOpenWaiting(t.id);
                  }}
                />
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  picked.current = () => onOpen("needsYou");
                }}
                className="min-h-11 text-[13px]"
              >
                <ListIcon />
                All work
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          bar
        )}
      </div>
    </div>
  );
}

function Sep() {
  return (
    <span aria-hidden className="opacity-50">
      ·
    </span>
  );
}

/** The one thing the closed line names: "● Ticker · Reading work.go · 46s". */
function Named({ row, now, brief }: { row: LiveRow; now: number; brief: boolean }) {
  const line = rowLine(row, now);
  return (
    <>
      <RowDot row={row} />
      <KindIcon kind={row.node.kind} className="-mx-0.5" />
      {/* The name keeps its width over the activity, up to most of the line. */}
      <span className="text-foreground max-w-[45%] min-w-0 shrink truncate font-medium md:max-w-[60%]">{nodeTitle(row.node)}</span>
      {!brief && (
        <span className={cn("min-w-0 shrink-[99] truncate", line.tone === "warn" && "text-attention-foreground")}>
          {line.text}
        </span>
      )}
      <Elapsed since={rowSince(row)} className="shrink-0 font-mono text-[10.5px]" />
    </>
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
