import {
  ActivityIcon,
  BlocksIcon,
  BotIcon,
  FolderPlusIcon,
  HatGlassesIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  PanelLeftIcon,
  SparklesIcon,
  SquarePenIcon,
  SquareTerminalIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { KEYBINDINGS_PASS } from "~/app/useKeybindings";
import type { ProjectView } from "~/app/useProjectView";
import { caughtUp, type Seen } from "~/app/useReadState";
import type { ConnectionStatus } from "~/client";
import {
  DeleteThreadDialog,
  useDeleteThread,
} from "~/components/DeleteThreadDialog";
import { IconButton } from "~/components/IconButton";
import { ThreadFilter } from "~/components/ThreadFilter";
import { StatusDot } from "~/components/StatusDot";
import { ThemeToggle } from "~/components/ThemeToggle";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { KbdChord } from "~/components/ui/kbd";
import { Separator } from "~/components/ui/separator";
import { Sheet, SheetContent, SheetTitle } from "~/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import type { AgentTab } from "~/lib/agentNav";
import { jumpCommand, type CommandId } from "~/lib/keybindings";
import { isTitleEditor } from "~/lib/threadTitle";
import { cn } from "~/lib/utils";
import { newCount } from "~/threadStatus";
import type { Agent, Project, ThreadMeta } from "~/protocol";
import {
  AGENTS_KEY,
  sectionRows,
  sidebarSections,
  type PinnedRow,
  type SidebarSection,
} from "~/sidebarOrder";
import { rowMarks, sidebarThreads, threadTree } from "~/threadTree";
import { useIsDesktop } from "~/useMediaQuery";
import { useShortcut, useShowShortcuts } from "~/useShortcuts";
import { Wordmark } from "./Logo";
import { AgentRow, type AgentAction } from "./sidebar/AgentRow";
import { ChildRows } from "./sidebar/ChildRows";
import { ProjectGroup } from "./sidebar/ProjectGroup";
import { SortableRows, type RowDrag } from "./sidebar/SortableRows";
import { NO_ROW_WORK, useRowWork } from "./sidebar/rowWork";
import { ThreadRow } from "./sidebar/ThreadRow";
import { useStoredKeys, withKey } from "./sidebar/useStoredKeys";

// How long a row takes to fold away once it has left the list. Kept in step
// with the duration on the row itself.
const EXIT_MS = 260;

const WIDTH_KEY = "omniplex.sidebarWidth";
const MIN_WIDTH = 208;
const MAX_WIDTH = 480;
const DEFAULT_WIDTH = 288;

// The footer's touch target: 44px tall on a coarse pointer, and never wider
// than the box (0px means the box's own width), so neighbours that touch at
// the sidebar's narrowest still never share a thumb.
const FOOTER_HIT = "hit-44 relative [--hit-w:0px]";
// Muted ink for every footer control but the dot, which has its own colour,
// and an open terminal, which is lit.
const FOOTER_INK = "text-muted-foreground hover:text-foreground";
const FOOTER_CONTROL = `${FOOTER_HIT} ${FOOTER_INK}`;

interface SidebarProps {
  threads: ThreadMeta[];
  activeId: string | null;
  status: ConnectionStatus;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string) => void;
  /** New thread, pressed: opens the "New thread in…" step. */
  onNewThreadIn: () => void;
  /** New thread, shift-clicked: a draft in the active thread's project, no questions. */
  onNew: () => void;
  /** A chat outside any project; shift-clicked, a private one. */
  onNewAssistant: (isPrivate: boolean) => void;
  /** Opens the command palette, which doubles as thread search. */
  onOpenPalette: () => void;
  /**
   * The filter, the folds and the grouping, held by App so the thread
   * shortcuts walk the order this list shows.
   */
  projectView: ProjectView;
  /** ⌘ is held: the first nine rows show the digit that opens them. */
  showJumpHints: boolean;
  /**
   * removeWorktree is the user's answer to the dialog's checkbox, never
   * inferred. The promise, if one is returned, only says the request was
   * accepted — the delete is finished when the thread leaves `threads`.
   */
  onDelete: (id: string, removeWorktree: boolean) => void | Promise<unknown>;
  /** Opens the "how to reach this server" panel. */
  onShowAccess: () => void;
  /** Opens the account-level Usage page: cost history, tokens, limits. */
  onShowUsage: () => void;
  /** Opens the Skills page: what the harnesses can run, with or without a thread. */
  onShowSkills: () => void;
  /** Opens settings: your defaults, providers and their sign-ins, each project. */
  onShowSettings: () => void;
  /** The box terminal has the main pane: its row is the active one, no thread's is. */
  terminalOpen: boolean;
  /** Opens the box terminal in the main pane. */
  onOpenTerminal: () => void;
  // Supplied by the server via the adapter; the sidebar knows no harness names.
  accentOf: (harness: string) => string | undefined;
  /**
   * The project registry, in the server's order. The sidebar groups by it and
   * filters by it, so unlike projectName it needs the list itself.
   */
  projects: Project[];
  projectName: (id?: string) => string | undefined;
  /** The project's own checkout, which is never a worktree omniplex may remove. */
  projectFolders: (id?: string) => string[];
  /**
   * Pins a thread to the top of the list, or unpins it. `threads` must show
   * the change at once, the way it does a reorder.
   */
  onSetPinned: (threadId: string, pinned: boolean) => void;
  /** Opens the new project dialog, which App owns. */
  onNewProject: () => void;
  /** Flips the unread flag by hand — the row's "come back to this" action. */
  onSetUnread: (threadId: string, unread: boolean) => void;
  /** Gives a thread the title the user typed. */
  onRename: (threadId: string, title: string) => void;
  /** Copies the thread's /thread/<id> link. */
  onCopyLink: (threadId: string) => void;
  /**
   * Files dragged from the OS and dropped on a thread's row: they go on that
   * thread's composer, and the thread opens. Never called with none.
   */
  onDropFiles: (threadId: string, files: File[]) => void;
  /**
   * Whether Back on a phone closes the drawer. With nothing selected the
   * drawer is the landing screen and there is nothing behind it, so Back has
   * to leave it alone and do whatever Back did before.
   */
  backDismiss: boolean;
  /**
   * Moves a thread to a new place in the user's order. `threads` must already
   * be in that order, and must show the move at once: the row the user just
   * dropped stays where it landed rather than waiting for the server.
   */
  onReorder: (threadId: string, position: number) => void;
  /** Pins an agent into Pinned, among the threads, or unpins it; at once, as onSetPinned. */
  onSetAgentPinned: (agentId: string, pinned: boolean) => void;
  /** Moves an agent in the user's order, which threads share; at once, as onReorder. */
  onReorderAgent: (agentId: string, position: number) => void;
  /** The live agents. Their threads are in `threads` and listed under them, never as rows. */
  agents: Agent[];
  /** The agent whose page or live thread is on screen: its row is the active one. */
  activeAgentId: string | null;
  /** Something is over the main pane — a phone's drawer (this list), Settings,
      or the thread's panel — so the open thread is not being read. */
  covered: boolean;
  /** The last read this page reported, ahead of the server's cursor while the
      report is in flight. */
  seen: Seen | null;
  /** An agent's page has the main pane: no thread's row is the active one. */
  pageOpen: boolean;
  /** A tap on an agent: its live thread, or its page when it has none. */
  onOpenAgentRow: (agent: Agent) => void;
  onOpenAgent: (agentId: string, tab?: AgentTab) => void;
  /** Restart or New thread, from an agent row's menu; App holds the dialogs. */
  onAgentAction: (agent: Agent, action: AgentAction) => void;
  /** The New agent page, in this project when one is given. */
  onNewAgent: (projectId?: string) => void;
}

/**
 * Everything the delete takes: the confirmation, the wait, and the row's exit.
 *
 * It lives above the sidebar's two shapes rather than inside the list, because
 * the list does not outlive either of them. The mobile sheet closes when a
 * thread is selected — which deleting a row does — and crossing the `md`
 * breakpoint swaps the sheet for the docked panel outright. Both unmount the
 * list, and a delete held in there would lose its dialog, its ordering and its
 * animation mid-flight.
 */
function useDeleteFlow({
  threads,
  onDelete,
  projectFolders,
}: Pick<SidebarProps, "threads" | "onDelete" | "projectFolders">) {
  // Two pieces of state, and both are about the *list* — the confirmation, the
  // guards and the wait all live in useDeleteThread, which the transcript's
  // "this landed" prompt opens too.
  //
  // `frozen` pins the list to the order it had when Delete was pressed. The
  //   sort is a stable created-at anchor now, so activity can no longer move
  //   the row — but the list can still change shape mid-delete (a thread
  //   created from a paired device), and the departing row's neighbours must
  //   hold still under the animation.
  // `exiting` keeps the row on screen, in its own place, for one last
  //   animation after it has already left the list.
  const [frozen, setFrozen] = useState<string[] | null>(null);
  const [exiting, setExiting] = useState<ThreadMeta | null>(null);

  const thread = useDeleteThread({
    threads,
    onDelete,
    projectFolders,
    onStart: () => {
      setFrozen(threads.map((s) => s.id));
      setExiting(null);
    },
    // The request never went, so there is no departure to animate.
    onRefused: () => setFrozen(null),
    // The row has left the list. The hook has already stopped waiting; all
    // that is left here is to keep the row on screen long enough to leave.
    onDeparted: (target) => setExiting(target),
    // Teardown failed, so the row is staying. App is already asking what to do
    // about it, and the list has no departure to hold its order for.
    onFailed: () => setFrozen(null),
  });
  const { deleting } = thread;

  // The animation is the only thing still holding either of these.
  useEffect(() => {
    if (!exiting) return;
    const t = setTimeout(() => {
      setExiting(null);
      setFrozen(null);
    }, EXIT_MS + 60);
    return () => clearTimeout(t);
  }, [exiting]);

  // While a delete is in flight the sidebar renders the order it had when the
  // user committed to it, with the departing row put back at its own index.
  const rows = useMemo(() => {
    if (!frozen) return threads;
    const rank = new Map(frozen.map((id, i) => [id, i]));
    // Anything the server has added since sorts ahead, which is where a new
    // thread lands in the user's order anyway.
    const list = [...threads].sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
    if (exiting && !threads.some((s) => s.id === exiting.id)) {
      const at = frozen.indexOf(exiting.id);
      if (at >= 0) list.splice(Math.min(at, list.length), 0, exiting);
    }
    return list;
  }, [threads, frozen, exiting]);

  return { thread, rows, ask: thread.ask, deleting, exiting };
}

type DeleteFlow = ReturnType<typeof useDeleteFlow>;

function ThreadList({
  flow,
  activeId,
  agents,
  activeAgentId,
  onOpenAgentRow,
  onOpenAgent,
  onAgentAction,
  onNewAgent,
  onSelect,
  accentOf,
  projects,
  projectName,
  projectView,
  onSetPinned,
  onSetUnread,
  onRename,
  onCopyLink,
  onDropFiles,
  onReorder,
  onSetAgentPinned,
  onReorderAgent,
  reordering,
  showJumpHints,
  covered,
  seen,
}: Pick<
  SidebarProps,
  | "covered"
  | "seen"
  | "showJumpHints"
  | "activeId"
  | "onSelect"
  | "accentOf"
  | "projects"
  | "projectName"
  | "onSetPinned"
  | "onSetUnread"
  | "onRename"
  | "onCopyLink"
  | "onDropFiles"
  | "onReorder"
  | "onSetAgentPinned"
  | "onReorderAgent"
  | "agents"
  | "activeAgentId"
  | "onOpenAgentRow"
  | "onOpenAgent"
  | "onAgentAction"
  | "onNewAgent"
> & {
  flow: DeleteFlow;
  /** Reorder mode: rows show a grip and open nothing when tapped. */
  reordering: boolean;
  projectView: ProjectView;
}) {
  const { rows, ask, deleting, exiting } = flow;

  // The sections are cut from the delete flow's rows — frozen order, exiting
  // row and all — so a departing thread folds away in place instead of
  // vanishing the instant the filter is recomputed. Nothing in the cut
  // reorders, so the row still leaves from exactly where it stood. It is the
  // same cut the thread shortcuts walk.
  const sections = sidebarSections(rows, projects, projectView, agents);
  // Which rows hold the open thread among the threads they delegated, and
  // what each row's subtree is doing: worked out once here, each row's kept
  // by identity while it is unchanged, so the memoised rows skip the render.
  const tree = useMemo(() => threadTree(rows), [rows]);
  const marks = useMemo(() => rowMarks(tree, activeId), [tree, activeId]);
  // The thread being read, which has nothing new to announce. Covered, that
  // is only so up to what the user last saw of it: a turn ending behind the
  // drawer is news, one they watched end before opening it is not.
  const activeThread = activeId ? tree.byId.get(activeId) : undefined;
  const reading =
    !!activeThread && (!covered || caughtUp(seen, activeThread.id, activeThread.headSeq));
  const readingId = reading ? activeId : null;
  const work = useRowWork(tree);
  // Which parents have their children disclosure open, on this device.
  const [kidsOpen, setKidsOpen] = useStoredKeys("omniplex.sidebarKidsOpen");
  const toggleKids = useCallback(
    (id: string) => setKidsOpen((keys) => withKey(keys, id, !keys.has(id))),
    [setKidsOpen],
  );
  // The threads with rows of their own: not a delegate under a listed
  // parent, and not an agent's, which is listed through the agent.
  const listed = useMemo(() => sidebarThreads(rows, tree).filter((t) => !t.agentId), [rows, tree]);
  // The digit each of the first nine open rows answers to, while ⌘ is held.
  const jumps = new Map<string, CommandId>();
  if (showJumpHints) {
    sectionRows(sections, projectView.collapsed)
      .slice(0, 9)
      .forEach((s, i) => jumps.set(s.id, jumpCommand(i)!));
  }
  // A delete holds the list still for its exit animation, frozen order and
  // all; a drop computed against that order would land somewhere else.
  const sortable = !deleting && !exiting;

  // No threads is no threads: the filter is a way to narrow a list, not a
  // thing to show in place of one.
  if (listed.length === 0 && agents.length === 0) {
    return (
      <p className="text-muted-foreground px-3 py-10 text-center text-[13px]">
        No threads yet.
        <br />
        <span className="text-[12px]">Start one to see it here.</span>
      </p>
    );
  }

  // There are threads; the filter is the only reason none of them are here,
  // so the way out of that is the message rather than something to go hunting
  // for in the header.
  if (sections.length === 0) {
    return (
      <div className="px-3 py-10 text-center">
        <p className="text-muted-foreground text-[13px]">
          {listed.length + agents.length} {listed.length > 0 ? "thread" : "agent"}
          {listed.length + agents.length === 1 ? "" : "s"} hidden by the filter.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={projectView.onShowAll}
          className="mt-3 h-8"
        >
          Show all
        </Button>
      </div>
    );
  }

  // A parent row, and under it its children disclosure while that is open.
  const row = (s: ThreadMeta, showProject: boolean, drag: RowDrag | undefined) => {
    const w = work.get(s.id) ?? NO_ROW_WORK;
    const open = kidsOpen.has(s.id);
    return (
      <Fragment key={s.id}>
        <ThreadRow
          s={s}
          showProject={showProject}
          active={s.id === activeId}
          reading={s.id === readingId}
          childActive={marks.childActive.has(s.id)}
          work={w}
          kidsOpen={open}
          onToggleKids={toggleKids}
          leaving={exiting?.id === s.id}
          going={deleting?.id === s.id}
          reordering={reordering}
          drag={drag}
          accentOf={accentOf}
          projectName={projectName}
          onSelect={onSelect}
          onSetPinned={onSetPinned}
          onSetUnread={onSetUnread}
          onRename={onRename}
          onCopyLink={onCopyLink}
          onDelete={ask}
          onDropFiles={onDropFiles}
          jumpHint={jumps.get(s.id)}
        />
        {/* Put away in reorder mode with the caret, so a row moves as one. */}
        {open && w.kids.length > 0 && !reordering && exiting?.id !== s.id && (
          <ChildRows
            kids={w.kids}
            done={w.done}
            activeId={w.kids.some((k) => k.thread.id === activeId) ? activeId : null}
            onSelect={onSelect}
          />
        )}
      </Fragment>
    );
  };

  // A drag reorders among the rows it can see, so each run of rows is its own
  // sortable list: Pinned, then the rest whole when flat, or one group's rows
  // when grouped. Each run is a subsequence of the user's order, so a midpoint
  // of two neighbours in it lands between them in the whole list too.
  const run = (threads: ThreadMeta[], showProject: boolean) => (
    <SortableRows rows={threads} enabled={sortable} onReorder={onReorder}>
      {(s, drag) => row(s, showProject, drag)}
    </SortableRows>
  );

  const agentActive = (a: Agent) =>
    a.id === activeAgentId || (!!a.threadId && marks.childActive.has(a.threadId));
  const agentRow = (a: Agent, drag: RowDrag | undefined) => (
    <AgentRow
      key={a.id}
      agent={a}
      thread={a.threadId ? tree.byId.get(a.threadId) : undefined}
      // Delegated threads have no rows, so the agent's stands for them.
      active={agentActive(a)}
      reading={agentActive(a) && (!covered || reading)}
      work={(a.threadId && work.get(a.threadId)) || NO_ROW_WORK}
      reordering={reordering}
      drag={drag}
      accentOf={accentOf}
      onOpen={onOpenAgentRow}
      onOpenAgent={onOpenAgent}
      onAction={onAgentAction}
      onSetPinned={onSetAgentPinned}
    />
  );
  // Agents outside Pinned are a run of their own: an agent moves among the
  // agents it sits with, never in among the threads under them.
  const agentRun = (list: Agent[]) => (
    <SortableRows rows={list} enabled={sortable} onReorder={onReorderAgent}>
      {(a, drag) => agentRow(a, drag)}
    </SortableRows>
  );
  // Pinned is one run of threads and agents together, each move sent as
  // whichever it is. They share one order, so a midpoint of a thread and an
  // agent lands between the two.
  const pinnedRun = (list: PinnedRow[], showProject: boolean) => (
    <SortableRows
      rows={list}
      enabled={sortable}
      onReorder={(id, position) =>
        list.find((r) => r.id === id)?.kind === "agent" ? onReorderAgent(id, position) : onReorder(id, position)
      }
    >
      {(r, drag) => (r.kind === "agent" ? agentRow(r.agent, drag) : row(r.thread, showProject, drag))}
    </SortableRows>
  );
  // Thumb-wide on a phone but no taller than the label row needs.
  const newAgentButton = (projectId: string | undefined, name?: string) => (
    <IconButton
      label={name ? `New agent in ${name}` : "New agent"}
      onClick={() => onNewAgent(projectId)}
      className="text-muted-foreground hover:text-foreground -my-1.5 h-9 w-11 md:my-0 md:size-6"
    >
      <PlusIcon className="size-3.5" />
    </IconButton>
  );

  // A section folds like a project group and leaves with its last thread.
  // A project's group lists its agents first, under labels of their own,
  // with a + to make another; the flat list's Agents section carries the +
  // on its header instead.
  const section = ({
    key,
    name,
    threads,
    showProject,
    agents: own,
    projectId,
    pinned,
  }: SidebarSection & { key: string }) => {
    const flatAgents = key === AGENTS_KEY;
    const inGroup = !flatAgents && own !== undefined;
    // The agents beside the threads: a group's own, or the pinned ones.
    const agentCount = own?.length ?? (pinned ? pinned.length - threads.length : 0);
    return (
      <ProjectGroup
        key={key}
        name={name}
        count={threads.length + agentCount}
        noun={flatAgents ? "agent" : agentCount > 0 ? "item" : "thread"}
        newCount={newCount(threads, readingId)}
        folded={projectView.collapsed.has(key)}
        // The last thread in a group is taking the group with it. Without
        // this the row folds away and the header snaps out from under it a
        // frame later; with it they leave together. Not while agents stay.
        leaving={agentCount === 0 && threads.length === 1 && threads[0].id === exiting?.id}
        onToggle={() => projectView.onToggleCollapse(key)}
        action={flatAgents ? newAgentButton(projectId) : undefined}
      >
        {flatAgents && agentRun(own ?? [])}
        {inGroup && (
          <>
            <div className="text-muted-foreground flex items-center gap-1.5 py-0.5 pr-0.5 pl-2.5 text-[11px]">
              <span className="flex-1">Agents</span>
              {newAgentButton(projectId, name)}
            </div>
            {own.length > 0 ? (
              agentRun(own)
            ) : (
              <p className="text-muted-foreground px-2.5 pt-0.5 pb-2 text-[12px]">None yet.</p>
            )}
            {threads.length > 0 && (
              <div className="text-muted-foreground px-2.5 pt-1.5 pb-0.5 text-[11px]">Threads</div>
            )}
          </>
        )}
        {pinned ? pinnedRun(pinned, showProject) : threads.length > 0 && run(threads, showProject)}
      </ProjectGroup>
    );
  };

  // The bare list has no header: it is the only section there is.
  const [first] = sections;
  if (first.key === null) return run(first.threads, first.showProject);
  return <>{sections.map((s) => s.key !== null && section({ ...s, key: s.key }))}</>;
}

/** The rows the filter is hiding: delegated threads were never rows. */
/**
 * The way into the palette, which is also how a phone searches threads. A
 * search-box shape that takes the row's spare width on desktop, with ⌘K in
 * its corner where hints are shown; a thumb-sized icon on a phone, where the
 * row has none to spare beside the other three.
 */
function PaletteButton({ onOpen }: { onOpen: () => void }) {
  const chord = useShortcut("palette");
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="Search threads and commands"
      // Shrinks before anything else in the row does: the chip clips at the
      // narrowest sidebar rather than pushing the icons out of it.
      // A container, so the shortcut hint can make way for the word when narrow.
      className="@container text-muted-foreground hover:text-foreground hover:bg-accent dark:hover:bg-accent/50 focus-visible:ring-ring/50 flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-[3px] md:h-8 md:w-auto md:min-w-0 md:flex-1 md:shrink md:justify-start md:gap-1.5 md:overflow-hidden md:px-2"
    >
      <SearchIcon aria-hidden className="size-4 shrink-0" />
      <span className="hidden truncate text-[13px] md:inline">Search</span>
      {chord && (
        <KbdChord
          shortcut={chord.shortcut}
          platform={chord.platform}
          className="ml-auto hidden shrink-0 @min-[9rem]:inline-flex"
        />
      )}
    </button>
  );
}

function SidebarPanel({
  showCollapse,
  flow,
  ...props
}: SidebarProps & {
  showCollapse: boolean;
  flow: DeleteFlow;
}) {
  const { projectView, onOpenTerminal, onOpenChange } = props;
  const isDesktop = useIsDesktop();
  // A phone's sheet steps aside for the terminal, as it does for a thread.
  const openTerminal = () => {
    onOpenTerminal();
    if (!isDesktop) onOpenChange(false);
  };
  // Reorder mode is this panel's alone: closing the sheet ends it, so the
  // next time the list opens its rows are for opening threads again.
  const [reordering, setReordering] = useState(false);
  return (
    <div className="bg-sidebar text-sidebar-foreground flex h-full min-h-0 flex-col">
      {/* Two rows. The top is the wordmark and the way to put it away,
          in the corner it always occupies. The row under it is what you do
          with the list: start a thread, start a project, choose what shows.
          Icons only: the list below already says what it is. */}
      <div className="flex flex-col gap-0.5 px-3 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-1.5">
        <div className="flex min-h-11 items-center gap-2 md:min-h-8">
          <span className="flex flex-1 items-center px-1.5">
            <Wordmark className="h-[18px] w-auto" />
          </span>
          {showCollapse && (
            <IconButton
              label="Hide threads"
              shortcut="toggleSidebar"
              onClick={() => props.onOpenChange(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              {/* A notch under the actions: it is about the panel, not the
                  list, and should not compete with them. */}
              <PanelLeftIcon className="size-3.5" />
            </IconButton>
          )}
        </div>
        <div className="flex items-center justify-end gap-1">
          {/* While reordering it is the only thing in this row — a phone-width
              sheet has no room for a hint, a Done and four icons — and the
              way out is a word, not an icon, so it cannot be missed. */}
          {reordering ? (
            <>
              <span className="text-muted-foreground mr-auto px-1.5 text-[12px]">
                Drag the grips to reorder
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setReordering(false)}
                className="h-11 px-4 md:h-8"
              >
                Done
              </Button>
            </>
          ) : (
            <>
              <PaletteButton onOpen={props.onOpenPalette} />
              {/* Asks where first; shift skips the question for a draft in
                  the project already open. */}
              <IconButton
                label="New thread"
                shortcut="newThreadIn"
                onClick={(e) => (e.shiftKey ? props.onNew() : props.onNewThreadIn())}
                className="text-muted-foreground hover:text-foreground"
              >
                <SquarePenIcon />
              </IconButton>
              {/* The one place a private chat is offered: a tap away, on a
                  phone too, and out of every composer. */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    label="New assistant chat"
                    shortcut="newAssistant"
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <SparklesIcon />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem onSelect={() => props.onNewAssistant(false)} className="text-[13px]">
                    <SparklesIcon className="text-muted-foreground" />
                    Assistant chat
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => props.onNewAssistant(true)} className="text-[13px]">
                    <HatGlassesIcon className="text-muted-foreground" />
                    Private chat
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => props.onNewAgent()} className="items-start text-[13px]">
                    <BotIcon className="text-muted-foreground mt-0.5" />
                    <span className="flex flex-col">
                      New agent
                      <span className="text-muted-foreground text-[11px]">A long-running thread with a saved brief</span>
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <IconButton
                label="New project"
                onClick={props.onNewProject}
                className="text-muted-foreground hover:text-foreground"
              >
                <FolderPlusIcon />
              </IconButton>
              <ThreadFilter
                grouped={projectView.grouped}
                onToggleGrouped={projectView.onToggleGrouped}
                projects={props.projects}
                hiddenProjects={projectView.hidden}
                onToggleProject={projectView.onToggle}
                onShowAllProjects={projectView.onShowAll}
                onHideAllProjects={projectView.onHideAll}
                onReorder={() => setReordering(true)}
              />
            </>
          )}
        </div>
      </div>

      <nav
        aria-label="Threads"
        // The scroller a drag nudges along when the row nears an edge.
        data-reorder-scroll
        // No top padding here: a sticky header sticks inside the scroller's
        // padding, which left a strip above it for scrolled rows to show
        // through. The list's top spacing is on the wrapper below instead,
        // which scrolls away with it.
        className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2"
      >
        <div className="pt-2">
          <ThreadList
            flow={flow}
            // The thread stays selected under the terminal or an agent's page,
            // to go back to, but it is not what is on screen.
            activeId={props.terminalOpen || props.pageOpen ? null : props.activeId}
            agents={props.agents}
            activeAgentId={props.terminalOpen ? null : props.activeAgentId}
            covered={props.covered}
            seen={props.seen}
            onOpenAgentRow={props.onOpenAgentRow}
            onOpenAgent={props.onOpenAgent}
            onAgentAction={props.onAgentAction}
            onNewAgent={props.onNewAgent}
            onSelect={props.onSelect}
            accentOf={props.accentOf}
            projects={props.projects}
            projectName={props.projectName}
            projectView={projectView}
            onSetPinned={props.onSetPinned}
            onSetUnread={props.onSetUnread}
            onRename={props.onRename}
            onCopyLink={props.onCopyLink}
            onDropFiles={props.onDropFiles}
            onReorder={props.onReorder}
            onSetAgentPinned={props.onSetAgentPinned}
            onReorderAgent={props.onReorderAgent}
            reordering={reordering}
            showJumpHints={props.showJumpHints}
          />
        </div>
      </nav>

      <Separator />

      {/* Every control is IconButton's box, 44px for a thumb and 32px for a
          pointer, spread edge to edge so the gaps between them are equal. The
          docked sidebar's narrowest is 207px inside its border; md:px-1.5
          leaves 195px of it for the 192px six boxes need. */}
      <div className="flex items-center justify-between px-3 py-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:px-1.5">
        {/* The shell on the box: always on screen, whatever the filter
            hides. */}
        <IconButton
          label="Terminal"
          shortcut="toggleTerminal"
          onClick={openTerminal}
          aria-current={props.terminalOpen ? "page" : undefined}
          className={cn(
            FOOTER_HIT,
            props.terminalOpen
              ? "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent dark:hover:bg-sidebar-accent"
              : FOOTER_INK,
          )}
        >
          <SquareTerminalIcon />
        </IconButton>
        {/* The account-level Usage page: one tap from wherever the list
            already is, and reachable with nothing open. */}
        <Tooltip>
          <TooltipTrigger asChild>
            <IconButton
              label="Usage and limits"
              onClick={props.onShowUsage}
              className={FOOTER_CONTROL}
            >
              <ActivityIcon />
            </IconButton>
          </TooltipTrigger>
          <TooltipContent>Usage and limits</TooltipContent>
        </Tooltip>
        {/* Skills, MCP servers and sign-ins belong to the user and the project
            before they belong to a thread, so the page is reachable from here
            with nothing open. */}
        <IconButton
          label="Skills, MCP and sign-ins"
          onClick={props.onShowSkills}
          className={FOOTER_CONTROL}
        >
          <BlocksIcon />
        </IconButton>
        {/* The dot stays a dot, in the same box as the icons beside it. */}
        <IconButton label="How to reach this server" onClick={props.onShowAccess} className={FOOTER_HIT}>
          <StatusDot status={props.status} />
        </IconButton>
        <IconButton label="Settings" shortcut="settings" onClick={props.onShowSettings} className={FOOTER_CONTROL}>
          <SettingsIcon />
        </IconButton>
        <ThemeToggle className={FOOTER_CONTROL} />
      </div>
    </div>
  );
}

// Memoised, as its rows are: App re-renders on every frame the server sends and
// every key the composer takes, and almost none of them touch the list. App
// hands it nothing but values and callbacks that keep their identity.
export const Sidebar = memo(function Sidebar(props: SidebarProps) {
  const isDesktop = useIsDesktop();
  // Held here, above both shapes, so a delete survives the sheet closing under
  // it and the switch between them. The dialog is rendered here for the same
  // reason: selecting a thread closes the sheet on a phone, and deleting one
  // selects it.
  const flow = useDeleteFlow(props);
  // App only asks for the chips where the digits work; a phone or a tablet
  // with no pointer gets none, like every other hint.
  const showJumpHints = useShowShortcuts() && props.showJumpHints;

  // Below md the sidebar is a drawer over the transcript, which is a sheet's
  // whole job: overlay, focus trap, escape to close. At md it is the docked
  // panel again and collapses by margin, exactly as before — the breakpoint
  // here is the same one useMediaQuery and the CSS agree on.
  if (!isDesktop) {
    return (
      <>
        <Sheet open={props.open} onOpenChange={props.onOpenChange} backDismiss={props.backDismiss}>
          <SheetContent
            // A dialog to Radix, but the app's own chrome to the user: the
            // shortcuts keep working while it is open.
            {...KEYBINDINGS_PASS}
            side="left"
            tabIndex={-1}
            // Toasts move down below this sheet's taller header (index.css).
            data-threads-drawer=""
            // Full-bleed on a phone. A 15% sliver of dimmed transcript is not
            // context, it is a target for a mis-tap, and with no thread
            // selected there is nothing behind the panel at all.
            // `sm:max-w-none` is not redundant: the sheet's own base classes cap
            // it at 24rem from `sm` up, which would leave a 384px panel on a
            // landscape phone — inside this branch, but past that breakpoint.
            className="w-screen max-w-none gap-0 border-r-0 p-0 pl-[env(safe-area-inset-left)] sm:max-w-none"
            // The sheet's own X would be a second close control in the same
            // corner as the collapse button, misaligned with it and present
            // even when there is nothing to close back to. One control, and it
            // lives in the panel header where the docked sidebar puts it.
            showCloseButton={false}
            // Radix otherwise focuses the first control inside, which pops its
            // tooltip open on a touch screen and leaves it there. Focus still
            // has to enter the panel — a modal that traps focus outside itself
            // is unusable with a keyboard or a screen reader — so it lands on
            // the panel rather than nowhere.
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLElement | null)?.focus();
            }}
            // Escape in a row's rename field means "keep the old name", not
            // "close the drawer". Radix hears the key on the document before
            // the field does, so the field cannot stop it on its own.
            onEscapeKeyDown={(e) => {
              if (isTitleEditor(document.activeElement)) e.preventDefault();
            }}
          >
            <SheetTitle className="sr-only">Threads</SheetTitle>
            {/* Nothing behind the panel means nothing to collapse to. */}
            <SidebarPanel
              {...props}
              showJumpHints={showJumpHints}
              flow={flow}
              showCollapse={props.activeId !== null || props.pageOpen}
            />
          </SheetContent>
        </Sheet>
        <DeleteThreadDialog flow={flow.thread} />
      </>
    );
  }

  return (
    <>
      <DockedSidebar {...props} showJumpHints={showJumpHints} flow={flow} />
      <DeleteThreadDialog flow={flow.thread} />
    </>
  );
});

function DockedSidebar({
  flow,
  ...props
}: SidebarProps & {
  flow: DeleteFlow;
}) {
  const [width, setWidth] = useState(() => {
    const stored = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(stored) && stored >= MIN_WIDTH && stored <= MAX_WIDTH
      ? stored
      : DEFAULT_WIDTH;
  });
  const dragging = useRef(false);
  // The drag handlers close over nothing but this ref, so the release handler
  // can persist the final width without reaching into React state.
  const widthRef = useRef(width);
  // Resizing must not animate: the margin transition exists for open/close,
  // and fighting the pointer with a 200ms lag makes the drag feel broken.
  const [resizing, setResizing] = useState(false);

  useEffect(() => {
    widthRef.current = width;
    if (!dragging.current) localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);

  const startDrag = useCallback((e: ReactPointerEvent) => {
    e.preventDefault();
    dragging.current = true;
    setResizing(true);
    const onMove = (m: PointerEvent) => {
      const w = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, m.clientX));
      widthRef.current = w;
      setWidth(w);
    };
    const onUp = () => {
      dragging.current = false;
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      localStorage.setItem(WIDTH_KEY, String(widthRef.current));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

  return (
    <aside
      // Collapsed it is off-screen but still in the document, so it is taken
      // out of the tab order rather than being a set of controls you can focus
      // but not see.
      inert={!props.open}
      style={{ width, marginLeft: props.open ? 0 : -width }}
      className={cn(
        "relative shrink-0 border-r",
        !resizing && "transition-[margin] duration-200 motion-reduce:transition-none",
      )}
    >
      <SidebarPanel {...props} flow={flow} showCollapse />
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the sidebar"
        onPointerDown={startDrag}
        // z-20: the handle overhangs 4px into <main>, whose header/composer
        // fade gradients are z-10 and painted later in the DOM — at equal
        // z-index they'd carve a notch out of the hover highlight.
        className="hover:bg-primary/40 absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize"
      />
    </aside>
  );
}
