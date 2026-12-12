import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from "react";

import { appendDraft, useDraft } from "~/app/draftStore";
import { useStash } from "~/app/stashStore";
import { useFailedSend, useWaitingSend } from "~/app/outbox";
import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import type { ComposerDrafts } from "~/app/useComposerDrafts";
import type { FindBar } from "~/app/useFindBar";
import { useOverlayHeight } from "~/app/useOverlayHeight";
import type { PanelControls } from "~/app/usePanel";
import type { RecentSkills } from "~/app/useRecentSkills";
import type { ScheduleEditor } from "~/app/useScheduleEditor";
import { useChildPrompts, type ChildPromptControls } from "~/app/useChildPrompts";
import type { ThreadCommands } from "~/app/useThreadCommands";
import type { ThreadHarness } from "~/app/useThreadHarness";
import type { DraftPreset } from "~/app/useThreadSelection";
import { useClearSeenFailures } from "~/app/seenFailures";
import type { AckWork } from "~/app/workAcks";
import type { Client, ConnectionStatus } from "~/client";
import { ChunkFallback } from "~/components/ChunkFallback";
import { onDemand } from "~/components/onDemand";
import { chunk } from "~/lib/chunk";
import { useIdlePrefetch } from "~/useChunk";
import { PromptFocusContext, type PromptHandle, type PromptKind } from "~/components/transcript/promptFocus";
import type { ScrollPosition } from "~/components/transcript/scrollAnchor";
import { ThreadTreeContext } from "~/components/transcript/workLine";
import type { CardSignIn } from "~/lib/cards";
import { elicitationDrafts } from "~/lib/elicitationDraft";
import { describeSettings, pickerInstances, resolveInstance } from "~/lib/models";
import { promptHistory, sameHistory } from "~/lib/promptHistory";
import { OpenPathContext } from "~/lib/openPath";
import { ReadAloudContext } from "~/lib/readAloud";
import { quoteInto, ReplyContext } from "~/lib/reply";
import { RewindContext, rewindTarget, type RewindTarget } from "~/lib/rewind";
import type { ThreadFindControls } from "~/lib/threadFind";
import { mentionCandidates, OpenThreadContext } from "~/lib/threadMentions";
import { threadTitle } from "~/lib/threadTitle";
import { toast } from "~/lib/toast";
import { useLatchedViewedSeq } from "~/lib/useLatchedViewedSeq";
import { cn } from "~/lib/utils";
import { threadRollup, type WorkNode, type WorkRollup } from "~/lib/work";
import { phaseTakesMessages } from "~/threadStatus";
import { needsYouUnder, threadTree, type ThreadTree } from "~/threadTree";
import { useLatest } from "~/useLatest";
import { DOCKS_PANEL } from "~/useMediaQuery";
import type {
  HarnessMeta,
  Item,
  PendingElicitation,
  PullRequest,
  ScheduledPrompt,
  ThreadMeta,
  ThreadState,
  Turn,
  TurnStatus,
} from "~/protocol";

import type { AuthWires } from "./AuthFlowDialog";
import { Composer } from "./Composer";
import { ConnectionStrip } from "./ConnectionStrip";
import { useComposerItems } from "./composer/useComposerItems";
import { useComposerSuggestion } from "./composer/useComposerSuggestion";
import { PermissionPrompt } from "./PermissionPrompt";
import { StatusBar } from "./StatusBar";
import { Transcript } from "./Transcript";
import { ThreadWork } from "./work/ThreadWork";

// Both open on something the user or the agent does mid-thread, never on the
// first paint, so they load on first use and stay out of the initial bundle.
const ElicitationPrompt = onDemand(
  () => import("./ElicitationPrompt").then((m) => m.ElicitationPrompt),
  (load) => <DockStandIn {...load} what="a question" />,
);
// Cards and their sign-ins come from an agent asking to change the setup,
// which most threads never do.
const PendingCard = onDemand(
  () => import("./cards/PendingCard").then((m) => m.default),
  (load) => <DockStandIn {...load} what="a request" />,
);
const FlowDialog = onDemand(() => import("./AuthFlowDialog").then((m) => m.FlowDialog), {
  shape: "task",
  title: "Sign in",
  className: "md:max-w-md",
});
const ScheduleDialog = onDemand(() => import("./ScheduleDialog").then((m) => m.ScheduleDialog), {
  shape: "bottom",
  title: "Schedule message",
  className: "mx-auto max-w-lg rounded-t-xl",
});
// Shows only while a delegated thread waits on the user.
const ChildPrompt = onDemand(
  () => import("./ChildPrompt").then((m) => m.default),
  (load) => <DockStandIn {...load} what="a question" />,
);
// Opens on "Edit from here", which most threads never see.
const RewindSheet = onDemand(() => import("./transcript/RewindSheet").then((m) => m.default), {
  shape: "sheet",
  title: "Edit from here?",
  className: "mx-auto max-w-lg rounded-t-xl md:max-w-sm md:rounded-lg",
});

// Where the Work view's "show in chat" goes; fetched once the page is idle.
const showInChatCode = chunk(() => import("./work/showInChat"));

/** The card above the composer that something waiting on the user comes in. */
function DockStandIn(props: ComponentProps<typeof ChunkFallback>) {
  return (
    <div className="mx-auto max-w-3xl px-4 pb-2.5 md:px-5">
      <ChunkFallback {...props} className="bg-card rounded-2xl border p-4 text-sm shadow-lg" />
    </div>
  );
}

/**
 * The attached thread: its transcript, and floating over the tail of it the
 * composer with anything that blocks the turn stacked above.
 *
 * It takes no state: each part below selects the slice of the thread it draws
 * from the store, so a frame rerenders the parts it changed, and this only
 * for a new title.
 */
export function ThreadView({
  activeId,
  meta,
  threads,
  harnesses,
  scroll,
  commands,
  harness,
  panel,
  pr,
  recents,
  schedule,
  store,
  authWires,
  onLogin,
  onForceDelete,
  onFinish,
  readAloud,
  status,
  turnStatus,
  onSendAndNewThread,
  find,
  onOpenThread,
  clientRef,
  onAckWork,
  pageVisible,
}: {
  activeId: string | null;
  meta: ThreadMeta | undefined;
  /** Every thread, to see whether another one works in this one's folder. */
  threads: ThreadMeta[];
  harnesses: HarnessMeta[];
  scroll: {
    positionOf: (id: string) => ScrollPosition | undefined;
    record: (id: string, position: ScrollPosition) => void;
  };
  commands: ThreadCommands;
  harness: ThreadHarness;
  panel: PanelControls;
  pr: PullRequest | null;
  recents: RecentSkills;
  schedule: ScheduleEditor;
  store: ComposerDrafts;
  authWires: AuthWires;
  onLogin: (instanceId: string) => void;
  onForceDelete: (id: string) => void;
  onFinish: (meta: ThreadMeta) => void;
  /** An ElevenLabs key is stored, so messages get a play button and the
      composer a mic. */
  readAloud: boolean;
  status: ConnectionStatus;
  /** Why the running turn has gone quiet, while the harness says so. */
  turnStatus: TurnStatus | null;
  /** A message just went: open a new draft on this thread's project and agent. */
  onSendAndNewThread?: (preset: DraftPreset) => void;
  /** The find bar, opened from the header menu, the palette or Ctrl/⌘+F. */
  find: FindBar;
  /** Opens another thread: a delegated one, or one a message names. */
  onOpenThread: (id: string) => void;
  /** For the Work view's commands: stop a job, read its output, interrupt or
      close a delegated thread. */
  clientRef: RefObject<Client | null>;
  /** Dismisses failures, on the row at once (useWire). */
  onAckWork: AckWork;
  /** The page is on screen: not a background tab, not a locked phone. */
  pageVisible: boolean;
}) {
  const { layoutRef, overlayRef } = useOverlayHeight(activeId);
  const stateTitle = useThread(useThreadStore(), titleOf);
  const harnessId = useThread(useThreadStore(), harnessOf) ?? "";
  const title = threadTitle(meta, stateTitle);
  const speech = useMemo(
    () => (readAloud && activeId ? { threadId: activeId, title } : null),
    [readAloud, activeId, title],
  );
  const provider = harness.activeProviderInstance;
  const instanceId = meta?.providerInstance ?? "";
  const describe = useMemo(() => {
    const instance = resolveInstance(pickerInstances(harnesses), instanceId, harnessId);
    if (!instance) return undefined;
    return (model: string, effort: string) => describeSettings(instance, model, effort);
  }, [harnesses, instanceId, harnessId]);
  // A reply's "reply" quotes it into this thread's draft and takes the cursor
  // there, since what comes next is typing the answer. While the composer is
  // locked (thread closed, workspace going away or broken), replies offer nothing.
  const writable = useThread(useThreadStore(), composerWritable);
  const { getDraft, setDraft, setDrafts } = store;
  const { composerRef } = recents;
  const reply = useCallback(
    (quote: string) => {
      if (!activeId) return;
      const next = quoteInto(getDraft(activeId), quote);
      setDraft(activeId, next);
      composerRef.current?.focusEnd(next.length);
    },
    [activeId, composerRef, getDraft, setDraft],
  );
  // "Edit from here": what the confirmation is asking about. Worked out from
  // the state as it opens, and read only then, so the button's context stays
  // one function for the whole thread and no memoised row redraws for it.
  const threadStore = useThreadStore();
  const metaNow = useLatest(meta);
  const threadsNow = useLatest(threads);
  const [rewinding, setRewinding] = useState<RewindTarget | null>(null);
  const openRewind = useCallback(
    (item: Item) => {
      const s = threadStore.get();
      const target = s && rewindTarget(s, item, metaNow.current, threadsNow.current);
      if (target) setRewinding(target);
    },
    [threadStore, metaNow, threadsNow],
  );
  // Leaving the thread drops the question rather than asking it on return.
  // Dropped while rendering, so the sheet never shows over another thread.
  if (rewinding && rewinding.threadId !== activeId) setRewinding(null);
  const rewinds = harnessRewinds(harnesses, harnessId);
  const { rewind } = commands;
  const closeRewind = useCallback(() => setRewinding(null), []);
  // Done: the prompt goes back into the composer under anything already
  // typed, a paragraph away, and the cursor follows it — on a phone too, since
  // editing it is the whole point.
  const rewindingNow = useLatest(rewinding);
  const onRewound = useCallback(() => {
    const target = rewindingNow.current;
    setRewinding(null);
    if (target?.text) setDrafts((d) => appendDraft(d, target.threadId, target.text));
  }, [rewindingNow, setDrafts]);
  const focusComposer = useCallback(() => {
    if (activeId) composerRef.current?.focusEnd(getDraft(activeId).length);
  }, [activeId, composerRef, getDraft]);
  // A sign-in a saved card offers from its row in the transcript.
  const [signIn, setSignIn] = useState<CardSignIn | null>(null);
  const steers = harnessSteers(harnesses, harnessId);

  // The transcript is memoised and selects its own state, so it redraws when
  // that changes and not whenever the app does. That holds only while what it
  // is handed here stays the same object across renders: every handler is
  // kept to the identities it is built from.
  const { threadCommand } = commands;
  const { switchAccount } = harness;
  const onRetryProvision = useCallback(() => threadCommand("retry_provision"), [threadCommand]);
  const onCleanup = useCallback(() => threadCommand("cleanup_thread"), [threadCommand]);
  const loginId = provider?.canLogin ? provider.id : undefined;
  const onProviderLogin = useMemo(
    () => (loginId ? () => onLogin(loginId) : undefined),
    [loginId, onLogin],
  );
  const onSwitchAccount = useCallback(
    (instance: string, retry: Turn) => switchAccount(instance, { retry }),
    [switchAccount],
  );
  const { runAction } = schedule;
  const onCancelContinuation = useCallback(
    (p: ScheduledPrompt) => runAction(activeId, "cancel_schedule", p),
    [runAction, activeId],
  );
  const onForceDeleteThread = useCallback(
    () => activeId && onForceDelete(activeId),
    [activeId, onForceDelete],
  );
  // The list entry is read at the click: it changes with every broadcast that
  // touches this thread, and the transcript has no use for those.
  const metaRef = useLatest(meta);
  const onFinishThread = useCallback(() => {
    if (metaRef.current) onFinish(metaRef.current);
  }, [metaRef, onFinish]);
  const { searchThread, loadItemsTo } = commands;
  const { open: findOpen, nonce: findNonce, close: closeFind } = find;
  const findControls = useMemo<ThreadFindControls>(
    () => ({ open: findOpen, nonce: findNonce, close: closeFind, search: searchThread, loadTo: loadItemsTo }),
    [findOpen, findNonce, closeFind, searchThread, loadItemsTo],
  );
  // Where this thread was scrolled when it was opened, which is all the
  // transcript reads of it, on mount. Asked again only for a new thread (the
  // transcript is keyed on it), so a scroll recorded since does not hand the
  // memoised transcript a new object on every render.
  const { positionOf } = scroll;
  const initialScroll = useMemo(
    () => (activeId ? positionOf(activeId) : undefined),
    [activeId, positionOf],
  );
  // A pending record in the transcript (a tool call's "Needs approval", a
  // question waiting) takes the reader to the prompt above the composer,
  // which is where it is answered.
  const permissionRef = useRef<PromptHandle>(null);
  const questionRef = useRef<PromptHandle>(null);
  const focusPrompt = useCallback(
    (kind: PromptKind) => (kind === "permission" ? permissionRef : questionRef).current?.focus(),
    [],
  );
  // What this thread's work amounts to, its own and its delegated threads',
  // for the strip, and which delegated threads wait on the user; and the
  // threads an `@` in its composer can name.
  const tree = useMemo(() => threadTree(threads), [threads]);
  const rollup = useMemo(() => (activeId ? threadRollup(tree, activeId) : NO_ROLLUP), [tree, activeId]);
  const waitingUnder = useMemo(() => needsYouUnder(tree, activeId), [tree, activeId]);
  // "Since you last looked" measures from where the reader was when this
  // thread opened, not from the read report opening it has just sent.
  const latchedViewedSeq = useLatchedViewedSeq(activeId, meta?.lastViewedSeq);
  const lastViewedSeq = latchedViewedSeq ?? 0;
  // A failed subagent the user has seen clears itself on the next visit or
  // the next message; the composer's send goes through here to say so.
  const clearOnSend = useClearSeenFailures(activeId, pageVisible, latchedViewedSeq, meta?.workAckSeq ?? 0, onAckWork);
  const dockCommands = useMemo(() => {
    const clearing =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A) => {
        clearOnSend();
        return fn(...args);
      };
    return {
      ...commands,
      send: clearing(commands.send),
      sendQueued: clearing(commands.sendQueued),
      retry: clearing(commands.retry),
    };
  }, [commands, clearOnSend]);
  const focusQuestion = useCallback(() => focusPrompt("question"), [focusPrompt]);
  // Once this thread has had work, its transcript keeps the room the strip's
  // list opens over, so the list coming and going moves nothing.
  const hasWork = rollup.running + rollup.watching + rollup.needsYou + rollup.failed > 0;
  const [workedIn, setWorkedIn] = useState<string | null>(null);
  if (hasWork && workedIn !== activeId) setWorkedIn(activeId);
  // "Show in chat", from the strip and the Work panel. Whatever covers the
  // transcript gets out of the way first.
  const { closeWorkSheet, close: closePanel } = panel;
  const panelNow = useLatest(panel);
  useIdlePrefetch(showInChatCode);
  const showInChat = useCallback(
    (node: WorkNode) => {
      if (!activeId) return;
      closeWorkSheet();
      const { open, expanded } = panelNow.current;
      if (open && (expanded || !window.matchMedia(DOCKS_PANEL).matches)) closePanel();
      const id = "show-in-chat";
      const show = async () => {
        if (!showInChatCode.get()) toast.info("Finding it in chat…", { id, duration: Infinity });
        const code = await showInChatCode.load();
        if (code) {
          toast.dismiss(id);
          return code.showInChat(activeId, threadStore.get(), node);
        }
        const offline = showInChatCode.failure() === "offline";
        toast.error("Couldn't show it in chat", {
          id,
          description: offline ? "Check your connection." : "Omniplex may have been updated.",
          action: offline
            ? { label: "Try again", onClick: () => void show() }
            : { label: "Reload", onClick: () => location.reload() },
        });
      };
      void show();
    },
    [activeId, closeWorkSheet, closePanel, panelNow, threadStore],
  );
  const mentionable = useMemo(() => mentionCandidates(threads, meta), [threads, meta]);
  // What its direct children wait on the user for, answered from here.
  const childPrompts = useChildPrompts(tree, activeId, commands);

  return (
    <div
      ref={layoutRef}
      data-thread-layout
      className={cn("relative flex min-h-0 flex-1 flex-col", workedIn === activeId && "[--tail-room:9rem]")}
    >
      {/* Content scrolling up dissolves into the header rather than
          being cut by a border. */}
      <div className="from-background to-background/0 pointer-events-none absolute top-0 right-(--scrollbar-w,0px) left-0 z-10 h-8 bg-gradient-to-b" />
      <ConnectionStrip status={status} />

      <OpenPathContext.Provider value={panel.openPath}>
        <ReadAloudContext.Provider value={speech}>
          <ReplyContext.Provider value={writable ? reply : null}>
            <RewindContext.Provider value={writable && rewinds ? openRewind : null}>
              <PromptFocusContext.Provider value={focusPrompt}>
                <OpenThreadContext.Provider value={onOpenThread}>
                  <ThreadTreeContext.Provider value={tree}>
                  <Transcript
                    key={activeId}
                    onLoadOlder={commands.loadOlderItems}
                    initialScroll={initialScroll}
                    onScrollChange={scroll.record}
                    onContinue={commands.continueThread}
                    onLogin={onProviderLogin}
                    providerName={provider?.displayName}
                    providerReady={provider?.availability.state === "ready"}
                    onRetryTurn={harness.retryTurn}
                    switchTargets={harness.switchTargets}
                    onSwitchAccount={onSwitchAccount}
                    onCancelContinuation={onCancelContinuation}
                    onRetryProvision={onRetryProvision}
                    onCleanup={onCleanup}
                    onForceDelete={onForceDeleteThread}
                    onOpenDiff={panel.openDiff}
                    onOpenJobs={panel.openJobs}
                    onOpenArtefact={panel.openArtefact}
                    pr={pr}
                    onFinish={onFinishThread}
                    recents={recents.items}
                    recentsSeeded={recents.seeded}
                    onPickRecent={recents.pick}
                    onDequeue={commands.dequeue}
                    onEditQueued={commands.editQueued}
                    onSendQueued={dockCommands.sendQueued}
                    onResumeQueue={commands.resumeQueue}
                    onQueuedEditLost={commands.keepLostEdit}
                    steers={steers}
                    onCardSignIn={setSignIn}
                    describeSettings={describe}
                    turnStatus={turnStatus}
                    restartPending={harness.restartPending}
                    restarting={harness.restarting}
                    onCancelRestart={harness.cancelRestart}
                    find={findControls}
                    outbox={store.outbox}
                  />
                  </ThreadTreeContext.Provider>
                </OpenThreadContext.Provider>
              </PromptFocusContext.Provider>
            </RewindContext.Provider>
          </ReplyContext.Provider>
        </ReadAloudContext.Provider>
      </OpenPathContext.Provider>

      {rewinding && rewinding.threadId === activeId && (
        <RewindSheet
          target={rewinding}
          rewind={(restoreFiles) => rewind(rewinding.turnId, restoreFiles)}
          onRewound={onRewound}
          focusAfter={focusComposer}
          onClose={closeRewind}
        />
      )}

      {signIn && (
        <FlowDialog
          key={signIn.key}
          wires={authWires}
          title={signIn.title}
          description={signIn.description}
          begin={signIn.begin}
          onFinished={() => {
            if (signIn.reconnect) commands.reconnectMcp(signIn.reconnect.name, signIn.reconnect.project);
            setSignIn(null);
            toast.success("Signed in");
          }}
          onClose={() => setSignIn(null)}
        />
      )}

      {/* The mirror of the header fade: content dissolves into the
          composer instead of sliding under a hard edge. It sits just
          above the overlay, tracking its measured height. */}
      <div
        className="from-background to-background/0 pointer-events-none absolute right-(--scrollbar-w,0px) left-0 z-10 h-8 bg-gradient-to-t"
        style={{ bottom: "var(--composer-h, 9rem)" }}
      />

      {/* The input floats over the transcript's tail instead of sitting
          in a full-width tray. Anything that blocks the turn (a
          permission or elicitation) stacks above it. It is opaque: the
          fade above ends in solid background, and a see-through overlay
          let text show again at full strength right under that edge. */}
      <div
        ref={overlayRef}
        className="bg-background absolute right-(--scrollbar-w,0px) bottom-0 left-0 z-10"
      >
        <ComposerDock
          activeId={activeId}
          meta={meta}
          harnesses={harnesses}
          commands={dockCommands}
          harness={harness}
          panel={panel}
          recents={recents}
          schedule={schedule}
          store={store}
          dictate={readAloud}
          onSendAndNewThread={onSendAndNewThread}
          permissionRef={permissionRef}
          questionRef={questionRef}
          tree={tree}
          rollup={rollup}
          delegatedNeedsYou={waitingUnder}
          mentionable={mentionable}
          childPrompts={childPrompts}
          onOpenThread={onOpenThread}
          onShowInChat={showInChat}
        />
      </div>
      {activeId && (
        <ThreadWork
          threadId={activeId}
          tree={tree}
          lastViewedSeq={lastViewedSeq}
          panel={panel}
          clientRef={clientRef}
          onAckWork={onAckWork}
          resolvePermissionIn={commands.resolvePermissionIn}
          focusQuestion={focusQuestion}
          childPrompts={childPrompts}
          onOpenThread={onOpenThread}
          showInChat={showInChat}
        />
      )}
    </div>
  );
}

const NO_ROLLUP: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };

// Whether the thread's harness can take a message into a running turn, which
// is what a queued prompt's "Steer now" and the composer's steer both need.
function harnessSteers(harnesses: HarnessMeta[], harnessId: string) {
  return harnesses.find((h) => h.id === harnessId)?.steers ?? false;
}

// Whether the thread's harness can forget the end of its conversation, which
// "Edit from here" needs.
function harnessRewinds(harnesses: HarnessMeta[], harnessId: string) {
  return harnesses.find((h) => h.id === harnessId)?.rewinds ?? false;
}

function hasCard(e: PendingElicitation): e is PendingElicitation & { card: NonNullable<PendingElicitation["card"]> } {
  return Boolean(e.card);
}

// Preparing is not closed: the worktree is still being cut, but the user can
// already write the first message; only sending waits. Cleaning is different:
// the workspace is going away, so there is nothing left to write to.
function workspaceStatus(phase: ThreadState["phase"]) {
  const preparing = phase === "creating" || phase === "provisioning";
  const cleaning = phase === "cleaning";
  const failed = phase === "provision_failed" || phase === "cleanup_failed";
  const placeholder = cleaning
    ? "Cleaning up workspace…"
    : preparing
      ? "Preparing workspace…"
      : failed
        ? "Workspace needs attention"
        : undefined;
  return { busy: preparing || cleaning, cleaning, failed, placeholder };
}

/** The composer, and what stacks above it: prompts, running jobs, schedules. */
function ComposerDock({
  activeId,
  meta,
  harnesses,
  commands,
  harness,
  panel,
  recents,
  schedule,
  store,
  dictate,
  onSendAndNewThread,
  permissionRef,
  questionRef,
  tree,
  rollup,
  delegatedNeedsYou,
  mentionable,
  childPrompts,
  onOpenThread,
  onShowInChat,
}: {
  activeId: string | null;
  meta: ThreadMeta | undefined;
  harnesses: HarnessMeta[];
  commands: ThreadCommands;
  harness: ThreadHarness;
  panel: PanelControls;
  recents: RecentSkills;
  schedule: ScheduleEditor;
  store: ComposerDrafts;
  dictate: boolean;
  onSendAndNewThread?: (preset: DraftPreset) => void;
  /** The permission and question prompts' focus handles, for the transcript. */
  permissionRef: RefObject<PromptHandle | null>;
  questionRef: RefObject<PromptHandle | null>;
  tree: ThreadTree;
  /** This thread's work, its own and its delegated threads'. */
  rollup: WorkRollup;
  /** Delegated threads waiting on the user. */
  delegatedNeedsYou: ThreadMeta[];
  /** The threads an `@` in the composer can name. */
  mentionable: ThreadMeta[];
  /** What this thread's children wait on the user for. */
  childPrompts: ChildPromptControls;
  onOpenThread: (id: string) => void;
  /** Scrolls the transcript to what started a piece of work. */
  onShowInChat: (node: WorkNode) => void;
}) {
  const state = useThread(useThreadStore(), dockFields, shallow);
  // Paired with the state's own thread id, not activeId: for a render after a
  // switch the two can disagree, and the wrong pairing would drop the drafts
  // of the thread being opened.
  const threadId = state?.threadId;
  const pendingElicitations = state?.pendingElicitations;
  const childPromptRef = useRef<PromptHandle>(null);
  useEffect(() => {
    if (threadId) {
      elicitationDrafts.keepOnly(threadId, (pendingElicitations ?? []).map((e) => e.requestId));
    }
  }, [threadId, pendingElicitations]);
  if (!state) return null;
  const pending = state.pendingPermissions?.[0];
  const elicitations = state.pendingElicitations ?? [];
  // A card is a proposal, not a question: it does not hold the turn, so it
  // shows beside a plain question rather than queueing behind it.
  const cards = elicitations.filter(hasCard);
  const card = cards[0];
  const elicitation = elicitations.find((e) => !e.card);
  // A child's request waits behind this thread's own, which holds this turn:
  // one card at a time, so a question's digit keys answer one question.
  const childPrompt = !pending && !elicitation ? childPrompts.prompts[0] : undefined;
  // The status bar goes to a waiting child: to its card, when that is the one
  // above the composer, where it is answered without leaving; else into the
  // child, whose own card is above its composer.
  const openWaiting = (id: string) => {
    if (childPrompt?.child.id === id && childPromptRef.current) childPromptRef.current.focus();
    else onOpenThread(id);
  };
  const workspace = workspaceStatus(state.phase);
  const editing = schedule.editing;
  return (
    <>
      {/* Above anything waiting for an answer, so its panel never opens
          over one, and it is in the same place whatever else is stacked here. */}
      {activeId && (
        <StatusBar
          // Per thread: what it opened for, and whether it is open, are this
          // thread's alone.
          key={`status:${activeId}`}
          threadId={activeId}
          tree={tree}
          rollup={rollup}
          needsYou={delegatedNeedsYou}
          schedules={state.scheduledPrompts}
          schedulesDisabled={state.closed || workspace.busy || workspace.failed}
          onOpenWork={() => panel.openJobs()}
          onOpenJob={(id) => panel.openJobs(id)}
          onOpenThread={onOpenThread}
          onOpenWaiting={openWaiting}
          onShowInChat={onShowInChat}
          onEditSchedule={(p) => schedule.openExisting(activeId, p)}
          onScheduleAction={(action, p) => schedule.runAction(activeId, action, p)}
        />
      )}

      {card && (
        <PendingCard
          key={card.requestId}
          request={card}
          position={cards.length > 1 ? `1 of ${cards.length}` : undefined}
          // Folded to its one line when something that does hold the turn
          // needs the room.
          defaultOpen={!pending && !elicitation && !childPrompt}
          resolve={(action, edits) => commands.resolveCard(card.requestId, action, edits)}
        />
      )}

      {pending && (
        <PermissionPrompt
          ref={permissionRef}
          request={pending}
          onResolve={(outcome, optionId) =>
            commands.resolvePermission(pending.requestId, outcome, optionId)
          }
        />
      )}

      {elicitation && (
        <ElicitationPrompt
          // A fresh prompt per question, so one queued behind another does
          // not open on the first one's answers.
          key={elicitation.requestId}
          ref={questionRef}
          threadId={state.threadId}
          request={elicitation}
          onResolve={(action, value) =>
            commands.resolveElicitation(elicitation.requestId, action, value)
          }
        />
      )}

      {childPrompt && (
        <ChildPrompt
          // A fresh card per request, like the thread's own question.
          key={`${childPrompt.child.id}:${childPrompt.request.requestId}`}
          ref={childPromptRef}
          prompt={childPrompt}
          position={childPrompts.prompts.length > 1 ? `1 of ${childPrompts.prompts.length}` : undefined}
          onOpen={onOpenThread}
          onResolvePermission={childPrompts.resolvePermission}
          onResolveElicitation={childPrompts.resolveElicitation}
        />
      )}

      {editing && (
        <ScheduleDialog
          key={`schedule:${editing.id}`}
          initialText={editing.text}
          imageCount={editing.imageIds.length}
          schedule={editing.schedule}
          onClose={schedule.close}
          onSave={schedule.save}
        />
      )}
      <ThreadComposer
        key={activeId}
        activeId={activeId}
        meta={meta}
        harnesses={harnesses}
        commands={commands}
        harness={harness}
        recents={recents}
        schedule={schedule}
        store={store}
        workspace={workspace}
        dictate={dictate}
        onSendAndNewThread={onSendAndNewThread}
        mentionable={mentionable}
      />
    </>
  );
}

/**
 * The attached thread's composer, keyed per thread by the dock so its command
 * catalogue starts empty on a switch rather than showing the last thread's.
 */
function ThreadComposer({
  activeId,
  meta,
  harnesses,
  commands,
  harness,
  recents,
  schedule,
  store,
  workspace,
  dictate,
  onSendAndNewThread,
  mentionable,
}: {
  activeId: string | null;
  meta: ThreadMeta | undefined;
  harnesses: HarnessMeta[];
  commands: ThreadCommands;
  harness: ThreadHarness;
  recents: RecentSkills;
  schedule: ScheduleEditor;
  store: ComposerDrafts;
  workspace: ReturnType<typeof workspaceStatus>;
  dictate: boolean;
  onSendAndNewThread?: (preset: DraftPreset) => void;
  mentionable: ThreadMeta[];
}) {
  const catalogue = useComposerItems(commands.loadComposerItems);
  // Subscribed here rather than read from the app, so a keystroke rerenders
  // this composer and not the thread view, transcript and sidebar around it.
  const draft = useDraft(store.draftStore, activeId);
  const failed = useFailedSend(store.outbox, activeId);
  const waiting = useWaitingSend(store.outbox, activeId);
  const attachments = activeId ? store.attachments[activeId] : undefined;
  const mentions = activeId ? store.mentions[activeId] : undefined;
  const suggestion = useComposerSuggestion({
    threadId: activeId,
    empty: draft === "",
    staged: !!attachments?.length || !!mentions?.length,
    outbox: store.outbox,
  });
  // The one part of the thread view that draws usage (the context meter), so
  // the one that rerenders on a usage tick.
  const state = useThread(useThreadStore(), composerFields, shallow);
  // The thread's prompts as strings, so a streamed reply, which changes the
  // items but not what was asked, does not rerender the composer.
  const history = useThread(useThreadStore(), historyOf, sameHistory);
  const stashed = useStash(store.stashStore, activeId);
  const { stashDraft, unstash, dropStash } = store;
  const stash = useMemo(
    () =>
      activeId
        ? {
            entries: stashed,
            save: (textOnly?: boolean) => stashDraft(activeId, textOnly),
            take: (id: string) => unstash(activeId, id),
            drop: (id: string) => dropStash(activeId, id),
          }
        : undefined,
    [activeId, stashed, stashDraft, unstash, dropStash],
  );
  if (!state) return null;
  return (
    <Composer
      ref={recents.composerRef}
      draft={draft}
      onDraftChange={(text) => activeId && store.setDraft(activeId, text)}
      disabled={!composerWritable(state)}
      disabledPlaceholder={workspace.placeholder}
      busy={state.phase === "turn"}
      steers={harnessSteers(harnesses, state.harness)}
      onSend={commands.send}
      // The next thread takes this one's project and agent, as it is running
      // now rather than as it started.
      onSendAndNewThread={
        onSendAndNewThread &&
        (() =>
          onSendAndNewThread({
            projectId: meta?.projectId,
            // Absent is the whole project, which the draft takes as "".
            folderId: meta?.folderId ?? "",
            agent: {
              harness: state.harness,
              instance: meta?.providerInstance ?? "",
              model: state.model,
              effort: state.effort,
              serviceTier: state.serviceTier,
            },
          }))
      }
      onSchedule={(text) => activeId && schedule.openFromComposer(activeId, text)}
      onCancel={commands.cancel}
      attachments={attachments ?? []}
      onAttachFiles={(files) => activeId && store.attachFiles(activeId, files)}
      onRemoveAttachment={(key) => activeId && store.removeAttachment(activeId, key)}
      onRetryAttachment={(key) => activeId && store.retryUpload(activeId, key)}
      mentionable={mentionable}
      mentions={mentions}
      onAddMention={(m) => activeId && store.addMention(activeId, m)}
      onRemoveMention={(id) => activeId && store.removeMention(activeId, id)}
      onMentionsSent={() => activeId && store.clearMentions(activeId)}
      waiting={waiting}
      suggestion={suggestion ?? undefined}
      harnesses={harnesses}
      harness={state.harness}
      instance={meta?.providerInstance ?? ""}
      model={state.model}
      effort={state.effort}
      serviceTier={state.serviceTier}
      onSwitchModel={harness.switchModel}
      onSwitchEffort={harness.switchEffort}
      onSwitchServiceTier={harness.switchServiceTier}
      onSwitchAccount={(instance, model) =>
        void harness.switchAccount(instance, { model, confirm: true })
      }
      usage={state.usage}
      catalogue={catalogue}
      onRunClientAction={commands.runClientComposerAction}
      onRunComposerAction={commands.runComposerAction}
      onCommandUsed={recents.noteUsed}
      dictation={dictate && activeId ? { thread: activeId } : undefined}
      history={history}
      stash={stash}
      failure={
        failed && {
          reason: failed.reason,
          // A message whose file did not upload never went: retrying it as it
          // stands would send it without the file. The file's own retry, on
          // its chip, is the way back.
          onRetry: failed.cannotRetry ? undefined : () => commands.retry(failed),
          onDismiss: () => store.outbox.dismiss(failed.commandId),
        }
      }
    />
  );
}

const titleOf = (state: ThreadState | null) => state?.title;
const NO_HISTORY: string[] = [];
const historyOf = (state: ThreadState | null) => (state ? promptHistory(state.items, state.turns) : NO_HISTORY);
const composerWritable = (state: Pick<ThreadState, "closed" | "phase"> | null) =>
  !!state && !state.closed && phaseTakesMessages(state.phase);
const harnessOf = (state: ThreadState | null) => state?.harness;

// What the dock draws. Not jobs: the status bar selects those itself, so a job's
// progress rerenders the bar and not the prompts and composer beside it.
// Null with no thread: the store lets go of the state the moment a thread is
// left, and the subscribers hear of it before the app has unmounted them.
function dockFields(s: ThreadState | null) {
  return (
    s && {
      threadId: s.threadId,
      pendingPermissions: s.pendingPermissions,
      pendingElicitations: s.pendingElicitations,
      scheduledPrompts: s.scheduledPrompts,
      phase: s.phase,
      closed: s.closed,
    }
  );
}

function composerFields(s: ThreadState | null) {
  return (
    s && {
      closed: s.closed,
      phase: s.phase,
      harness: s.harness,
      model: s.model,
      effort: s.effort,
      serviceTier: s.serviceTier,
      usage: s.usage,
    }
  );
}
