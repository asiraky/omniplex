import { useCallback, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import type { ChildPromptControls } from "~/app/useChildPrompts";
import type { PanelControls } from "~/app/usePanel";
import type { Client } from "~/client";
import { ChunkFallback } from "~/components/ChunkFallback";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "~/components/ui/sheet";
import { chunk } from "~/lib/chunk";
import { copyText } from "~/lib/clipboard";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import type { WorkNode } from "~/lib/work";
import type { ScheduledPrompt } from "~/protocol";
import type { ThreadTree } from "~/threadTree";
import { useChunk, useIdlePrefetch } from "~/useChunk";
import { useIsDesktop } from "~/useMediaQuery";

import type { ScheduleAction, WorkActions } from "./actions";
import { SheetHead } from "./SheetHead";
import { WorkNewsSource } from "./workNews";

// The Work view stays out of the first load: it shows only in the panel's Work
// tab or the phone's sheet, never on first paint. It is fetched once the page
// is idle, so a first open rarely waits.
const surfaceChunk = chunk(() => import("./WorkSurface").then((m) => m.WorkSurface));

const failed = (what: string) => (e: unknown) =>
  toast.error(what, { description: e instanceof Error ? e.message : String(e) });

/**
 * The Work view where the thread view has it: in the side panel's Work tab
 * (which hands over a slot for it) from 768px up, and in a bottom sheet over
 * the composer below that. It lives here, not in the panel, because what it
 * does (answer an approval, go to the question above the composer, find a
 * call in the transcript) is what this view holds.
 */
export function ThreadWork({
  threadId,
  tree,
  lastViewedSeq,
  panel,
  clientRef,
  schedulesDisabled,
  onEditSchedule,
  onScheduleAction,
  resolvePermissionIn,
  focusQuestion,
  childPrompts,
  onOpenThread,
  showInChat,
}: {
  threadId: string;
  tree: ThreadTree;
  lastViewedSeq: number;
  panel: PanelControls;
  clientRef: RefObject<Client | null>;
  /** Schedules cannot be acted on: the thread is closed or its workspace busy. */
  schedulesDisabled?: boolean;
  onEditSchedule: (p: ScheduledPrompt) => void;
  onScheduleAction: (action: ScheduleAction, p: ScheduledPrompt) => Promise<void>;
  resolvePermissionIn: (threadId: string, requestId: string, outcome: string, optionId: string) => void;
  focusQuestion: () => void;
  childPrompts: ChildPromptControls;
  onOpenThread: (id: string) => void;
  /** Scrolls the transcript to what started a piece of work. */
  showInChat: (node: WorkNode) => void;
}) {
  const desktop = useIsDesktop();
  const { workSlot, workSheet, closeWorkSheet, workFocus, workFocusTaken } = panel;
  const [full, setFull] = useState(false);
  useIdlePrefetch(surfaceChunk);
  const { loaded: WorkSurface, ...load } = useChunk(surfaceChunk, !!workSlot || workSheet);

  const actions = useMemo<WorkActions>(() => {
    const client = () => {
      const c = clientRef.current;
      if (!c) throw new Error("Not connected.");
      return c;
    };
    return {
      command: (name, args) => {
        try {
          return client().command(name, args);
        } catch (e) {
          return Promise.reject(e);
        }
      },
      openThread: (id) => {
        closeWorkSheet();
        onOpenThread(id);
      },
      interruptChild: (id) => {
        Promise.resolve()
          .then(() => client().interruptChild(id))
          .catch(failed("Could not interrupt it"));
      },
      closeChild: (id) => {
        Promise.resolve()
          .then(() => client().closeChild(id))
          .catch(failed("Could not close it"));
      },
      resolvePermission: resolvePermissionIn,
      answerQuestion: () => {
        closeWorkSheet();
        focusQuestion();
      },
      childPrompts,
      showInChat,
      editSchedule: (p) => {
        // The editor opens where the sheet is.
        closeWorkSheet();
        onEditSchedule(p);
      },
      runSchedule: onScheduleAction,
      copy: (text, what) => {
        copyText(text).then(() => toast.success(`${what} copied`), failed("Could not copy"));
      },
    };
  }, [
    clientRef,
    closeWorkSheet,
    onOpenThread,
    resolvePermissionIn,
    focusQuestion,
    childPrompts,
    showInChat,
    onEditSchedule,
    onScheduleAction,
  ]);

  const onFullScreen = useCallback((f: boolean) => setFull(f), []);

  const surface = (phone: boolean, onClose?: () => void) =>
    WorkSurface ? (
      <WorkSurface
        threadId={threadId}
        tree={tree}
        lastViewedSeq={lastViewedSeq}
        actions={actions}
        schedulesDisabled={schedulesDisabled}
        phone={phone}
        focus={workFocus}
        onFocusTaken={workFocusTaken}
        onClose={onClose}
        onFullScreen={phone ? onFullScreen : undefined}
      />
    ) : (
      // The sheet's own X belongs to the Work view, so its head stands in
      // while that loads: a dropped fetch on 4G must still leave a way out.
      <>
        {onClose && <SheetHead onClose={onClose} />}
        <ChunkFallback {...load} className="flex-1 text-sm" />
      </>
    );

  return (
    <>
      {/* The phone header's "N new" (no bar, nothing running). */}
      {!desktop && <WorkNewsSource threadId={threadId} tree={tree} lastViewedSeq={lastViewedSeq} />}
      {workSlot && !(workSheet && !desktop) && createPortal(surface(!desktop), workSlot)}
      {!desktop && (
        <Sheet open={workSheet} onOpenChange={(o) => !o && closeWorkSheet()}>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className={cn(
              "gap-0 overflow-hidden",
              full
                ? "h-dvh rounded-none pt-[env(safe-area-inset-top)]"
                : // Full height less a sliver under the status bar, so
                  // it still reads as a sheet over the thread; fixed, not sized
                  // to its content, so the list does not jump as rows come and go.
                  "h-[calc(100dvh-env(safe-area-inset-top)-12px)] rounded-t-[18px] pb-[env(safe-area-inset-bottom)]",
            )}
          >
            <SheetTitle className="sr-only">Work</SheetTitle>
            <SheetDescription className="sr-only">What this thread and the threads under it are doing.</SheetDescription>
            {surface(true, closeWorkSheet)}
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}
