import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  GitBranchIcon,
  HatGlassesIcon,
  PencilIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { memo, useRef, useState } from "react";

import { HarnessBadge } from "~/components/HarnessBadge";
import { RollupChips } from "~/components/RollupChips";
import { TitleEditor } from "~/components/TitleEditor";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "~/components/ui/context-menu";
import { KbdChord } from "~/components/ui/kbd";
import { fmtAgo } from "~/lib/format";
import type { CommandId } from "~/lib/keybindings";
import { cn } from "~/lib/utils";
import type { ThreadMeta } from "~/protocol";
import { phaseTakesMessages, rowStatus, unread, type RowStatus } from "~/threadStatus";
import { useFileDrop } from "~/useFileDrop";
import { useShortcut } from "~/useShortcuts";
import { useNow } from "~/useNow";

import { DragHandle, PinControl, RowControl } from "./RowControls";
import type { RowWork } from "./rowWork";
import type { RowDrag } from "./SortableRows";
import { ThreadHoverCard } from "./ThreadHoverCard";

/** The title line: the title, whatever the thread is doing, and when. */
function TitleLine({
  s,
  bold,
  reordering,
  jumpHint,
}: {
  s: ThreadMeta;
  /** Something here nobody has read: the title steps up, with the badge when
      it is new and on its own when it is only unread. */
  bold: boolean;
  /** The row's controls are put away in reorder mode, so the line keeps its
      full width. */
  reordering: boolean;
  jumpHint: CommandId | undefined;
}) {
  const jump = useShortcut(jumpHint);
  const now = useNow();
  return (
    <span
      className={cn(
        "flex items-center gap-1.5",
        // Room for whichever controls are showing. Without a mouse nothing
        // waits for hover: a narrow row shows only the X, so the line leaves
        // it 32px; a wide one (an iPad, a phone on its side) shows the pin
        // and the pencil too, and the line clears all three boxes, because a
        // finger cannot aim at a glyph and the pencil's box would otherwise
        // sit on the end of the title.
        //
        // With a mouse the controls only exist on hover, so the line runs
        // full width until then — but it has to yield when they arrive. The
        // fading timestamp alone covers one control; the pin would sit on
        // top of the title, so the hovered line yields as well. Hover also
        // brings the rename pencil, one control-width further left, so the
        // hovered line yields to the pencil's glyph (pr-18) rather than the
        // trio's full 96px box: a pointer lands where it is aimed, and
        // reserving the whole box leaves a canyon between the truncated
        // title and the X. Below md there is no pin or pencil, so hover only
        // makes room for the X. Deliberately not transitioned: an animated
        // padding hands the pin ~150ms sitting on the title. The line yields
        // first, then the controls fade in.
        reordering
          ? null
          : "not-mouse:pr-8 not-mouse:md:pr-22 max-md:mouse:group-hover:pr-8 max-md:mouse:group-focus-within:pr-8 md:mouse:group-hover:pr-18 md:mouse:group-focus-within:pr-18",
      )}
    >
      <span className={cn("min-w-0 truncate text-[13px]", bold && "font-semibold")}>
        {s.title || "Untitled"}
      </span>
      {!!s.scheduledCount && (
        <span
          className="shrink-0 text-xs text-muted-foreground"
          title={`${s.scheduledCount} scheduled messages`}
          aria-label={`${s.scheduledCount} scheduled messages`}
        >
          ◷ {s.scheduledCount}
        </span>
      )}
      {/* Gives way wherever the trio covers its corner: always, on a wide
          touch screen, and on hover with a mouse. Beside the X alone it has
          room to stay. */}
      <span className="text-muted-foreground ml-auto shrink-0 font-mono text-[10px] transition-opacity not-mouse:md:opacity-0 md:mouse:group-hover:opacity-0 md:mouse:group-focus-within:opacity-0">
        {/* While ⌘ is held the timestamp's corner says which digit opens the
            row instead. Chips a size down, so the line keeps its height. */}
        {jump ? (
          <KbdChord
            shortcut={jump.shortcut}
            platform={jump.platform}
            className="[&_kbd]:h-4 [&_kbd]:min-w-4 [&_kbd]:text-[10px]"
          />
        ) : (
          fmtAgo(s.updatedAt, now)
        )}
      </span>
    </span>
  );
}

type Badge = "new" | "failed";

const BADGE_LABEL: Record<Badge, string> = {
  new: "New since you last looked",
  failed: "Workspace failed",
};

/** The one loud thing a row can carry. Lowercase on purpose: it is a tag, not
    a heading. */
function StatusBadge({ badge }: { badge: Badge }) {
  return (
    <span
      role="status"
      aria-label={BADGE_LABEL[badge]}
      className={cn(
        "rounded-full px-1.5 font-sans text-[10px] leading-[15px] font-semibold whitespace-nowrap",
        // Dark mode's accents are light, so the 10px label goes dark on them
        // to stay readable.
        badge === "new" ? "bg-primary text-primary-foreground" : "bg-destructive text-white",
        "dark:text-background",
      )}
    >
      {badge}
    </span>
  );
}

/** The line under the title: where the thread works, and on what. */
function DetailLine({
  s,
  work,
  badge,
  showProject,
  projectName,
  accentOf,
}: {
  s: ThreadMeta;
  work: RowWork;
  badge: Badge | null;
  showProject: boolean;
  projectName: (id?: string) => string | undefined;
  accentOf: (harness: string) => string | undefined;
}) {
  return (
    <span className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1 font-mono text-[10px]">
      {/* Under a group header the project is already named a few
         pixels up, so the line gives the space to the branch —
         the thing that actually tells two threads in one project
         apart. Ungrouped, the project comes back: there is no
         header then, and the row is the only thing that says it. */}
      {!s.projectId ? (
        // An assistant chat: no project or checkout worth naming, just what
        // kind of chat it is.
        <>
          {s.private ? (
            <HatGlassesIcon aria-hidden className="size-3 shrink-0" />
          ) : (
            <SparklesIcon aria-hidden className="size-3 shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate">{s.private ? "Private" : "Assistant"}</span>
        </>
      ) : showProject ? (
        <>
          <FolderIcon aria-hidden className="size-3 shrink-0" />
          {/* With a branch alongside it the project keeps its natural
             width up to half the line and the branch takes what is
             left, so a long branch can no longer shrink a short
             project name to a letter and an ellipsis. With no branch
             there is nothing to share with, and the cap would only
             truncate a name that fits. */}
          <span className={cn("truncate", s.branch ? "max-w-[50%] shrink-0" : "min-w-0")}>
            {projectName(s.projectId) ?? s.cwd.split("/").slice(-2).join("/")}
          </span>
          {s.branch && (
            <>
              <GitBranchIcon aria-hidden className="ml-1 size-3 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{s.branch}</span>
            </>
          )}
        </>
      ) : s.branch ? (
        <>
          <GitBranchIcon aria-hidden className="size-3 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{s.branch}</span>
        </>
      ) : (
        // No branch to show and no project to repeat: the checkout
        // is the only thing left that distinguishes the row.
        <>
          <FolderIcon aria-hidden className="size-3 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{s.cwd.split("/").slice(-2).join("/")}</span>
        </>
      )}
      {/* The row's status column: always the right edge of this line, so
         it lines up down the list, and well clear of the pin on the line
         above. */}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1.5">
        {/* The thread's work and everything it delegated, worst first. */}
        <RollupChips rollup={work.rollup} />
        {badge && <StatusBadge badge={badge} />}
        <span className="relative flex">
          <HarnessBadge harness={s.harness} accent={accentOf(s.harness)} className="size-3.5" />
          {/* Busy is something you can find if you look for it, and
             nothing more: a thin ring turning round the harness's own
             mark, no colour of its own to compete with the badge. It
             turns for the thread's own turn, its subagents, or a thread
             it delegated busy by the same rule; never for a shell or a
             monitor, which run beside a thread that is done. */}
          {work.ring && (
            <span
              role="status"
              aria-label="Working"
              className="border-muted-foreground/25 border-t-muted-foreground pointer-events-none absolute -inset-[3px] animate-spin rounded-full border-[1.5px] [animation-duration:1.6s] motion-reduce:animate-none"
            />
          )}
        </span>
      </span>
    </span>
  );
}

/**
 * The pencil that turns the title into a field. From md up only, and with a
 * mouse on hover like the X: a phone row has no room for a third always-visible
 * control without costing the title too much, so a phone reaches rename
 * through the long-press menu, or the pencil in the thread header. A wide
 * touch screen has the room, so there it shows.
 */
function RenameControl({ s, onRename }: { s: ThreadMeta; onRename: () => void }) {
  return (
    <RowControl
      label={`Rename thread ${s.title || "Untitled"}`}
      tooltip="Rename thread"
      onClick={onRename}
      // Left of the pin, and like it grown only in height on touch.
      className="text-muted-foreground hover:text-foreground focus-visible:text-foreground right-16 hidden [--hit-w:0px] md:inline-flex"
    >
      <PencilIcon className="size-3.5" />
    </RowControl>
  );
}

function DeleteControl({ s, onDelete }: { s: ThreadMeta; onDelete: (s: ThreadMeta) => void }) {
  return (
    <RowControl
      label={`Delete thread ${s.title || "Untitled"}`}
      tooltip="Delete thread"
      onClick={() => onDelete(s)}
      // Aligned to the provider logo's column below it: the logo (14px,
      // full-bleed) is centred 17px from the row's edge, and right-px puts
      // the 32px square, and the glyph centred in it, on that same line.
      // From md up the pin sits flush against it, so there the touch hit
      // area grows only in height. It rests at the row's own colour, not
      // muted like the pin and pencil: on a phone it is always showing and
      // the only control the row has.
      className="hover:text-destructive focus-visible:text-destructive right-px md:[--hit-w:0px]"
    >
      <XIcon className="size-3.5" />
    </RowControl>
  );
}

// The row carries its actions as overlaid buttons rather than click handlers
// on the container — a button cannot legally nest inside another button. The
// delete X and the pin beside it overlay the timestamp's corner instead of
// owning a column of their own, so an un-hovered row has no phantom right
// margin; wherever the pin is showing (on hover with a mouse, always on a
// wide touch screen) the timestamp yields.
//
// Memoised: App re-renders on every frame the server sends and every key the
// composer takes, and a list of rows re-rendering for each is the bulk of that
// cost. Every prop is either the row's own data or a callback that keeps its
// identity, so a row renders again only when something about it changed.
export const ThreadRow = memo(function ThreadRow({
  s,
  showProject,
  active,
  reading,
  childActive = false,
  work,
  kidsOpen,
  onToggleKids,
  leaving,
  going,
  reordering,
  drag,
  accentOf,
  projectName,
  onSelect,
  onSetPinned,
  onSetUnread,
  onRename,
  onCopyLink,
  onDelete,
  onDropFiles,
  jumpHint,
}: {
  s: ThreadMeta;
  showProject: boolean;
  active: boolean;
  /** Active and in front of the user, not behind a phone's drawer: nothing
      here is news. */
  reading: boolean;
  /** The open thread is one this thread delegated, which has no row of its
      own: this row stands for it. */
  childActive?: boolean;
  /** The work under this thread: chips, ring, and the children its
      disclosure lists. */
  work: RowWork;
  /** The children disclosure is open. */
  kidsOpen: boolean;
  onToggleKids: (threadId: string) => void;
  /** Already out of the list, and folding away. */
  leaving: boolean;
  /** Being deleted, and still in the list. */
  going: boolean;
  /** The list is in reorder mode: a grip instead of the controls, and a tap
      that opens nothing — the row is something to move, not to open. */
  reordering: boolean;
  /** How the row is dragged; absent while the list is held still. */
  drag: RowDrag | undefined;
  accentOf: (harness: string) => string | undefined;
  projectName: (id?: string) => string | undefined;
  onSelect: (id: string) => void;
  onSetPinned: (threadId: string, pinned: boolean) => void;
  onSetUnread: (threadId: string, unread: boolean) => void;
  onRename: (threadId: string, title: string) => void;
  onCopyLink: (threadId: string) => void;
  onDelete: (s: ThreadMeta) => void;
  /** Files dropped on the row, for its thread's composer. Never empty. */
  onDropFiles: (threadId: string, files: File[]) => void;
  /** The ⌘1–9 command that opens this row, shown while the modifier is held. */
  jumpHint?: CommandId;
}) {
  const [renaming, setRenaming] = useState(false);
  // Picking Rename from the context menu closes it, and a closing menu hands
  // focus back to wherever it came from, which would blur the field it just
  // opened. This says the close is ours, so the menu leaves focus alone.
  const renameChosen = useRef(false);
  const own = rowStatus(s);
  // A thread whose turn ended while work under it still runs (a subagent, a
  // thread it delegated) is not done: it reads as working until the last of
  // them stops. Anything it has to say (waiting on you, a failure, a done the
  // server raised past children made for an earlier request) says so whatever
  // the children are doing.
  const status: RowStatus = work.ring && (own === "quiet" || own === "unread") ? "busy" : own;
  // The row being read has nothing new to announce. Open behind a phone's
  // drawer it is not being read, so it announces like any other.
  const badge: Badge | null = status === "failed" ? "failed" : status === "new" && !reading ? "new" : null;
  const selected = active || childActive;
  // Anything here nobody has read earns a heavier title: with the badge when
  // it is new, alone when it is only unread (a loop's tick, a progress note).
  const bold = !reading && (status === "new" || status === "unread");
  // Only a row with something to look at is at full strength: a badge, an
  // unread title, or work under it that waits on the user or failed.
  // Everything else — read, idle, or busy with work nobody has to watch —
  // recedes, so those stand out by contrast.
  const loud = badge !== null || bold || work.rollup.needsYou > 0 || work.rollup.failed > 0;
  const recede = !selected && !loud;
  // The caret, while there are children worth listing. In reorder mode the
  // grip has the left edge.
  const caret = work.kids.length > 0 && !reordering;
  // Files dragged from the OS, never a row: a reorder is pointer events, and
  // the drop handlers answer only a drag that carries files. A thread whose
  // composer would refuse them refuses them here too, and so does a row in
  // reorder mode. A row on its way out takes no events at all.
  const drop = useFileDrop(
    (files) => onDropFiles(s.id, files),
    !reordering && phaseTakesMessages(s.phase),
  );
  return (
    // The row leaves from wherever it stands: it fades and slides out
    // while its own height folds shut under it, so the rows below close
    // the gap in the same motion instead of snapping up. The height is
    // the `1fr`→`0fr` grid track, which is the one way to transition to
    // a content-sized height the row never had to declare.
    <div
      inert={leaving}
      className={cn(
        "grid transition-[grid-template-rows,opacity,transform,margin] duration-[260ms] ease-out motion-reduce:transition-none",
        leaving
          ? "mb-0 grid-rows-[0fr] -translate-x-2 scale-[0.98] opacity-0"
          : "mb-0.5 grid-rows-[1fr]",
      )}
    >
      {/* Right-click (long-press, on touch) for the row's quiet
         actions: rename and pin, which on a phone have no control of
         their own, and read-state. */}
      {/* Not modal: a modal menu traps focus until it has finished
         closing, so the rename field it opens would have its focus pulled
         back and lose it. It has to take focus inside the tap itself, too,
         or iOS will not raise the keyboard for it. */}
      <ContextMenu modal={false}>
        {/* While renaming, a right-click in the field is the browser's
           own menu: cut, copy, paste. */}
        {/* In reorder mode the long-press belongs to nobody: the grip is
           the gesture, and a menu rising mid-drag would steal it. */}
        <ContextMenuTrigger asChild disabled={renaming || reordering}>
          <div
            className={cn(
              // min-w-0: a grid item's automatic minimum size is its
              // min-content width, and a `truncate`d line is `nowrap` — so
              // its min-content is the whole untruncated string. Left at
              // `auto` the row grows to fit the longest title and is clipped
              // by the scroller instead of ever reaching the ellipsis.
              "group relative min-w-0 rounded-lg transition-colors",
              leaving && "overflow-hidden",
              selected
                ? "bg-sidebar-accent text-sidebar-accent-foreground"
                : "hover:bg-sidebar-accent/60",
              // Receded rows come back to full strength under the pointer
              // (or focus), so dimming never costs legibility at the moment
              // of use.
              recede && "opacity-60 hover:opacity-100 focus-within:opacity-100",
              // Already on its way out: it shows what it is doing (the busy
              // ring below) but no longer takes clicks.
              going && "pointer-events-none opacity-60",
              // Last, so a receded row comes up to full strength under the
              // drag the way it does under the pointer.
              drop.dragging && "bg-primary/10 ring-primary opacity-100 ring-2 ring-inset",
            )}
            {...drop.handlers}
          >
            {renaming ? (
              // The same box as the button below, so the row keeps its
              // shape: the title line becomes the field, the detail line
              // stays put. The row's controls step aside while it is open
              // and the field takes the full width.
              <div className="min-w-0 px-2.5 py-2">
                <span className="flex">
                  <TitleEditor
                    title={s.title}
                    label="Thread title"
                    onSave={(title) => onRename(s.id, title)}
                    onDone={() => setRenaming(false)}
                    // A touch screen's fields are always 16px (index.css),
                    // which a 20px field would crop; only a fine pointer
                    // gets the tighter one.
                    className="-mx-1 h-6 flex-1 md:not-pointer-coarse:h-5"
                  />
                </span>
                <DetailLine
                  s={s}
                  work={work}
                  badge={badge}
                  showProject={showProject}
                  projectName={projectName}
                  accentOf={accentOf}
                />
              </div>
            ) : (
              <>
                {/* A mouse resting on the row previews the thread; in reorder
                    mode the row is something to move, so it previews nothing. */}
                <ThreadHoverCard
                  s={s}
                  isNew={badge === "new"}
                  projectName={projectName}
                  accentOf={accentOf}
                  disabled={reordering}
                >
                  <button
                    type="button"
                    onClick={reordering ? undefined : () => onSelect(s.id)}
                    // A mouse or pen drags the row itself; a finger only ever
                    // drags by the handle, so a scroll is never a drag.
                    onPointerDown={drag && ((e) => drag.onRowPointerDown(e, s.id))}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "focus-visible:ring-ring block w-full min-w-0 cursor-pointer rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2",
                      // The grip's column, in reorder mode only.
                      reordering && "cursor-default pl-11",
                      // The caret's column, on a row that has one.
                      caret && "pl-6 not-mouse:pl-8",
                    )}
                  >
                    {/* Two matched lines: text on the left, a small mark on the
                        right — timestamp above, provider logo below. */}
                    <TitleLine
                      s={s}
                      bold={bold}
                      reordering={reordering}
                      jumpHint={jumpHint}
                    />
                    <DetailLine
                      s={s}
                      work={work}
                      badge={badge}
                      showProject={showProject}
                      projectName={projectName}
                      accentOf={accentOf}
                    />
                  </button>
                </ThreadHoverCard>

                {caret && (
                  // Down the row's left edge, its full height. On touch it
                  // draws 32px wide and takes taps 44px wide, the extra
                  // split between the row's edge and the title's first glyph.
                  <button
                    type="button"
                    onClick={() => onToggleKids(s.id)}
                    aria-expanded={kidsOpen}
                    aria-label={`Delegated threads of ${s.title || "Untitled"}`}
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring hit-44 absolute inset-y-0 left-0 flex w-6 cursor-pointer [--hit-h:0px] items-center justify-center rounded-l-lg outline-none focus-visible:ring-2 not-mouse:w-8"
                  >
                    {kidsOpen ? (
                      <ChevronDownIcon aria-hidden className="size-3.5" />
                    ) : (
                      <ChevronRightIcon aria-hidden className="size-3.5" />
                    )}
                  </button>
                )}
                {reordering ? (
                  <DragHandle label={`thread ${s.title || "Untitled"}`} id={s.id} drag={drag} />
                ) : (
                  <>
                    <RenameControl s={s} onRename={() => setRenaming(true)} />
                    {/* One control-width left of the X. The rail's squares
                        touch, so on touch its hit area grows only in height:
                        any wider and it would take taps meant for the X or
                        the pencil. */}
                    <PinControl
                      label={`thread ${s.title || "Untitled"}`}
                      pinned={!!s.pinned}
                      onToggle={() => onSetPinned(s.id, !s.pinned)}
                      className="right-8 [--hit-w:0px]"
                    />

                    <DeleteControl s={s} onDelete={onDelete} />
                  </>
                )}
              </>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(e) => {
            if (!renameChosen.current) return;
            renameChosen.current = false;
            e.preventDefault();
          }}
        >
          <ContextMenuItem
            onSelect={() => {
              renameChosen.current = true;
              setRenaming(true);
            }}
          >
            Rename
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onSetPinned(s.id, !s.pinned)}>
            {s.pinned ? "Unpin" : "Pin"}
          </ContextMenuItem>
          {unread(s) ? (
            <ContextMenuItem onSelect={() => onSetUnread(s.id, false)}>Mark read</ContextMenuItem>
          ) : (
            // A thread whose log is empty has nothing to be unread about.
            <ContextMenuItem disabled={s.headSeq === 0} onSelect={() => onSetUnread(s.id, true)}>
              Mark unread
            </ContextMenuItem>
          )}
          <ContextMenuItem onSelect={() => onCopyLink(s.id)}>Copy link</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
});
