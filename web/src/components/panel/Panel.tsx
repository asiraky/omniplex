import {
  BotIcon,
  FileDiffIcon,
  FileIcon,
  FolderTreeIcon,
  Maximize2Icon,
  Minimize2Icon,
  PackageIcon,
  PlusIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";

import { ArtefactList } from "~/components/artefacts/ArtefactList";
import { ArtefactSurface } from "~/components/artefacts/ArtefactSurface";
import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { IconButton } from "~/components/IconButton";

import { DiffSurface, type CommitRange, type DiffOptions } from "~/components/panel/DiffSurface";
import { FileBrowser } from "~/components/panel/FileBrowser";
import { TerminalSurface } from "~/components/panel/TerminalSurface";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { EnteredContext } from "~/components/ui/entered";
import { Sheet, SheetContent, SheetTitle } from "~/components/ui/sheet";
import { dragColumnEdge } from "~/lib/columnDrag";
import { fileIconFor } from "~/lib/fileIcons";
import { tabBadge, threadRollup } from "~/lib/work";
import type { Artefact } from "~/lib/artefacts";
import {
  artefactSurface,
  closeSurface,
  fileSurface,
  loadPanel,
  newTerminalSurface,
  openSurface,
  putSurface,
  savePanel,
  type PanelState,
  type Surface,
} from "~/lib/panel";
import { endTerminal } from "~/lib/termSocket";
import { MIN_WIDTH, storedPanelWidth, WIDTH_KEY } from "~/lib/panelWidth";
import { fileName } from "~/lib/tree";
import { cn } from "~/lib/utils";
import type {
  BranchCommits,
  DiffComparison,
  DiffScope,
  DiffTurn,
  FileContent,
  FileDiff,
  FileTree,
  PullRequest,
  ThreadChanges,
  ThreadMeta,
  ThreadState,
} from "~/protocol";
import { useLatest } from "~/useLatest";
import { threadTree } from "~/threadTree";
import { useDocksPanel } from "~/useMediaQuery";

const NO_ARTEFACTS: Artefact[] = [];

/** An imperative ask from outside: put this on screen. */
export interface PanelRequest {
  kind: "diff" | "path" | "jobs" | "artefact" | "artefacts";
  path?: string;
  line?: number;
  artefactId?: string;
  /** For a diff request: the turn whose changes to show. */
  turn?: DiffTurn;
  nonce: number;
}

export interface PanelProps {
  threadId: string;
  open: boolean;
  onClose: () => void;
  /** One click to the full content width, one click back. No in-between. */
  expanded?: boolean;
  onToggleExpanded?: () => void;
  /** Data is re-read when this changes — when a turn ends, in practice. */
  revision: string;
  loadChanges: (scope: DiffScope) => Promise<ThreadChanges>;
  /** One file's diff, read against the list it is in. */
  loadDiff: (path: string, changes: ThreadChanges, options: DiffOptions) => Promise<FileDiff>;
  /** The branch's own commits, for the diff surface's commit scope. */
  loadCommits: () => Promise<BranchCommits>;
  /** The files in a list whose changed lines contain a query. */
  findInDiff: (query: string, changes: ThreadChanges) => Promise<string[]>;
  loadTree: (includeIgnored: boolean) => Promise<FileTree>;
  loadFile: (path: string) => Promise<FileContent>;
  request?: PanelRequest | null;
  /**
   * The request with this nonce is on screen. The owner drops it, so the next
   * mount of the panel (a phone's sheet reopening, a crossed breakpoint) does
   * not route it again.
   */
  onRequestRouted: (nonce: number) => void;
  pr?: PullRequest | null;
  /** Terminal output quoted for the composer. */
  onAddToChat?: (quoted: string) => void;
  /** A comment on a diff line, as a block for the composer. */
  onAddComment?: (block: string) => void;
  /** A file path clicked in a terminal's output. */
  onOpenPath?: (path: string, line?: number) => void;
  /** Every thread, for the Work tab's badge: this thread's work and its
      delegated threads'. */
  threads?: ThreadMeta[];
  /** The Work tab's body. The thread view renders the Work view into it,
      beside the prompts and actions it already holds. */
  onWorkSlot?: (el: HTMLElement | null) => void;
}

function surfaceLabel(s: Surface, artefacts: Artefact[]): string {
  switch (s.kind) {
    case "artefacts":
      return "Artefacts";
    case "artefact":
      return artefacts.find((a) => a.id === s.artefactId)?.name ?? "Artefact";
    case "diff":
      return "Diff";
    case "files":
      return "Files";
    case "jobs":
      return "Work";
    case "terminal":
      return `Term ${s.id.slice("terminal:".length)}`;
    case "file":
      return fileName(s.path ?? "");
  }
}

/** What routing a request does to the panel. An empty route does nothing. */
interface Route {
  update?: (p: PanelState) => PanelState;
  /** A changed file to open in the diff surface. */
  reveal?: { path: string; nonce: number };
  /** The turn whose changes the diff surface should switch to. */
  turn?: DiffTurn;
  /** Set only when a file tab opens: the line to scroll to, if any. */
  file?: { line?: number };
}

/**
 * The list a turn's card already holds, shown while the server's copy is read:
 * on a phone that read is the seconds the panel would otherwise sit empty.
 */
function turnSeed(turn: DiffTurn): ThreadChanges | null {
  if (!turn.diff || turn.diff.error) return null;
  const { files, additions, deletions, truncated } = turn.diff;
  return { root: "", mode: "turn", turnId: turn.id, files, additions, deletions, truncated };
}

/**
 * Where a request lands, or null while it cannot be judged yet. A path request
 * routes on the change list, so it waits for the list to settle rather than
 * judging against the empty one a fresh mount holds.
 */
function routeRequest(
  request: PanelRequest,
  settled: boolean,
  changedPaths: Set<string>,
  tree: FileTree | null,
): Route | null {
  const { path, nonce } = request;
  switch (request.kind) {
    case "diff":
      return {
        update: (p) => openSurface(p, { id: "diff", kind: "diff" }),
        reveal: path ? { path, nonce } : undefined,
        turn: request.turn,
      };
    // What the Work view shows is the thread view's (usePanel's workFocus):
    // the panel only puts its tab up.
    case "jobs":
      return { update: (p) => openSurface(p, { id: "jobs", kind: "jobs" }) };
    case "artefacts":
      return { update: (p) => openSurface(p, { id: "artefacts", kind: "artefacts" }) };
    case "artefact": {
      const id = request.artefactId;
      return id ? { update: (p) => putSurface(p, artefactSurface(id)) } : {};
    }
  }
  if (!path) return {};
  if (!settled) return null;
  // A path in the change list opens as its diff; anything else opens as the
  // file itself, including files the thread never touched.
  if (changedPaths.has(path) && request.line === undefined) {
    return { update: (p) => openSurface(p, { id: "diff", kind: "diff" }), reveal: { path, nonce } };
  }
  // A directory reference opens the tree rather than a file that isn't one.
  if (tree?.files.some((f) => f.startsWith(path + "/")) && !tree.files.includes(path)) {
    return { update: (p) => openSurface(p, { id: "files", kind: "files" }) };
  }
  return { update: (p) => openSurface(p, fileSurface(path)), file: { line: request.line } };
}

function SurfaceIcon({ s, className }: { s: Surface; className?: string }) {
  switch (s.kind) {
    case "diff":
      return <FileDiffIcon className={className} />;
    case "files":
      return <FolderTreeIcon className={className} />;
    case "jobs":
      return <BotIcon className={className} />;
    case "artefacts":
      return <PackageIcon className={className} />;
    case "artefact":
      return <FileIcon className={className} />;
    case "terminal":
      return <TerminalIcon className={className} />;
    case "file": {
      const { Icon, tone } = fileIconFor(s.path ?? "");
      return <Icon className={cn(className, tone)} />;
    }
  }
}

function PanelBody({
  threadId,
  open,
  onClose,
  expanded: panelExpanded,
  onToggleExpanded,
  revision,
  loadChanges,
  loadDiff,
  loadCommits,
  findInDiff,
  loadTree,
  loadFile,
  request,
  onRequestRouted,
  pr,
  onAddToChat,
  onAddComment,
  onOpenPath,
  threads,
  onWorkSlot,
  inSheet,
}: PanelProps & { inSheet?: boolean }) {
  // The tab model, persisted per thread so the panel reopens as it was left.
  const [panel, setPanel] = useState<PanelState>(() => loadPanel(threadId));
  useEffect(() => savePanel(threadId, panel), [threadId, panel]);

  // ---- the change list, owned here because routing needs it too ----
  const [changes, setChanges] = useState<ThreadChanges | null>(null);
  // A commit scope is stored with the commits it covers; without them it is
  // not a scope at all, and the panel opens on uncommitted changes.
  const [commits, setCommits] = useState<CommitRange | null>(() => readCommits(threadId));
  const [comparison, setComparison] = useState<DiffComparison>(() => {
    const stored = readStored(`omniplex.diffComparison:${threadId}`);
    if (stored === "commit") return commits ? "commit" : "uncommitted";
    return stored === "branch" || stored === "pull_request" ? stored : "uncommitted";
  });
  // The turn a card last asked for. It outlives a switch to another comparison,
  // so the select can still offer the way back to it.
  const [turn, setTurn] = useState<DiffTurn | null>(null);
  const turnId = comparison === "turn" ? turn?.id : undefined;
  const from = comparison === "commit" ? commits?.from : undefined;
  const to = comparison === "commit" ? commits?.to : undefined;
  const [changesLoading, setChangesLoading] = useState(false);
  const [changesError, setChangesError] = useState("");
  // A refresh that started earlier must not overwrite a later one's answer.
  const changesGeneration = useRef(0);
  // The loaders are held by ref: a parent that re-creates them on every render
  // must not turn "read the worktree once" into a loop.
  const loadChangesRef = useLatest(loadChanges);

  const refreshChanges = useCallback(async () => {
    const generation = ++changesGeneration.current;
    setChangesLoading(true);
    setChangesError("");
    try {
      const scope: DiffScope = { comparison };
      if (turnId) scope.turnId = turnId;
      if (from && to) Object.assign(scope, { from, to });
      const next = await loadChangesRef.current(scope);
      if (generation !== changesGeneration.current) return;
      setChanges(next);
    } catch (e) {
      if (generation !== changesGeneration.current) return;
      setChangesError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation === changesGeneration.current) setChangesLoading(false);
    }
  }, [comparison, turnId, from, to, loadChangesRef]);

  // Every switch starts the list afresh, and reads it even when the
  // comparison is the one already showing: that is how a failed read is
  // retried by asking for the same turn again.
  const [readNonce, setReadNonce] = useState(0);
  const showComparison = useCallback((next: DiffComparison, nextTurn: DiffTurn | null) => {
    setChanges(next === "turn" && nextTurn ? turnSeed(nextTurn) : null);
    setChangesError("");
    setComparison(next);
    setReadNonce((n) => n + 1);
  }, []);

  const changeComparison = useCallback((next: DiffComparison, range?: CommitRange) => {
    if (next === "commit") {
      if (!range) return;
      setCommits(range);
      store(`omniplex.diffCommits:${threadId}`, JSON.stringify(range));
    }
    // A turn is a look back at one moment, not a way of working: the next
    // mount opens on the last comparison the user chose for themselves.
    if (next !== "turn") store(`omniplex.diffComparison:${threadId}`, next);
    showComparison(next, turn);
  }, [threadId, turn, showComparison]);

  // Opening reads the worktree, and so does the end of a turn: the agent has
  // just stopped writing, which is exactly when the data is worth re-reading.
  // A turn's snapshots never move, so the end of a later one changes nothing
  // in it, and nor does it in a commit. A hidden panel (kept mounted so its
  // terminals survive) reads nothing.
  const listRevision = comparison === "turn" || comparison === "commit" ? "" : revision;
  useEffect(() => {
    if (open) void refreshChanges();
  }, [open, listRevision, readNonce, refreshChanges]);

  // ---- the worktree tree, shared by the files and file surfaces ----
  const [tree, setTree] = useState<FileTree | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState("");
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const treeGeneration = useRef(0);
  const treeWanted = useRef(false);
  const loadTreeRef = useLatest(loadTree);

  const refreshTree = useCallback(async (ignored?: boolean) => {
    treeWanted.current = true;
    const generation = ++treeGeneration.current;
    setTreeLoading(true);
    setTreeError("");
    try {
      const next = await loadTreeRef.current(ignored ?? false);
      if (generation !== treeGeneration.current) return;
      setTree(next);
    } catch (e) {
      if (generation !== treeGeneration.current) return;
      setTreeError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation === treeGeneration.current) setTreeLoading(false);
    }
  }, [loadTreeRef]);

  // Lazy: the tree is read the first time a surface needs it, then kept fresh
  // on the same cadence as the change list.
  const active = panel.surfaces.find((s) => s.id === panel.active);
  const needsTree = active?.kind === "files" || active?.kind === "file";
  useEffect(() => {
    if (open && needsTree && !treeWanted.current) void refreshTree(includeIgnored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, needsTree]);
  useEffect(() => {
    if (open && treeWanted.current) void refreshTree(includeIgnored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);

  const toggleIgnored = useCallback(() => {
    const next = !includeIgnored;
    setIncludeIgnored(next);
    void refreshTree(next);
  }, [includeIgnored, refreshTree]);

  const changedPaths = useMemo(() => new Set((changes?.files ?? []).map((f) => f.path)), [changes]);

  // ---- requests from outside ----
  const [reveal, setReveal] = useState<{ path: string; nonce: number } | null>(null);
  // Once on screen a reveal is spent: the diff surface remounting (a tab
  // switch) restores where it was left rather than jumping back to it.
  const revealHandled = useCallback(
    (nonce: number) => setReveal((r) => (r?.nonce === nonce ? null : r)),
    [],
  );
  const [fileLine, setFileLine] = useState<number | undefined>(undefined);
  // Each nonce is routed exactly once, during render, so the tab it opens is
  // in the same paint as the request rather than one frame behind it. The
  // owner hears about it after the commit (telling it during render would set
  // its state mid-render) and drops the request, so a remount of this body
  // does not replay it.
  const [routedNonce, setRoutedNonce] = useState(0);
  useEffect(() => {
    if (routedNonce) onRequestRouted(routedNonce);
  }, [routedNonce, onRequestRouted]);
  if (request && request.nonce !== routedNonce) {
    const route = routeRequest(request, changes !== null || !!changesError, changedPaths, tree);
    // Null is "not settled yet": the nonce stays unrouted and the render the
    // change list arrives in looks again.
    if (route) {
      setRoutedNonce(request.nonce);
      if (route.update) setPanel(route.update);
      if (route.reveal) setReveal(route.reveal);
      if (route.file) setFileLine(route.file.line);
      // In this same pass, so the reveal waits for the turn's list rather
      // than firing on whatever list was on screen before.
      if (route.turn && (comparison !== "turn" || turn?.id !== route.turn.id || changesError)) {
        setTurn(route.turn);
        showComparison("turn", route.turn);
      }
    }
  }

  const selectFile = useCallback((path: string) => {
    setFileLine(undefined);
    setPanel((p) => openSurface(p, fileSurface(path)));
  }, []);

  // What the tabs show of the thread. The Work tab's badge is the strip's
  // count, off the same rollup: the list rows, never the jobs themselves, so
  // a job's progress does not rerender the panel.
  const { artefacts } = useThread(useThreadStore(), panelFields, shallow);
  const badge = useMemo(
    () => (threads ? tabBadge(threadRollup(threadTree(threads), threadId)) : null),
    [threads, threadId],
  );
  const openArtefact = useCallback(
    (id: string) => setPanel((p) => putSurface(p, artefactSurface(id))),
    [],
  );
  const shownArtefact = active?.kind === "artefact" ? artefacts.find((a) => a.id === active.artefactId) : undefined;

  const addSurface = useCallback((s: Surface) => setPanel((p) => openSurface(p, s)), []);

  // The active tab is always in view: opening an artefact from the transcript
  // appends a tab, and on a phone the strip is a few tabs wide.
  const tabsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = tabsRef.current;
    const tab = strip && panel.active ? strip.querySelector<HTMLElement>(`[data-surface="${CSS.escape(panel.active)}"]`) : null;
    if (!strip || !tab) return;
    const box = strip.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    if (at.left < box.left) strip.scrollLeft -= box.left - at.left;
    else if (at.right > box.right) strip.scrollLeft += at.right - box.right;
  }, [panel.active, open]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b px-1.5 pt-[calc(0.375rem+env(safe-area-inset-top))] pb-1.5">
        {/* A scroller clips whatever overhangs it, the tab close buttons' grown
            hit areas included, so on touch it takes 6px of the header's
            padding as its own (padding in, margin out: nothing moves). */}
        <div
          ref={tabsRef}
          role="tablist"
          aria-label="Panel tabs"
          className="scroll-thin flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-x-contain pointer-coarse:-my-1.5 pointer-coarse:py-1.5"
        >
          {panel.surfaces.map((s) => {
            const selected = s.id === panel.active;
            return (
              <span
                key={s.id}
                data-surface={s.id}
                className={cn(
                  "group flex shrink-0 items-center rounded-md border text-[11.5px] transition-colors",
                  selected ? "bg-accent border-border" : "hover:bg-accent/50 border-transparent",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setPanel((p) => ({ ...p, active: s.id }))}
                  title={s.kind === "file" ? s.path : surfaceLabel(s, artefacts)}
                  className="focus-visible:ring-ring flex min-h-8 items-center gap-1.5 rounded-l-md py-1 pl-2 outline-none focus-visible:ring-2"
                >
                  <SurfaceIcon s={s} className="size-3.5 shrink-0" />
                  <span className="max-w-32 truncate">{surfaceLabel(s, artefacts)}</span>
                  {s.kind === "jobs" && badge && (
                    <span
                      className={cn(
                        "rounded-full px-1.5 text-[10px] tabular-nums",
                        badge.tone === "amber" && "bg-attention font-semibold text-[color:oklch(0.2_0.02_70)]",
                        badge.tone === "red" && "bg-destructive font-semibold text-white",
                        badge.tone === "plain" && "bg-muted text-muted-foreground",
                      )}
                    >
                      {badge.count}
                    </span>
                  )}
                </button>
                {/* On touch the X takes a full 44px of the tab's width as its own,
                    rather than a hit area spilling onto the label on its left
                    or the next tab 2px off on its right: a stray close is the
                    worse miss. The hit area only adds the height. */}
                <button
                  type="button"
                  aria-label={`Close ${surfaceLabel(s, artefacts)}`}
                  onClick={() => {
                    // Closing the tab is what ends a shell; everything else
                    // only hangs up and leaves it running to reattach to.
                    if (s.termId) endTerminal(s.termId);
                    setPanel((p) => closeSurface(p, s.id));
                  }}
                  className="text-muted-foreground hover:text-foreground focus-visible:ring-ring hit-44 relative flex min-h-8 items-center rounded-r-md py-1 pr-1.5 pl-1 opacity-60 outline-none pointer-coarse:w-11 pointer-coarse:justify-center pointer-coarse:px-0 focus-visible:ring-2 group-hover:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            );
          })}
        </div>

        {/* Outside the scroller: with a row of tabs, a + that scrolled away with
            them would be off screen on a phone. */}
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Open a surface"
                className="text-muted-foreground hover:text-foreground hover:bg-accent/50 focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2"
              >
                <PlusIcon className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => addSurface({ id: "diff", kind: "diff" })}>
                <FileDiffIcon className="size-3.5" /> Diff
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => addSurface({ id: "files", kind: "files" })}>
                <FolderTreeIcon className="size-3.5" /> Files
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => addSurface({ id: "jobs", kind: "jobs" })}>
                <BotIcon className="size-3.5" /> Work
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => addSurface({ id: "artefacts", kind: "artefacts" })}>
                <PackageIcon className="size-3.5" /> Artefacts
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setPanel((p) => openSurface(p, newTerminalSurface(p)))}>
                <TerminalIcon className="size-3.5" /> Terminal
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

        {!inSheet && onToggleExpanded && (
          <IconButton
            label={panelExpanded ? "Restore the panel" : "Expand to full width"}
            onClick={onToggleExpanded}
          >
            {panelExpanded ? <Minimize2Icon /> : <Maximize2Icon />}
          </IconButton>
        )}
        <IconButton label="Close the panel" onClick={onClose}>
          <XIcon />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1">
        {panel.surfaces.length === 0 && (
          <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-[13px]">Nothing open.</p>
            <p className="text-[12px]">Add a surface with the + above.</p>
          </div>
        )}
        {active?.kind === "diff" && (
          <DiffSurface
            threadId={threadId}
            changes={changes}
            loading={changesLoading}
            error={changesError}
            onRefresh={() => void refreshChanges()}
            loadDiff={loadDiff}
            loadCommits={loadCommits}
            findInDiff={findInDiff}
            reveal={reveal}
            onRevealHandled={revealHandled}
            comparison={comparison}
            turn={turn}
            commits={commits}
            onComparisonChange={changeComparison}
            pr={pr}
            onAddComment={onAddComment}
          />
        )}
        {(active?.kind === "files" || active?.kind === "file") && (
          <FileBrowser
            tree={tree}
            loading={treeLoading}
            error={treeError}
            onRefresh={() => void refreshTree(includeIgnored)}
            includeIgnored={includeIgnored}
            onToggleIgnored={toggleIgnored}
            changedPaths={changedPaths}
            selectedPath={active.kind === "file" ? active.path : undefined}
            line={active.kind === "file" ? fileLine : undefined}
            onSelect={selectFile}
            loadFile={loadFile}
          />
        )}
        {active?.kind === "jobs" && <div ref={onWorkSlot} className="flex h-full min-h-0 flex-col" />}
        {active?.kind === "artefacts" && <ArtefactList artefacts={artefacts} onOpen={openArtefact} />}
        {active?.kind === "artefact" &&
          (shownArtefact ? (
            <ArtefactSurface
              key={shownArtefact.id}
              threadId={threadId}
              artefact={shownArtefact}
            />
          ) : (
            <div className="text-muted-foreground flex h-full items-center justify-center px-6 text-center text-[13px]">
              This artefact is not in this thread.
            </div>
          ))}
        {/* Terminals stay mounted while inactive. Unmounting one only hangs
            up — the server keeps the shell — but a mounted one keeps its
            socket and scrollback live, so switching back is instant. */}
        {panel.surfaces
          // newTerminalSurface and loadPanel give every terminal its id.
          .filter((s): s is Surface & { termId: string } => s.kind === "terminal" && !!s.termId)
          .map((s) => (
            <div key={s.id} className={cn("h-full", s.id !== panel.active && "hidden")}>
              <TerminalSurface
                termId={s.termId}
                target={{ thread: threadId }}
                onAddToChat={onAddToChat}
                onOpenPath={onOpenPath}
              />
            </div>
          ))}
      </div>
    </div>
  );
}

/**
 * The right-hand panel: a tabbed surface — diff, files, work, terminal —
 * docked to the right on a desktop and a full-screen sheet on a phone, where a
 * squeezed side panel would leave neither the transcript nor the panel
 * readable.
 */
export function Panel(props: PanelProps) {
  const docked = useDocksPanel();
  const [width, setWidth] = useState(storedPanelWidth);

  // Escape closes the docked panel. The sheet does this for itself.
  useEffect(() => {
    if (!props.open || !docked) return;
    const onKey = (e: KeyboardEvent) => {
      // A dialog, sheet, menu or popover owns Escape first; closing both at
      // once would dismiss something the user was not looking at. Radix
      // prevents the default of the Escape it dismisses a layer with.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("[role=dialog]")) return;
      props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.open, props.onClose, docked]);

  const asideRef = useRef<HTMLElement>(null);
  const startDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    // The layout caps the panel, not this: the chat column keeps a minimum
    // width (App's <main>) and the panel gives way to it, as the window or the
    // sidebar moves too. So the pointer sets what the panel asks for, and the
    // drag ends on what it got: a width dragged past the cap is not kept, to
    // spring back wider when the sidebar closes (unless there is nothing left
    // to measure; see below).
    let asked: number | undefined;
    dragColumnEdge(
      e,
      (x) => {
        asked = Math.max(MIN_WIDTH, window.innerWidth - x);
        setWidth(asked);
      },
      () => {
        if (asked === undefined) return;
        const final = asked;
        // The last move's width may not be laid out yet; measure that one.
        flushSync(() => setWidth(final));
        // Nothing to measure when the panel closed (Escape) or became a sheet
        // mid-drag: keep what was asked for.
        const got = Math.round(asideRef.current?.getBoundingClientRect().width ?? 0);
        const shown = got > 0 ? Math.max(MIN_WIDTH, Math.min(final, got)) : final;
        setWidth(shown);
        // Stored once, when the drag ends, not on every pixel of it.
        localStorage.setItem(WIDTH_KEY, String(shown));
      },
    );
  }, []);

  if (!docked) {
    if (!props.open) return null;
    return (
      <Sheet open onOpenChange={(v) => !v && props.onClose()}>
        <SheetContent
          side="right"
          tabIndex={-1}
          className="w-full gap-0 p-0 sm:max-w-none"
          // The panel header carries its own close button, aligned with the
          // rest of the row.
          showCloseButton={false}
          // Escape in a diff line's comment box cancels the comment. Radix
          // hears it first, and closing the sheet as well would unmount the
          // diff the comment was for.
          onEscapeKeyDown={(e) => {
            if (e.target instanceof Element && e.target.closest("[data-diff-comment]")) e.preventDefault();
          }}
          // Radix otherwise focuses the first control inside, which pops its
          // tooltip open on a touch screen and leaves it there. Focus still
          // has to enter the panel, so it lands on the panel itself.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement | null)?.focus();
          }}
        >
          <SheetTitle className="sr-only">Thread panel</SheetTitle>
          <PanelBody {...props} inSheet />
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      ref={asideRef}
      // Expanded, the panel is the content area: the main column hides and
      // this fills what is left beside the sidebar. Otherwise `width` is what
      // it asks for, and it shrinks from that (below MIN_WIDTH, if it must) so
      // the chat column keeps its minimum: a width stored on a wide screen, or
      // a window or sidebar that changed under it, does not crush the chat.
      style={props.expanded ? undefined : { width }}
      className={cn(
        "relative flex min-w-0 flex-col border-l",
        props.expanded ? "flex-1" : "shrink",
        // Hidden, not unmounted: unmounting would hang up every terminal's
        // shell, and hiding the panel is not closing its tabs.
        !props.open && "hidden",
      )}
      aria-label="Thread panel"
    >
      {!props.expanded && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the panel"
          onPointerDown={startDrag}
          // z-20: the handle overhangs 4px into <main>, whose fades are z-10;
          // below them the hover highlight comes out notched, as the
          // sidebar's did. touch-none: a finger on it resizes (an iPad docks
          // the panel) rather than scrolling the page.
          className="hover:bg-primary/40 absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize touch-none"
        />
      )}
      {/* Docked, it made no entrance for what opens inside it to skip. */}
      <EnteredContext value={false}>
        <PanelBody {...props} />
      </EnteredContext>
    </aside>
  );
}

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Not persisted; the choice still holds for this mount. */
  }
}

/** The stored commit scope, or null for anything that is not one. */
function readCommits(threadId: string): CommitRange | null {
  const raw = readStored(`omniplex.diffCommits:${threadId}`);
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return null;
    const { from, to } = v as Record<string, unknown>;
    return typeof from === "string" && from && typeof to === "string" && to ? { from, to } : null;
  } catch {
    return null;
  }
}

function panelFields(state: ThreadState | null) {
  return {
    artefacts: state?.artefacts ?? NO_ARTEFACTS,
  };
}
