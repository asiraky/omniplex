import { ChevronDownIcon, XIcon } from "lucide-react";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
} from "react";

import { createOutbox, useSends, type Outbox } from "~/app/outbox";
import { shallow, useThread, useThreadStore, type ThreadStore } from "~/app/threadStore";
import { IconButton } from "~/components/IconButton";
import { Spinner } from "~/components/ui/spinner";
import type { Artefact } from "~/lib/artefacts";
import type { CardSignIn } from "~/lib/cards";
import { chunk } from "~/lib/chunk";
import type { ThreadFindControls, ThreadMatch } from "~/lib/threadFind";
import { cn } from "~/lib/utils";
import type {
  ComposerItem,
  DiffTurn,
  PullRequest,
  QueuedPrompt,
  ScheduledPrompt,
  Turn,
  TurnStatus,
} from "~/protocol";
import { rowKey, rowTurnID } from "~/rows";
import { useAutoScroll } from "~/useAutoScroll";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useLatest } from "~/useLatest";

import type { OpenArtefact } from "./transcript/Attachments";
import { offerChatJump } from "./transcript/chatJump";
import { EmptyTranscript } from "./transcript/EmptyTranscript";
import { FindRevealProvider, type Reveal } from "./transcript/findReveal";
import { MergedCard } from "./transcript/MergedCard";
import { QueuedPrompts } from "./transcript/QueuedPrompts";
import { RestartStatus } from "./transcript/RestartStatus";
import type { ScrollPosition } from "./transcript/scrollAnchor";
import { seqTarget, settleSeqJump, useSeqJump } from "./transcript/seqJump";
import { transcriptState, type TranscriptState } from "./transcript/transcriptState";
import { TranscriptRow } from "./transcript/TranscriptRow";
import { TurnStatusLine } from "./transcript/TurnStatusLine";
import { useOlderPages } from "./transcript/useOlderPages";
import { usePromptAnchor } from "./transcript/usePromptAnchor";
import { useScrollMemory } from "./transcript/useScrollMemory";
import { useTranscriptModel } from "./transcript/useTranscriptModel";
import { WorkingLine } from "./transcript/WorkingLine";
import { WorkspaceCard } from "./transcript/WorkspaceCard";

// Only a turn that died shows it, which most loads of a thread never see, so
// it loads on first use and stays out of the initial bundle. It is often
// fetched just after a reconnect; with no error boundary above it, a fetch
// that fails on a bad link would take the app down, so it says to reload.
type Card = ComponentType<
  ComponentProps<typeof import("./transcript/InterruptedCard").InterruptedCard>
>;
const CardUnavailable: Card = () => (
  <p className="text-muted-foreground text-[13px]">This turn stopped. Reload to see why.</p>
);
const InterruptedCard = lazy(() =>
  import("./transcript/InterruptedCard").then(
    (m): { default: Card } => ({ default: m.InterruptedCard }),
    () => ({ default: CardUnavailable }),
  ),
);

// The find bar opens on demand, so its code stays out of the initial bundle.
// It is fetched once the page settles, so opening it mounts the field at once
// (the phone keyboard only comes up for a field focused straight away).
const findBar = chunk(() => import("./transcript/FindBar").then((m) => m.ThreadFindBar));
// What paints a jump's match; every jump waits for it, as it does a page.
const findPaint = chunk(() => import("./transcript/findPaint"));

function FindBarSlot(props: ComponentProps<typeof import("./transcript/FindBar").ThreadFindBar>) {
  useIdlePrefetch(findBar, findPaint);
  const { loaded: Bar, failed } = useChunk(findBar, props.controls.open);
  if (!props.controls.open) return null;
  if (Bar) return <Bar {...props} />;
  if (!failed) return null;
  return (
    <div className="bg-background flex shrink-0 items-center gap-1 border-b px-2 py-1 md:px-3">
      <p className="text-destructive flex-1 text-[13px]">Find didn't load. Reload to try again.</p>
      <IconButton label="Close find" onClick={props.controls.close}>
        <XIcon />
      </IconButton>
    </div>
  );
}

// Room reserved beneath the transcript's tail: the overlay's measured height
// (`--composer-h`, published by App from a ResizeObserver) plus a headroom band
// so the last message rests clear of the composer with air above it rather than
// pinned to its top edge. The 7rem fallback, for the first frame, is under any
// composer's height so the measurement only ever adds room: room taken away
// pulls the view up, and if more arrives in the same frame the pin reads that
// as the reader leaving.
// A thread with work asks for more (`--tail-room`, ThreadView), so the strip's
// list opens over empty room rather than over the last message.
const TAIL_RESERVE = "calc(var(--composer-h, 7rem) + var(--tail-room, 6rem))";
// The tail's room plus whatever extra the scroll hook is asking for to lift a
// just-sent prompt clear of the composer (`--anchor-reserve`, 0 when it is not).
const CONTENT_RESERVE = `calc(${TAIL_RESERVE} + var(--anchor-reserve, 0px))`;
// An empty thread has no tail to rest, so it keeps clear of the composer and
// no more: the headroom on top of a fixed-height empty state was what pushed
// a thread with nothing in it a few pixels past the screen.
const EMPTY_RESERVE = "var(--composer-h, 9rem)";

const NO_ARTEFACTS: Artefact[] = [];
const NO_RECENTS: ComposerItem[] = [];
const NO_QUEUED: QueuedPrompt[] = [];
const NO_OUTBOX = createOutbox();

type TranscriptProps = {
  /** Asks for the page above the window; called as the reader nears the top.
      Idempotent and fire-and-forget — the caller dedups in-flight asks. */
  onLoadOlder?: () => void;
  /** Where this thread was last scrolled — the position the parent kept from
      the previous time this thread was open, or the one a resumed page saved
      as it went to background (resume.ts). Applied once, on mount. */
  initialScroll?: ScrollPosition;
  /** Reports where the reader is, so the parent can hand it back the next time
      this thread is opened. Switching threads unmounts this component, so a
      position it kept to itself would die with it. */
  onScrollChange?: (threadId: string, position: ScrollPosition) => void;
  onRetryProvision: () => void;
  onCleanup: () => void;
  onForceDelete: () => void;
  /** Carries a failed turn on, under this command id; rejects with what went wrong. */
  onContinue: (commandId: string) => Promise<void>;
  /** Opens this thread provider's interactive sign-in flow, when it has one. */
  onLogin?: () => void;
  /** The provider instance named in authentication failures. */
  providerName?: string;
  /** True while that instance reports ready; gates the auth card's Retry. */
  providerReady?: boolean;
  /** Re-sends a failed turn's prompt, on explicit request only. */
  onRetryTurn?: (turn: Turn) => void;
  /** Other accounts of this thread's harness, offered on a usage limit. */
  switchTargets?: { id: string; name: string }[];
  /** Moves the thread to another account and re-sends the given turn;
      resolves false when the switch was refused or failed. */
  onSwitchAccount?: (instance: string, turn: Turn) => Promise<boolean>;
  /** Cancels the continuation the server armed at a usage limit's reset. */
  onCancelContinuation?: (p: ScheduledPrompt) => Promise<void>;
  /** Opens the diff panel, on one turn's changes when a turn is given. */
  onOpenDiff: (path?: string, turn?: DiffTurn) => void;
  /** Opens the panel on the jobs surface, on one job when an id is given. */
  onOpenJobs?: (jobId?: string) => void;
  /** Opens an artefact in the panel. */
  onOpenArtefact?: OpenArtefact;
  /** The thread branch's pull request, when omniplex could find one. */
  pr?: PullRequest | null;
  /** Opens the delete confirmation for this thread. */
  onFinish: () => void;
  /** Skills to offer on an empty transcript, already filtered against this
      thread's live catalogue by the parent — never offer what it cannot run. */
  recents?: ComposerItem[];
  /** True when `recents` are catalogue suggestions rather than real history. */
  recentsSeeded?: boolean;
  /** Writes the skill's token into the composer. Omitted, the list is hidden. */
  onPickRecent?: (item: ComposerItem) => void;
  /** Takes a queued prompt back before it runs. */
  onDequeue?: (queueId: string) => void;
  /** Rewords a queued prompt; resolves false when the server refused. */
  onEditQueued?: (queueId: string, prompt: string) => Promise<boolean> | boolean;
  /** Steers a queued prompt into the running turn, or starts a turn with it. */
  onSendQueued?: (queueId: string) => void;
  /** Lets the prompts the server is holding run. */
  onResumeQueue?: () => void;
  /** Takes the words of an edit whose prompt left the queue before it was
      saved, so they are not lost with the editor. */
  onQueuedEditLost?: (text: string) => void;
  /** The thread's harness can take a message into a running turn. */
  steers?: boolean;
  /** Opens the sign-in a saved card offers. */
  onCardSignIn?: (target: CardSignIn) => void;
  /** Names a model and effort, for the line where the thread switched. */
  describeSettings?: (model: string, effort: string) => string;
  /** Why the running turn has gone quiet (retrying, compacting), if it has. */
  turnStatus?: TurnStatus | null;
  /** A restart waits on the running turn to end. */
  restartPending?: boolean;
  /** A restart asked for here is under way. */
  restarting?: boolean;
  /** Takes back a restart that is waiting on the turn. */
  onCancelRestart?: () => void;
  /** Find in thread. Omitted or closed, there is no bar and no searching. */
  find?: ThreadFindControls;
  /** The prompts sent and not yet failed. The thread's are drawn from the
      moment they are sent until the server's copy of each takes its place,
      and then let go of. */
  outbox?: Outbox;
};

// Anchored to the scroller rather than to the content, so it sits in
// the same place wherever the transcript happens to be scrolled. It
// rides just above the composer, tracking its measured height so the two
// never overlap however tall the composer grows. The wrapper is inert to
// the pointer: only the button itself may take a click, or a strip of
// dead space would run across the transcript.
//
// It clears the 2rem fade band that sits on top of the composer and
// stacks above it, so the gradient washes over scrolling content but
// never across the button's face. It clears the status panel too, while that
// is open (`--status-panel`, its height).
function ScrollToBottom({ onClick }: { onClick: () => void }) {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center"
      style={{ bottom: "calc(var(--composer-h, 9rem) + max(2rem, var(--status-panel, 0px) + 0.75rem))" }}
    >
      <IconButton
        label="Scroll to bottom"
        variant="outline"
        onClick={onClick}
        className="fade-in bg-background pointer-events-auto rounded-full shadow-md"
      >
        <ChevronDownIcon />
      </IconButton>
    </div>
  );
}

/**
 * Find in thread's jumps, on the transcript's side. A match above the loaded
 * window is paged in first, in one request. The jump then sets `reveal`, which
 * opens whatever hides the item (a fold, a plan, a clamped prompt) in the same
 * render; once that has committed, the item is scrolled to the middle of the
 * view and its occurrences painted, or flashed where they cannot be.
 *
 * The paint is redone on every redraw while the jump stands, because a
 * re-rendered message has new text nodes and the old ranges are dead with
 * them. Text streaming in between redraws can still lose it until the next.
 *
 * `revealItem` is the same jump with nothing to paint, for an item already in
 * the window: it is scrolled to and flashed.
 */
function useFindJump(
  scrollerRef: { current: HTMLDivElement | null },
  state: TranscriptState,
  find: ThreadFindControls | undefined,
  release: () => void,
) {
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const query = useRef("");
  const jumped = useRef<Reveal | null>(null);
  // Bumped by every jump and every clear, so a page that lands after either
  // has been superseded is not jumped to.
  const seq = useRef(0);
  const itemsBefore = useLatest(state.itemsBefore ?? 0);
  const loadTo = useLatest(find?.loadTo);

  // Resolves false when the match's page could not be loaded (a failed fetch,
  // or a page dropped as stale after a resync), or the painter's code could
  // not, so the bar can say so. A jump superseded by a newer one or a clear is
  // not a failure.
  const onJump = useCallback(
    async (match: ThreadMatch, q: string): Promise<boolean> => {
      const mine = ++seq.current;
      const [loaded, paint] = await Promise.all([
        match.index < itemsBefore.current ? loadTo.current?.(match.index) : true,
        findPaint.load(),
      ]);
      if (mine !== seq.current) return true;
      if (!loaded || !paint) return false;
      query.current = q;
      setReveal({ id: match.id });
      return true;
    },
    [itemsBefore, loadTo],
  );

  const revealItem = useCallback(async (id: string) => {
    const mine = ++seq.current;
    if (!(await findPaint.load()) || mine !== seq.current) return;
    query.current = "";
    setReveal({ id });
  }, []);

  const onClear = useCallback(() => {
    seq.current++;
    jumped.current = null;
    findPaint.get()?.clearHighlight();
    setReveal(null);
  }, []);

  // Nothing was painted if the painter never loaded.
  useEffect(() => () => findPaint.get()?.clearHighlight(), []);

  // On the state as well as the reveal: a paged-in match may not have drawn
  // yet when the jump is asked for, and a redraw kills the painted ranges.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    // A reveal is only set once the painter has loaded.
    const paint = findPaint.get();
    if (!reveal || !scroller || !paint) return;
    const el = paint.findItem(scroller, reveal.id);
    if (!el) return;
    const { ranges, painted } = paint.highlightIn(el, query.current);
    if (jumped.current === reveal) return;
    jumped.current = reveal;
    // The pin would snap the view back to the tail on the next redraw.
    release();
    el.scrollIntoView({ block: "center" });
    // An item taller than the view can be centred with its match off screen.
    if (ranges[0]) paint.centreIfHidden(scroller, ranges[0]);
    if (!painted) paint.flash(el);
  }, [reveal, state, scrollerRef, release]);

  return { reveal, onJump, onClear, revealItem };
}

/**
 * Opening this thread at an event seq (seqJump.ts): pages older history in,
 * a page at a time, until the window holds the item the seq lands on, then
 * jumps to it as find does. Items carry no seq, so there is no index to fetch
 * down to in one request; each page is the one scrolling up would ask for.
 * A page that fails leaves the ask standing, and the next page to land, by
 * scrolling or a retry, carries on with it.
 */
function useSeqJumpTo(
  state: TranscriptState,
  onLoadOlder: (() => void) | undefined,
  revealItem: (id: string) => Promise<void>,
) {
  const jump = useSeqJump(state.threadId);
  const before = state.itemsBefore ?? 0;
  const target = jump ? seqTarget(state.items, before, jump.seq) : null;
  useEffect(() => {
    if (!jump) return;
    if (target === "more" && onLoadOlder) {
      onLoadOlder();
      return;
    }
    settleSeqJump(jump);
    if (target && target !== "more") void revealItem(target);
    // On the cursor too: each page that lands is the next look.
  }, [jump, target, before, onLoadOlder, revealItem]);
}

// Counts the times the timeline lost turns: a rewind cutting it back. Live
// events and older pages only ever append turns, and the list is the whole
// thread's, not the window's, so the cut shows as the newest turn seen being
// gone — whatever arrived since, as after a reconnect's catch-up.
function useTimelineCuts(turns: readonly { id: string }[]): number {
  const last = turns[turns.length - 1]?.id;
  const [seen, setSeen] = useState(last);
  const [cuts, setCuts] = useState(0);
  if (last !== seen) {
    setSeen(last);
    if (seen !== undefined && !turns.some((t) => t.id === seen)) setCuts((c) => c + 1);
  }
  return cuts;
}

/**
 * The attached thread's conversation. It selects its own state from the thread
 * store, without the jobs and usage that tick between messages, and is
 * memoised: so it redraws when the conversation changes, and not for a job's
 * progress, a usage count, or the app rendering around it. That last needs
 * the parent to hand it the same props each time, which ThreadView does.
 */
export const Transcript = memo(function Transcript(props: TranscriptProps) {
  const store = useThreadStore();
  const state = useThread(store, transcriptState, shallow);
  // The store lets go of the thread the moment it is left, which reaches here
  // before the app unmounts the transcript; there is nothing to draw until it
  // does.
  if (!state) return null;
  return <TranscriptBody state={state} store={store} {...props} />;
});

function TranscriptBody({
  state,
  store,
  onLoadOlder,
  initialScroll,
  onScrollChange,
  onRetryProvision,
  onCleanup,
  onForceDelete,
  onOpenDiff,
  onOpenJobs,
  onOpenArtefact,
  pr,
  onFinish,
  recents = NO_RECENTS,
  recentsSeeded = false,
  onPickRecent,
  onDequeue,
  onEditQueued,
  onSendQueued,
  onResumeQueue,
  onQueuedEditLost,
  steers = false,
  onCardSignIn,
  describeSettings,
  turnStatus,
  find,
  restartPending = false,
  restarting = false,
  onCancelRestart,
  outbox = NO_OUTBOX,
  ...interruptedProps
}: TranscriptProps & { state: TranscriptState; store: ThreadStore }) {
  // Read beside the state, not through it: a send is drawn in the same render
  // as the composer it left emptying.
  const sends = useSends(outbox, state.threadId);
  // Follow the tail unless the reader has scrolled up; the button below is
  // how they get back. A restore that was scrolled up mounts unpinned, or the
  // first stick would snap it to the bottom over the restored position.
  const { scrollerRef, contentRef, pinned, stick, scrollToBottom, anchorTo, release } = useAutoScroll<
    HTMLDivElement,
    HTMLDivElement
  >(initialScroll?.atBottom ?? true);
  // Whenever anything it draws changes. The state is a fresh pick exactly
  // then, so it stands for all of it, but for the sends drawn beside it.
  useLayoutEffect(stick, [stick, state, sends]);
  useScrollMemory(scrollerRef, state.threadId, store, initialScroll, onScrollChange);
  const hasOlder = (state.itemsBefore ?? 0) > 0;
  const sentinelRef = useOlderPages(scrollerRef, contentRef, state, hasOlder, onLoadOlder);
  const { reveal, onJump, onClear, revealItem } = useFindJump(scrollerRef, state, find, release);
  useSeqJumpTo(state, onLoadOlder, revealItem);
  useEffect(() => offerChatJump(state.threadId, (to) => onJump(to, "")), [state.threadId, onJump]);
  const cuts = useTimelineCuts(state.turns);

  const {
    activity,
    empty,
    liveAgentId,
    lastPromptID,
    rows,
    interrupted,
    switchedTo,
    turnDiffs,
    turnNumbers,
    lastTurnID,
    recoveredTurns,
    continuation,
    heldFor,
    cards,
    landed,
  } = useTranscriptModel(state, sends);
  usePromptAnchor(scrollerRef, state.threadId, lastPromptID, anchorTo);
  // Once the server's copy draws a send, the outbox's is not needed, acked or
  // not: the server has it. A late ack or failure for it then finds nothing,
  // so a connection that died before the answer cannot fail a prompt already
  // on screen and put its text back in the composer beside it.
  useEffect(() => {
    for (const s of landed) outbox.drop(s.commandId);
  }, [landed, outbox]);

  const artefacts = state.artefacts ?? NO_ARTEFACTS;
  const streamingId = state.phase === "turn" ? liveAgentId : undefined;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {find && <FindBarSlot controls={find} cuts={cuts} onJump={onJump} onClear={onClear} />}
      <FindRevealProvider value={reveal}>
        <div
          ref={scrollerRef}
          data-transcript-scroller
          className="scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain"
          // So a programmatic scrollIntoView lands the target above the floating
          // composer rather than behind it, matching the padding below.
          // overflow-anchor is off because prepending older pages is corrected
          // by hand in useOlderPages — Chrome's native anchoring would correct it
          // too and the view would jump a page down, while Safari has no native
          // anchoring at all. One mechanism, ours, on every browser.
          style={{ scrollPaddingBottom: TAIL_RESERVE, overflowAnchor: "none" }}
        >
          {/* The floating composer overlays the tail, so the content reserves
              real room below it — its measured height plus headroom — and grows
              that room as the composer does, so the tail can always scroll clear
              and rests with breathing space rather than jammed against the input. */}
          <div
            ref={contentRef}
            className={cn("mx-auto flex max-w-3xl flex-col gap-3.5 px-4 pt-6 md:px-5", empty && "min-h-full")}
            style={{ paddingBottom: empty ? EMPTY_RESERVE : CONTENT_RESERVE }}
          >
            <WorkspaceCard
              state={state}
              onRetry={onRetryProvision}
              onCleanup={onCleanup}
              onForceDelete={onForceDelete}
            />
            {/* The top of the loaded window, not of the conversation: scrolling
                up to here fetches the page above (the observer's margin means
                the fetch usually starts before this row is even seen). */}
            {hasOlder && (
              <div
                ref={sentinelRef}
                className="text-muted-foreground flex items-center justify-center gap-2 py-3 text-[13px]"
              >
                <Spinner className="size-3.5" /> Loading earlier…
              </div>
            )}
            {/* The empty state used to hide behind any workspace phase at all,
                which left a dismissed-but-ready workspace showing nothing
                whatever. It only needs to stand aside while the provisioner is
                still working or is asking for a decision — once the workspace is
                ready, an empty transcript is an empty transcript. */}
            {empty && (
              <EmptyTranscript
                recents={recents}
                recentsSeeded={recentsSeeded}
                onPickRecent={onPickRecent}
              />
            )}

            {rows.map((row, i) => {
              // Each row is memoised, so it is handed only what it draws, worked
              // out here: a value it would have to look up across the thread is
              // a value that changes for every row whenever it does for one.
              // The changed-files card goes after the last row of the turn it
              // describes, the row whose successor belongs to a different turn.
              const turnID = rowTurnID(row);
              const nextTurnID = i + 1 < rows.length ? rowTurnID(rows[i + 1]) : undefined;
              const diff = turnID && turnID !== nextTurnID ? turnDiffs.get(turnID) : undefined;
              const item = row.kind === "item" ? row.item : undefined;
              // Only a prompt shows attachments, so only a prompt or an
              // artefacts row redraws when a new artefact is shown. The jobs are
              // not handed down at all: a spawn card selects its own from the
              // store, as they tick far more often than anything else.
              const showsArtefacts =
                row.kind === "artefacts" ||
                row.kind === "send" ||
                (item?.kind === "message" && item.role === "user");
              return (
                <TranscriptRow
                  key={rowKey(row)}
                  row={row}
                  diff={diff}
                  turnNumber={diff && turnID ? (turnNumbers.get(turnID) ?? 0) : 0}
                  latest={diff !== undefined && turnID === lastTurnID}
                  onOpenDiff={onOpenDiff}
                  threadId={state.threadId}
                  streaming={item !== undefined && item.id === streamingId}
                  artefacts={showsArtefacts ? artefacts : NO_ARTEFACTS}
                  onOpenArtefact={onOpenArtefact}
                  onOpenJobs={onOpenJobs}
                  recovered={item?.turnId ? recoveredTurns.get(item.turnId) : undefined}
                  onCardSignIn={onCardSignIn}
                  describeSettings={describeSettings}
                  previewed={item !== undefined && item === activity?.thought}
                />
              );
            })}

            {activity && <WorkingLine activity={activity} />}
            {/* Shown whatever else the tail is doing: a retry or a compaction is
                exactly when a live tool line or half-streamed text looks hung. */}
            <TurnStatusLine status={turnStatus} running={state.phase === "turn"} />
            <RestartStatus pending={restartPending} restarting={restarting} onCancel={onCancelRestart} />

            {interrupted && (
              <Suspense fallback={null}>
                {/* Keyed, so a continuation that fails too gets a fresh card. */}
                <InterruptedCard
                  key={interrupted.id}
                  turn={interrupted}
                  switchedTo={switchedTo}
                  continuation={continuation}
                  {...interruptedProps}
                />
              </Suspense>
            )}

            <QueuedPrompts
              queued={state.queuedPrompts ?? NO_QUEUED}
              sending={cards}
              provisioning={state.phase === "creating" || state.phase === "provisioning"}
              threadId={state.threadId}
              artefacts={artefacts}
              heldFor={heldFor}
              busy={state.phase === "turn"}
              steers={steers}
              onDequeue={onDequeue}
              onEdit={onEditQueued}
              onSend={onSendQueued}
              onResume={onResumeQueue}
              onEditLost={onQueuedEditLost}
            />

            {/* Last, because it is the latest news about the work above it. */}
            {pr?.merged && <MergedCard pr={pr} onFinish={onFinish} />}
          </div>
        </div>
      </FindRevealProvider>

      {!pinned && <ScrollToBottom onClick={scrollToBottom} />}
    </div>
  );
}
