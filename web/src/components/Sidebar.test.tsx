// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DeleteThreadConfirm } from "./DeleteThreadDialog";
import { Sidebar } from "./Sidebar";
import { loadThreadHoverCard } from "./sidebar/ThreadHoverCard";
import { readKeyContext } from "~/app/useKeybindings";
import type { Seen } from "~/app/useReadState";
import { useProjectView } from "~/app/useProjectView";
import { render, viewport } from "~/test/harness";
import type { Agent, Project, ThreadMeta } from "~/protocol";
import { sidebarOrder } from "~/sidebarOrder";

// The dialog loads after the first paint in the app; here it is on hand from
// the first render, so a test can open it and look straight away.
beforeAll(async () => void (await DeleteThreadConfirm.code.load()));

const thread = (id: string, over: Partial<ThreadMeta> = {}): ThreadMeta =>
  ({
    id,
    title: `Thread ${id}`,
    phase: "idle",
    updatedAt: Date.now(),
    cwd: "/tmp/repo",
    harness: "claude",
    projectId: "p1",
    branch: "main",
    ...over,
  }) as ThreadMeta;

const confirmDelete = (id: string) =>
  fireEvent.click(screen.getByRole("button", { name: `Delete thread Thread ${id}` }));
const checkbox = () => screen.queryByRole("checkbox", { name: /Also delete the worktree/ });

type Props = Omit<React.ComponentProps<typeof Sidebar>, "projectView">;

/** The sidebar with its view state held the way App holds it, so stored
    filters and folds load as they would in the app. */
function WithView(props: Props) {
  return <Sidebar {...props} projectView={useProjectView(props.projects)} />;
}

/** A desktop with a mouse: the one place hints are drawn. */
function pointerDesktop() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: /min-width|hover: hover/.test(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function renderSidebar(over: Partial<Props> = {}) {
  const props = {
    threads: [thread("a"), thread("b")],
    activeId: null as string | null,
    status: "online" as const,
    open: true,
    onOpenChange: vi.fn(),
    onSelect: vi.fn(),
    onNewThreadIn: vi.fn(),
    onNew: vi.fn(),
    onNewAssistant: vi.fn(),
    onOpenPalette: vi.fn(),
    showJumpHints: false,
    onDelete: vi.fn(),
    onShowAccess: vi.fn(),
    onShowUsage: vi.fn(),
    onShowSkills: vi.fn(),
    onShowSettings: vi.fn(),
    terminalOpen: false,
    onOpenTerminal: vi.fn(),
    accentOf: () => undefined,
    projects: [] as Project[],
    projectName: () => "repo",
    projectFolders: () => ["/tmp/repo"],
    onSetPinned: vi.fn(),
    onNewProject: vi.fn(),
    onSetUnread: vi.fn(),
    onRename: vi.fn(),
    onCopyLink: vi.fn(),
    onDropFiles: vi.fn(),
    onReorder: vi.fn(),
    onSetAgentPinned: vi.fn(),
    onReorderAgent: vi.fn(),
    backDismiss: false,
    agents: [] as Agent[],
    activeAgentId: null as string | null,
    covered: false,
    seen: null as Seen | null,
    pageOpen: false,
    onOpenAgentRow: vi.fn(),
    onOpenAgent: vi.fn(),
    onAgentAction: vi.fn(),
    onNewAgent: vi.fn(),
    ...over,
  };
  render(<WithView {...props} />);
  return props;
}

/**
 * The same sidebar, but with a threads list the test can change the way the
 * server would — which is the only way to watch a delete finish, because a
 * delete finishes when the thread leaves that list.
 */
function renderLive(threads: ThreadMeta[], over: Partial<Props> = {}) {
  let set: (s: ThreadMeta[]) => void = () => {};
  const props = {
    activeId: null as string | null,
    status: "online" as const,
    open: true,
    onOpenChange: vi.fn(),
    onSelect: vi.fn(),
    onNewThreadIn: vi.fn(),
    onNew: vi.fn(),
    onNewAssistant: vi.fn(),
    onOpenPalette: vi.fn(),
    showJumpHints: false,
    onDelete: vi.fn(() => Promise.resolve()),
    onShowAccess: vi.fn(),
    onShowUsage: vi.fn(),
    onShowSkills: vi.fn(),
    onShowSettings: vi.fn(),
    terminalOpen: false,
    onOpenTerminal: vi.fn(),
    accentOf: () => undefined,
    projects: [] as Project[],
    projectName: () => "repo",
    projectFolders: () => ["/tmp/repo"],
    onSetPinned: vi.fn(),
    onNewProject: vi.fn(),
    onSetUnread: vi.fn(),
    onRename: vi.fn(),
    onCopyLink: vi.fn(),
    onDropFiles: vi.fn(),
    onReorder: vi.fn(),
    onSetAgentPinned: vi.fn(),
    onReorderAgent: vi.fn(),
    backDismiss: false,
    agents: [] as Agent[],
    activeAgentId: null as string | null,
    covered: false,
    seen: null as Seen | null,
    pageOpen: false,
    onOpenAgentRow: vi.fn(),
    onOpenAgent: vi.fn(),
    onAgentAction: vi.fn(),
    onNewAgent: vi.fn(),
    ...over,
  };
  let setOpen: (open: boolean) => void = () => {};
  let bump: () => void = () => {};
  function Live() {
    const [list, setList] = useState(threads);
    const [open, setPanelOpen] = useState(true);
    // State of the parent's own that the sidebar never sees, the way App's
    // transcript and composer are.
    const [, setTick] = useState(0);
    set = setList;
    setOpen = setPanelOpen;
    bump = () => setTick((n) => n + 1);
    return <WithView {...props} threads={list} open={open} />;
  }
  render(<Live />);
  return {
    props,
    serverSays: (next: ThreadMeta[]) => act(() => set(next)),
    setSidebarOpen: (open: boolean) => act(() => setOpen(open)),
    parentRenders: () => act(() => bump()),
  };
}

// Radix marks the rest of the document aria-hidden while a dialog is open, so
// role queries cannot see the rows behind it. The order of the rows is exactly
// what these tests are about, so they read the DOM directly.
const rowOrder = () =>
  Array.from(document.querySelectorAll('[aria-label^="Delete thread"]')).map((el) =>
    el.getAttribute("aria-label")!.replace("Delete thread ", ""),
  );

afterEach(() => vi.unstubAllGlobals());

describe("Sidebar", () => {
  it("offers no collapse control on a phone with nothing selected", () => {
    viewport("phone");
    renderSidebar({ activeId: null });

    expect(screen.getByRole("button", { name: "New thread" })).toBeTruthy();
    // Nothing behind the panel to collapse back to.
    expect(screen.queryByRole("button", { name: "Hide threads" })).toBeNull();
    // And no second, differently-shaped close control in the same corner.
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("offers the collapse control on a phone once a thread is selected", () => {
    viewport("phone");
    renderSidebar({ activeId: "a" });

    expect(screen.getByRole("button", { name: "Hide threads" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("always offers the collapse control when docked", () => {
    viewport("desktop");
    renderSidebar({ activeId: null });

    expect(screen.getByRole("button", { name: "Hide threads" })).toBeTruthy();
  });

  it("fills the viewport on a phone rather than leaving a sliver behind", () => {
    viewport("phone");
    renderSidebar({ activeId: "a" });

    const panel = document.querySelector("[data-slot=sheet-content]");
    expect(panel?.className).toContain("w-screen");
    expect(panel?.className).toContain("max-w-none");
    // The sheet's own base classes cap it at 24rem from `sm` up, which would
    // leave a 384px panel on a landscape phone — still below `md`, so still
    // inside this branch.
    expect(panel?.className).toContain("sm:max-w-none");
  });

  it("closes on Back on a phone when there is something behind it", () => {
    viewport("phone");
    const props = renderSidebar({ activeId: "a", backDismiss: true });
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("stays open on Back on a phone when it is the landing screen", () => {
    viewport("phone");
    const props = renderSidebar({ activeId: null, backDismiss: false });
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });

  describe("terminal button", () => {
    const terminalButton = () => screen.getByRole("button", { name: "Terminal" });

    it("opens the box terminal and leaves a docked sidebar open", () => {
      const props = renderSidebar();
      fireEvent.click(terminalButton());
      expect(props.onOpenTerminal).toHaveBeenCalledOnce();
      expect(props.onOpenChange).not.toHaveBeenCalled();
    });

    it("puts the phone's sheet away as it opens the terminal", () => {
      viewport("phone");
      const props = renderSidebar();
      fireEvent.click(terminalButton());
      expect(props.onOpenTerminal).toHaveBeenCalledOnce();
      expect(props.onOpenChange).toHaveBeenCalledWith(false);
    });

    it("is current while the terminal is open, and the thread behind it is not", () => {
      renderSidebar({ activeId: "a", terminalOpen: true });
      expect(terminalButton().getAttribute("aria-current")).toBe("page");
      expect(document.querySelector('[aria-current="true"]')).toBeNull();
    });

    it("gives the active row back to the thread once the terminal closes", () => {
      renderSidebar({ activeId: "a", terminalOpen: false });
      expect(terminalButton().getAttribute("aria-current")).toBeNull();
      expect(screen.getByRole("button", { name: /^Thread a/ }).getAttribute("aria-current")).toBe("true");
    });

    it("stays on screen when the filter hides every thread", () => {
      const projects = [
        { id: "p1", name: "repo", folders: [] },
        { id: "p2", name: "other", folders: [] },
      ] as unknown as Project[];
      localStorage.setItem("omniplex.projectFilter", JSON.stringify(["p1", "p2"]));
      try {
        const props = renderSidebar({ projects });
        expect(screen.getByText(/hidden by the filter/)).toBeTruthy();
        fireEvent.click(terminalButton());
        expect(props.onOpenTerminal).toHaveBeenCalledOnce();
      } finally {
        localStorage.clear();
      }
    });
  });

  it("copies a thread's link from the row's context menu", async () => {
    const props = renderSidebar();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Thread b/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
    expect(props.onCopyLink).toHaveBeenCalledWith("b");
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("renames a thread in place from the row's pencil", () => {
    const props = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "Rename thread Thread a" }));
    const field = screen.getByRole("textbox", { name: "Thread title" });
    fireEvent.change(field, { target: { value: "Release notes" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onRename).toHaveBeenCalledWith("a", "Release notes");
    // The row is a row again, not a field.
    expect(screen.queryByRole("textbox", { name: "Thread title" })).toBeNull();
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  describe("rendering", () => {
    // A row asks for its harness's accent once each time it renders, so with a
    // harness per thread the calls name exactly the rows that rendered.
    const counted = () => {
      const rendered: string[] = [];
      const accentOf = (harness: string) => {
        rendered.push(harness);
        return undefined;
      };
      const threads = ["a", "b", "c"].map((id, i) => thread(id, { harness: id, position: i }));
      const live = renderLive(threads, { accentOf });
      rendered.length = 0;
      return { ...live, threads, rendered };
    };

    it("renders no row when the parent renders for something else", () => {
      const { parentRenders, rendered } = counted();
      parentRenders();
      parentRenders();
      expect(rendered).toEqual([]);
      expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);
    });

    it("renders only the row whose thread changed", () => {
      const { serverSays, threads, rendered } = counted();
      const [a, b, c] = threads;
      serverSays([a, { ...b, title: "Renamed" }, c]);
      expect(rendered).toEqual(["b"]);
      expect(rowOrder()).toEqual(["Thread a", "Renamed", "Thread c"]);
    });
  });

  describe("reordering", () => {
    const ordered = [
      thread("a", { position: 0 }),
      thread("b", { position: 1 }),
      thread("c", { position: 2 }),
    ];

    const startReordering = async () => {
      fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter threads/ }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reorder list" }));
    };

    it("swaps the row's controls for a grip, and a tap opens nothing until Done", async () => {
      viewport("phone");
      const props = renderSidebar({ threads: ordered });
      expect(screen.queryByRole("button", { name: /^Move thread/ })).toBeNull();
      await startReordering();

      expect(screen.queryByRole("button", { name: /^Delete thread/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Rename thread/ })).toBeNull();
      expect(screen.getAllByRole("button", { name: /^Move thread/ })).toHaveLength(3);
      fireEvent.click(screen.getByText("Thread a"));
      expect(props.onSelect).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.queryByRole("button", { name: /^Move thread/ })).toBeNull();
      fireEvent.click(screen.getByText("Thread a"));
      expect(props.onSelect).toHaveBeenCalledWith("a");
    });

    it("steps a row with the arrow keys on its grip, writing only that row", async () => {
      const props = renderSidebar({ threads: ordered });
      await startReordering();

      fireEvent.keyDown(screen.getByRole("button", { name: "Move thread Thread a" }), {
        key: "ArrowDown",
      });
      expect(props.onReorder).toHaveBeenLastCalledWith("a", 1.5);
      fireEvent.keyDown(screen.getByRole("button", { name: "Move thread Thread a" }), {
        key: "ArrowUp",
      });
      // Already on top: nowhere to go, nothing sent.
      expect(props.onReorder).toHaveBeenCalledTimes(1);
    });
  });

  describe("dropping files on a row", () => {
    const one = new File(["a"], "one.png", { type: "image/png" });
    const two = new File(["b"], "two.pdf", { type: "application/pdf" });
    const files = (list: File[]) => ({
      dataTransfer: { types: ["Files"], files: list, dropEffect: "" },
    });
    // The pointer is over the row's title; the events bubble to the row.
    const over = (id: string) => screen.getByText(`Thread ${id}`);
    const dropOn = (id: string, init: object) => {
      fireEvent.dragEnter(over(id), init);
      fireEvent.dragOver(over(id), init);
      return fireEvent.drop(over(id), init);
    };

    it("hands every dropped file to the row's own thread", () => {
      const props = renderSidebar();
      const uncancelled = dropOn("b", files([one, two]));
      expect(uncancelled).toBe(false);
      expect(props.onDropFiles).toHaveBeenCalledTimes(1);
      expect(props.onDropFiles).toHaveBeenCalledWith("b", [one, two]);
    });

    it("leaves a drag carrying no files to the browser", () => {
      const props = renderSidebar();
      const uncancelled = dropOn("b", { dataTransfer: { types: ["text/plain"], files: [], dropEffect: "" } });
      expect(uncancelled).toBe(true);
      expect(props.onDropFiles).not.toHaveBeenCalled();
    });

    it("hands nothing on when the drop carries no files after all", () => {
      const props = renderSidebar();
      dropOn("b", files([]));
      expect(props.onDropFiles).not.toHaveBeenCalled();
    });

    // The window's guard refuses what a row does not take (useFileDrop), so
    // a refusing row leaves the drag uncancelled for it.
    it("refuses files on a thread whose composer would", () => {
      const props = renderSidebar({ threads: [thread("a"), thread("b", { phase: "closed" })] });
      expect(dropOn("b", files([one]))).toBe(true);
      expect(props.onDropFiles).not.toHaveBeenCalled();
    });

    it("still takes files on a thread whose workspace is being prepared", () => {
      const props = renderSidebar({
        threads: [thread("a"), thread("b", { phase: "provisioning" })],
      });
      dropOn("b", files([one]));
      expect(props.onDropFiles).toHaveBeenCalledWith("b", [one]);
    });

    it("refuses files while the rows are being reordered", async () => {
      const props = renderSidebar({
        threads: [thread("a", { position: 0 }), thread("b", { position: 1 })],
      });
      fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter threads/ }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reorder list" }));

      expect(dropOn("b", files([one]))).toBe(true);
      expect(props.onDropFiles).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      dropOn("b", files([one]));
      expect(props.onDropFiles).toHaveBeenCalledWith("b", [one]);
    });
  });

  describe("hover card", () => {
    const card = () => document.querySelector("[data-slot=thread-hover-card]");
    const row = (id: string) => screen.getByRole("button", { name: new RegExp(`^Thread ${id}`) });
    const long = thread("a", {
      attention: "needs_permission",
      branch: "issue/369-thread-hover-card-in-the-sidebar-with-a-long-name",
      cwd: "/home/me/code/repo/.worktrees/issue-369",
      model: "claude-opus-5-5",
    });

    // Fetched on the first hover in the app; here, before the clock is faked.
    beforeAll(async () => void (await loadThreadHoverCard()));
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** A mouse comes to rest on the row and stays past the delay. */
    const rest = (el: Element) => {
      fireEvent.pointerMove(el, { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(600));
    };

    it("opens on a resting mouse with what the row has no room for", () => {
      pointerDesktop();
      renderSidebar({ threads: [long] });
      fireEvent.pointerMove(row("a"), { pointerType: "mouse" });
      // A pointer passing over the list opens nothing.
      act(() => vi.advanceTimersByTime(300));
      expect(card()).toBeNull();
      act(() => vi.advanceTimersByTime(300));

      const c = card()!;
      expect(c.textContent).toContain("Waiting for permission");
      expect(c.textContent).toContain(long.branch);
      // The project names the group; the path tells its worktrees apart.
      expect(c.textContent).toContain("repo");
      expect(c.textContent).toContain(long.cwd);
    });

    it("waits out the delay on every row, even straight after another's tooltip", () => {
      pointerDesktop();
      renderSidebar({ threads: [long, thread("b")] });
      rest(row("a"));
      expect(card()).not.toBeNull();
      fireEvent.pointerLeave(row("a"), { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(50));

      fireEvent.pointerMove(row("b"), { pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(100));
      expect(card()?.textContent ?? "").not.toContain("Thread b");
    });

    it("closes when the row is pressed, and the row still opens", () => {
      pointerDesktop();
      const props = renderSidebar({ threads: [long] });
      rest(row("a"));
      expect(card()).not.toBeNull();

      fireEvent.pointerDown(row("a"), { button: 0, pointerType: "mouse" });
      fireEvent.click(row("a"));
      expect(card()).toBeNull();
      expect(props.onSelect).toHaveBeenCalledWith("a");
    });

    it("opens for nothing but a pointer on the row: focus alone does not", () => {
      pointerDesktop();
      renderSidebar({ threads: [long] });
      // The window regaining focus, or a menu handing it back, with the
      // pointer somewhere else.
      fireEvent.focus(row("a"));
      act(() => vi.advanceTimersByTime(600));
      expect(card()).toBeNull();
    });

    it("says new only for a thread that is not the one on screen", () => {
      pointerDesktop();
      const unreadStop = { attention: "needs_prompt" as const, headSeq: 9, lastViewedSeq: 4, doneSeq: 9 };
      renderSidebar({ threads: [thread("a", unreadStop), thread("b", unreadStop)], activeId: "a" });
      rest(row("a"));
      expect(card()!.textContent).not.toContain("new since");
      fireEvent.pointerLeave(row("a"), { pointerType: "mouse" });
      rest(row("b"));
      expect(card()!.textContent).toContain("new since");
    });

    it("calls a failed workspace failed, not new, as its row does", () => {
      pointerDesktop();
      renderSidebar({
        threads: [thread("a", { attention: "failed", headSeq: 9, lastViewedSeq: 4 })],
      });
      rest(row("a"));
      expect(card()!.textContent).not.toContain("new since");
    });

    it("never renders on a screen without hover", () => {
      viewport("phone");
      renderSidebar({ threads: [long] });
      rest(row("a"));
      expect(card()).toBeNull();
    });

    it("never renders in a window too narrow to dock the sidebar, mouse or not", () => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: /hover: hover/.test(query),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }));
      renderSidebar({ threads: [long] });
      rest(row("a"));
      expect(card()).toBeNull();
    });

    it("previews nothing in reorder mode", async () => {
      pointerDesktop();
      renderSidebar({ threads: [long] });
      fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter threads/ }), {
        button: 0,
        ctrlKey: false,
      });
      act(() => vi.advanceTimersByTime(50));
      fireEvent.click(screen.getByRole("menuitem", { name: "Reorder list" }));
      rest(row("a"));
      expect(card()).toBeNull();
    });
  });

  it("starts a project from the header", () => {
    const props = renderSidebar({ activeId: null });
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(props.onNewProject).toHaveBeenCalled();
  });

  it("starts an assistant chat, or a private one, from the sparkles menu", async () => {
    const props = renderSidebar({ activeId: null });
    const pick = async (name: string) => {
      fireEvent.pointerDown(screen.getByRole("button", { name: "New assistant chat" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    };
    await pick("Private chat");
    expect(props.onNewAssistant).toHaveBeenLastCalledWith(true);
    await pick("Assistant chat");
    expect(props.onNewAssistant).toHaveBeenLastCalledWith(false);
  });

  it("offers the worktree removal as a checkbox, ticked for one omniplex provisioned", () => {
    const managed = thread("a", { workspaceMode: "managed", cwd: "/tmp/repo/.worktrees/a" });
    const props = renderSidebar({ threads: [managed], activeId: "a" });

    confirmDelete("a");
    const box = checkbox();
    expect(box).not.toBeNull();
    expect(box!.getAttribute("data-state")).toBe("checked");
    expect(screen.getByText("/tmp/repo/.worktrees/a")).toBeTruthy();
    // Branches are never deleted, and the copy says so.
    expect(screen.getByText(/is kept either way/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", true);
  });

  it("keeps the worktree when the box is unticked", () => {
    const managed = thread("a", { workspaceMode: "managed", cwd: "/tmp/repo/.worktrees/a" });
    const props = renderSidebar({ threads: [managed], activeId: "a" });

    confirmDelete("a");
    fireEvent.click(checkbox()!);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });

  it("defaults a borrowed worktree to staying, and says omniplex did not make it", () => {
    const borrowed = thread("a", { workspaceMode: "borrowed", cwd: "/tmp/elsewhere" });
    const props = renderSidebar({ threads: [borrowed], activeId: "a" });

    confirmDelete("a");
    expect(checkbox()!.getAttribute("data-state")).toBe("unchecked");
    expect(screen.getByText(/omniplex did not create this worktree/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });

  it("does not offer removal while another thread is still in the worktree", () => {
    const shared = { workspaceMode: "managed", cwd: "/tmp/repo/.worktrees/a" };
    const props = renderSidebar({
      threads: [thread("a", shared), thread("b", shared)],
      activeId: "a",
    });

    confirmDelete("a");
    expect(checkbox()).toBeNull();
    expect(screen.getByText(/1 other thread/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });

  it("tells a main-checkout thread its checkout is untouched, and offers no box", () => {
    const props = renderSidebar({
      threads: [thread("a", { workspaceMode: "local" })],
      activeId: "a",
    });

    confirmDelete("a");
    expect(checkbox()).toBeNull();
    expect(screen.getByText(/checkout is left untouched/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });

  it("offers no removal for a managed thread that never got a worktree", () => {
    // Provisioning failed before `git worktree add` ran, so cwd is still the
    // project root — which the server refuses to remove.
    const props = renderSidebar({
      threads: [thread("a", { workspaceMode: "managed", phase: "provision_failed" })],
      activeId: "a",
    });

    confirmDelete("a");
    expect(checkbox()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });

  it("counts a closed thread as still referencing the worktree", () => {
    const shared = { workspaceMode: "managed", cwd: "/tmp/repo/.worktrees/a" };
    const props = renderSidebar({
      threads: [thread("a", shared), thread("b", { ...shared, phase: "closed" })],
      activeId: "a",
    });

    confirmDelete("a");
    // omniplex still knows of b and b still names that path.
    expect(checkbox()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);
  });
  it("keeps the dialog open, and says so, until the delete actually finishes", () => {
    const { props, serverSays } = renderLive([thread("a"), thread("b")]);

    confirmDelete("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("a", false);

    // The server has only accepted the request; the workspace is still coming
    // down. Closing here would be claiming the thread is already gone.
    expect(screen.getByRole("button", { name: /Deleting/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);

    serverSays([thread("b")]);
    expect(screen.queryByRole("button", { name: /Deleting/ })).toBeNull();
  });

  it("leaves the row where it is when the server bumps it while it cleans up", () => {
    const { serverSays } = renderLive([thread("a"), thread("b"), thread("c")]);
    expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);

    confirmDelete("b");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    // Entering "cleaning" restamps the thread, and the list is newest-first,
    // so the server now sends it back at the top. The row does not move.
    serverSays([
      thread("b", { phase: "cleaning", updatedAt: Date.now() + 1000 }),
      thread("a"),
      thread("c"),
    ]);
    expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);
  });

  it("holds the row in place for its exit animation, then drops it", () => {
    vi.useFakeTimers();
    try {
      const { serverSays } = renderLive([thread("a"), thread("b"), thread("c")]);

      confirmDelete("b");
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      serverSays([thread("a"), thread("c")]);

      // Still there, in its own place, collapsing.
      expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);
      const row = document.querySelector('[aria-label="Delete thread Thread b"]')!;
      expect(row.closest(".grid")!.className).toContain("grid-rows-[0fr]");

      act(() => vi.advanceTimersByTime(500));
      expect(rowOrder()).toEqual(["Thread a", "Thread c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting when the teardown fails, so the force-delete prompt is reachable", () => {
    const { serverSays } = renderLive([thread("a"), thread("b")]);

    confirmDelete("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    serverSays([thread("a", { phase: "cleanup_failed" }), thread("b")]);

    expect(screen.queryByRole("button", { name: /Deleting/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("closes the dialog when the server refuses the delete", async () => {
    const onDelete = vi.fn(() => Promise.reject(new Error("nope")));
    renderLive([thread("a")], { onDelete });

    confirmDelete("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await act(async () => {});

    expect(screen.queryByRole("button", { name: /Deleting/ })).toBeNull();
    expect(rowOrder()).toEqual(["Thread a"]);
  });

  it("holds the window while the delete runs, and lets go once the wait is abnormal", () => {
    vi.useFakeTimers();
    try {
      renderLive([thread("a"), thread("b")]);
      confirmDelete("a");
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));

      // Escape would otherwise close it over a delete the user cannot see the
      // progress of anywhere else.
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(screen.getByRole("button", { name: /Deleting/ })).toBeTruthy();

      // A deprovision hook can hang forever; the dialog admits it and offers
      // the way out it was withholding.
      act(() => vi.advanceTimersByTime(11_000));
      expect(screen.getByText(/taking longer than usual/)).toBeTruthy();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(screen.queryByRole("button", { name: /Deleting/ })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles the worktree answer once it has been sent", () => {
    const managed = thread("a", { workspaceMode: "managed", cwd: "/tmp/repo/.worktrees/a" });
    renderLive([managed, thread("b")]);

    confirmDelete("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    // The request has already gone with the box ticked; unticking it now would
    // only make the dialog lie about what is happening on disk.
    expect(checkbox()!.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /Deleting worktree/ })).toBeTruthy();
  });

  it("keeps the delete on screen when the sidebar closes under it", () => {
    // On a phone, deleting a row selects it, and selecting closes the sheet —
    // which used to take the dialog, the pinned order and the animation with
    // it, because they lived inside the list.
    viewport("phone");
    const { serverSays, setSidebarOpen } = renderLive([thread("a"), thread("b")]);

    confirmDelete("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    setSidebarOpen(false);
    expect(screen.getByRole("button", { name: /Deleting/ })).toBeTruthy();

    serverSays([thread("b")]);
    expect(screen.queryByRole("button", { name: /Deleting/ })).toBeNull();
  });

  describe("pinned", () => {
    const projects = [
      { id: "p1", name: "omniplex", defaults: {}, folders: [], createdAt: 1, updatedAt: 1 },
      { id: "p2", name: "worksauce", defaults: {}, folders: [], createdAt: 1, updatedAt: 1 },
    ] as Project[];
    const header = (name: string, count: number) =>
      screen.queryByRole("button", { name: `${name}, ${count} thread${count === 1 ? "" : "s"}` });
    // In the user's order, the way the server sends them.
    const mixed = [
      thread("a", { projectId: "p1", position: 0 }),
      thread("b", { projectId: "p2", position: 1, pinned: true }),
      thread("c", { projectId: "p1", position: 2 }),
      thread("d", { projectId: "p1", position: 3, pinned: true }),
    ];

    afterEach(() => localStorage.clear());

    it("lifts pinned threads out of their groups into a section on top, in the user's order", () => {
      renderSidebar({ threads: mixed, projects });

      expect(header("Pinned", 2)).toBeTruthy();
      // "worksauce" has nothing left once its only thread is pinned.
      expect(header("worksauce", 1)).toBeNull();
      expect(header("omniplex", 2)).toBeNull();
      expect(rowOrder()).toEqual(["Thread b", "Thread d", "Thread a", "Thread c"]);
    });

    it("gives the flat list under Pinned a header of its own", () => {
      renderSidebar({ threads: mixed, projects: [projects[0]] });
      expect(header("Pinned", 2)).toBeTruthy();
      expect(header("Threads", 2)).toBeTruthy();
      expect(rowOrder()).toEqual(["Thread b", "Thread d", "Thread a", "Thread c"]);
    });

    it("has no Pinned section when nothing on screen is pinned", () => {
      localStorage.setItem("omniplex.projectFilter", JSON.stringify(["p2"]));
      renderSidebar({
        threads: [mixed[0], mixed[1], mixed[2]],
        projects,
      });
      expect(header("Pinned", 1)).toBeNull();
      expect(header("Threads", 2)).toBeNull();
      expect(rowOrder()).toEqual(["Thread a", "Thread c"]);
    });

    it("keeps a hidden project's pinned threads hidden", () => {
      localStorage.setItem("omniplex.projectFilter", JSON.stringify(["p2"]));
      renderSidebar({ threads: mixed, projects });
      expect(header("Pinned", 1)).toBeTruthy();
      expect(rowOrder()).toEqual(["Thread d", "Thread a", "Thread c"]);
    });

    it("pins and unpins from the row without opening the thread", () => {
      const props = renderSidebar({ threads: mixed, projects });
      fireEvent.click(screen.getByRole("button", { name: "Pin thread Thread a" }));
      expect(props.onSetPinned).toHaveBeenLastCalledWith("a", true);
      fireEvent.click(screen.getByRole("button", { name: "Unpin thread Thread b" }));
      expect(props.onSetPinned).toHaveBeenLastCalledWith("b", false);
      expect(props.onSelect).not.toHaveBeenCalled();
    });

    it("pins and unpins from the row's context menu", async () => {
      const props = renderSidebar({ threads: mixed, projects });
      fireEvent.contextMenu(screen.getByRole("button", { name: /^Thread a/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Pin" }));
      expect(props.onSetPinned).toHaveBeenLastCalledWith("a", true);
      fireEvent.contextMenu(screen.getByRole("button", { name: /^Thread b/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin" }));
      expect(props.onSetPinned).toHaveBeenLastCalledWith("b", false);
    });

    it("reorders inside Pinned against the pinned neighbours only", async () => {
      const props = renderSidebar({ threads: mixed, projects });
      fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter threads/ }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reorder list" }));

      // "c" sits between them in the whole list; it is not in this run.
      fireEvent.keyDown(screen.getByRole("button", { name: "Move thread Thread b" }), {
        key: "ArrowDown",
      });
      expect(props.onReorder).toHaveBeenLastCalledWith("b", 4);
      fireEvent.keyDown(screen.getByRole("button", { name: "Move thread Thread d" }), {
        key: "ArrowUp",
      });
      expect(props.onReorder).toHaveBeenLastCalledWith("d", 0);
    });

    it("folds a departing pinned row away inside Pinned, taking the section with it", () => {
      vi.useFakeTimers();
      try {
        const { serverSays } = renderLive([
          thread("a", { pinned: true }),
          thread("b"),
          thread("c"),
        ]);

        confirmDelete("a");
        fireEvent.click(screen.getByRole("button", { name: "Delete" }));
        serverSays([thread("b"), thread("c")]);

        expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);
        const section = header("Pinned", 1)!.closest(".grid")!;
        expect(section.className).toContain("grid-rows-[0fr]");

        act(() => vi.advanceTimersByTime(500));
        expect(rowOrder()).toEqual(["Thread b", "Thread c"]);
        expect(header("Pinned", 1)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
  describe("projects", () => {
    const projects = [
      { id: "p1", name: "omniplex", defaults: {}, folders: [], createdAt: 1, updatedAt: 1 },
      { id: "p2", name: "worksauce", defaults: {}, folders: [], createdAt: 1, updatedAt: 1 },
    ] as Project[];
    // In the user's order, the way the server sends them.
    const mixed = [
      thread("a", { projectId: "p2" }),
      thread("b", { projectId: "p1" }),
      thread("c", { projectId: "p2" }),
    ];
    const header = (name: string, count: number) =>
      screen.queryByRole("button", { name: `${name}, ${count} thread${count === 1 ? "" : "s"}` });

    afterEach(() => localStorage.clear());

    it("groups under headers once two projects have threads on screen", () => {
      renderSidebar({ threads: mixed, projects });

      // "omniplex" leads because it leads the projects, though "worksauce"
      // has the first thread.
      expect(header("worksauce", 2)).toBeTruthy();
      expect(header("omniplex", 1)).toBeTruthy();
      expect(rowOrder()).toEqual(["Thread b", "Thread a", "Thread c"]);
    });

    it("lists every project's threads flat, in the user's order, with grouping off", async () => {
      renderSidebar({ threads: mixed, projects });
      fireEvent.pointerDown(screen.getByRole("button", { name: "Filter threads" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Group by project" }));

      expect(header("worksauce", 2)).toBeNull();
      expect(header("omniplex", 1)).toBeNull();
      expect(rowOrder()).toEqual(["Thread a", "Thread b", "Thread c"]);
    });

    it("shows no header when every thread on screen is one project's", () => {
      renderSidebar({ threads: [thread("a"), thread("b")], projects });
      expect(header("omniplex", 2)).toBeNull();
      expect(rowOrder()).toEqual(["Thread a", "Thread b"]);
    });

    it("drops the grouping when the filter leaves one project populated", () => {
      localStorage.setItem("omniplex.projectFilter", JSON.stringify(["p2"]));
      renderSidebar({ threads: mixed, projects });

      expect(rowOrder()).toEqual(["Thread b"]);
      expect(header("omniplex", 1)).toBeNull();
      expect(screen.getByRole("button", { name: "Filter threads, 1 hidden" })).toBeTruthy();
    });

    it("offers no project choices when there is nothing to choose between", async () => {
      renderSidebar({ threads: mixed, projects: [projects[0]] });
      fireEvent.pointerDown(screen.getByRole("button", { name: "Filter threads" }), {
        button: 0,
        ctrlKey: false,
      });
      await screen.findByRole("menu");
      expect(screen.queryByRole("menuitemcheckbox", { name: "All projects" })).toBeNull();
    });

    it("folds a group shut, and remembers it", () => {
      renderSidebar({ threads: mixed, projects });

      fireEvent.click(header("worksauce", 2)!);
      // The header stays — it is the way back — but its rows are gone.
      expect(header("worksauce", 2)).toBeTruthy();
      expect(rowOrder()).toEqual(["Thread b"]);
      expect(localStorage.getItem("omniplex.projectCollapsed")).toBe(JSON.stringify(["p2"]));
    });

    it("comes back folded exactly where it was left", () => {
      localStorage.setItem("omniplex.projectCollapsed", JSON.stringify(["p1"]));
      renderSidebar({ threads: mixed, projects });

      expect(rowOrder()).toEqual(["Thread a", "Thread c"]);
      expect(header("omniplex", 1)!.getAttribute("aria-expanded")).toBe("false");
      expect(header("worksauce", 2)!.getAttribute("aria-expanded")).toBe("true");
    });

    it("ignores a stored id whose project has since been removed", () => {
      localStorage.setItem("omniplex.projectFilter", JSON.stringify(["p2"]));
      renderSidebar({ threads: mixed, projects: [projects[0]] });
      // The orphaned threads come back, grouped after the projects that exist.
      expect(rowOrder()).toEqual(["Thread b", "Thread a", "Thread c"]);
    });
  });

  describe("header", () => {
    it("asks where a new thread goes, and skips the question on shift-click", () => {
      const props = renderSidebar();
      fireEvent.click(screen.getByRole("button", { name: "New thread" }));
      expect(props.onNewThreadIn).toHaveBeenCalledTimes(1);
      expect(props.onNew).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "New thread" }), { shiftKey: true });
      expect(props.onNew).toHaveBeenCalledTimes(1);
      expect(props.onNewThreadIn).toHaveBeenCalledTimes(1);
    });

    it.each(["desktop", "phone"] as const)("opens the palette from the header on a %s", (kind) => {
      viewport(kind);
      const props = renderSidebar();
      fireEvent.click(screen.getByRole("button", { name: "Search threads and commands" }));
      expect(props.onOpenPalette).toHaveBeenCalledTimes(1);
    });

    it("leaves the shortcuts working while the phone sheet is open", () => {
      viewport("phone");
      renderSidebar({ activeId: "a" });
      expect(screen.getByRole("dialog")).toBeTruthy();
      const ctx = readKeyContext({
        paletteOpen: false,
        helpOpen: false,
        threadOpen: true,
        transcriptShown: true,
        turnRunning: false,
        panelOpen: false,
      });
      expect(ctx.dialogOpen).toBe(false);
    });
  });

  describe("jump hints", () => {
    const projects = [
      { id: "p1", name: "omniplex", defaults: {}, folders: [], createdAt: 2, updatedAt: 1 },
      { id: "p2", name: "worksauce", defaults: {}, folders: [], createdAt: 1, updatedAt: 1 },
    ] as Project[];
    // Twelve threads across two projects, two pinned: more rows than digits.
    const many = Array.from({ length: 12 }, (_, i) =>
      thread(String.fromCharCode(97 + i), {
        projectId: i % 3 === 0 ? "p2" : "p1",
        pinned: i === 4 || i === 9,
        position: i,
      }),
    );
    // Each row's title and the digit on it, top to bottom.
    const hints = () =>
      Array.from(document.querySelectorAll('[aria-label^="Delete thread"]')).map((del) => {
        const row = del.closest(".group")!;
        const chord = row.querySelector("[data-slot=kbd-chord]");
        return [
          row.querySelector(".truncate")!.textContent,
          chord ? chord.lastElementChild!.textContent : null,
        ] as const;
      });

    beforeEach(() => {
      pointerDesktop();
      vi.stubGlobal("omniplexDesktop", { platform: "darwin" });
    });
    afterEach(() => localStorage.clear());

    it("numbers the first nine rows in the order the shortcuts walk", () => {
      // A folded group's rows are skipped by the digits as they are on screen.
      localStorage.setItem("omniplex.projectCollapsed", JSON.stringify(["p2"]));
      renderSidebar({ threads: many, projects, showJumpHints: true });

      const order = sidebarOrder(many, projects, {
        hidden: new Set(),
        collapsed: new Set(["p2"]),
        grouped: true,
      }).map((s) => s.title);
      const shown = hints();
      expect(shown.map(([title]) => title)).toEqual(order);
      expect(shown.map(([, digit]) => digit)).toEqual(
        order.map((_, i) => (i < 9 ? String(i + 1) : null)),
      );
    });

    it("shows no digits until the modifier is held", () => {
      renderSidebar({ threads: many, projects, showJumpHints: false });
      expect(hints().some(([, digit]) => digit !== null)).toBe(false);
    });

    it("shows no digits in a browser tab, where they open nothing", () => {
      vi.stubGlobal("omniplexDesktop", undefined);
      renderSidebar({ threads: many, projects, showJumpHints: true });
      expect(hints().some(([, digit]) => digit !== null)).toBe(false);
    });
  });
});

describe("delegated threads", () => {
  afterEach(() => localStorage.clear());

  const rowOf = (id: string) => screen.getByRole("button", { name: new RegExp(`^Thread ${id}`) });
  const spins = (id: string) => within(rowOf(id)).queryByRole("status", { name: "Working" }) !== null;
  // The rollup chips' group, among the row's other images (the harness mark).
  const chips = (id: string) =>
    within(rowOf(id))
      .queryAllByRole("img")
      .map((el) => el.getAttribute("aria-label") ?? "")
      .find((l) => /^\d+ (needs you|failed|running|watching)/.test(l)) ?? "";
  const caret = (id: string) => screen.queryByRole("button", { name: `Delegated threads of Thread ${id}` });
  const listed = () =>
    within(screen.getByRole("group", { name: "Delegated threads" }))
      .queryAllByRole("button")
      .map((b) => b.textContent);

  it("keeps a child off the list while its parent is listed, and flags the parent when the child needs you", () => {
    renderSidebar({
      threads: [
        thread("a"),
        thread("kid", { parentId: "a", attention: "needs_permission" }),
        thread("orphan", { parentId: "gone" }),
      ],
    });
    expect(screen.queryByRole("button", { name: /^Thread kid/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Thread orphan/ })).toBeTruthy();
    expect(chips("a")).toBe("1 needs you");
  });

  it("spins the parent's ring while only a delegated thread is busy", () => {
    renderSidebar({
      threads: [thread("a", { attention: "needs_prompt" }), thread("kid", { parentId: "a", attention: "working" })],
    });
    expect(spins("a")).toBe(true);
    expect(chips("a")).toBe("1 running");
  });

  it("spins it for a grandchild's subagent too", () => {
    renderSidebar({
      threads: [
        thread("a"),
        thread("kid", { parentId: "a" }),
        thread("grand", { parentId: "kid", work: { a: 2 } }),
      ],
    });
    expect(spins("a")).toBe(true);
  });

  it("leaves the ring still for shells and monitors, and shows them muted", () => {
    renderSidebar({
      threads: [
        thread("a", { attention: "needs_prompt", work: { s: 1, m: 1 } }),
        thread("kid", { parentId: "a", attention: "needs_prompt", work: { s: 2 } }),
      ],
    });
    expect(spins("a")).toBe(false);
    expect(chips("a")).toBe("4 watching");
  });

  it("counts the delegated threads that failed or ask on the parent", () => {
    renderSidebar({
      threads: [
        thread("a"),
        thread("k1", { parentId: "a", turnFailed: true, failSeq: 2, lastViewedSeq: 1 }),
        thread("recovered", { parentId: "a", failSeq: 0, lastViewedSeq: 1 }),
        thread("k2", { parentId: "a", attention: "needs_answer" }),
      ],
    });
    expect(chips("a")).toBe("2 needs you");
  });

  describe("children disclosure", () => {
    const family = [
      thread("a"),
      thread("done", { parentId: "a", title: "Done kid", attention: "needs_prompt", createdAt: 1 }),
      thread("run", { parentId: "a", title: "Busy kid", attention: "working", createdAt: 2 }),
      thread("ask", { parentId: "a", title: "Asking kid", attention: "needs_permission", createdAt: 3 }),
      thread("bad", { parentId: "a", title: "Broken kid", attention: "needs_prompt", turnFailed: true, failSeq: 2, lastViewedSeq: 1, createdAt: 4 }),
      thread("b"),
      thread("b-kid", { parentId: "b", attention: "working" }),
    ];

    it("is closed by default and opens on the caret, listing only live, waiting and failed children", () => {
      renderSidebar({ threads: family });
      expect(screen.queryByRole("group", { name: "Delegated threads" })).toBeNull();
      expect(caret("a")!.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(caret("a")!);
      expect(caret("a")!.getAttribute("aria-expanded")).toBe("true");
      // Worst first: waiting, failed, running. The done one is only counted.
      expect(listed()).toEqual([
        expect.stringContaining("Asking kid"),
        expect.stringContaining("Broken kid"),
        expect.stringContaining("Busy kid"),
      ]);
      expect(screen.getByText("+1 done")).toBeTruthy();
    });

    it("opens the child that is tapped", () => {
      const props = renderSidebar({ threads: family });
      fireEvent.click(caret("a")!);
      fireEvent.click(screen.getByRole("button", { name: /^Busy kid/ }));
      expect(props.onSelect).toHaveBeenCalledWith("run");
    });

    it("remembers which parents are open, each on its own", () => {
      renderSidebar({ threads: family });
      fireEvent.click(caret("a")!);
      cleanup();

      renderSidebar({ threads: family });
      expect(caret("a")!.getAttribute("aria-expanded")).toBe("true");
      expect(caret("b")!.getAttribute("aria-expanded")).toBe("false");
      expect(screen.getAllByRole("group", { name: "Delegated threads" })).toHaveLength(1);
    });

    it("offers no caret when every child is done", () => {
      renderSidebar({ threads: [thread("a"), thread("kid", { parentId: "a", attention: "needs_prompt" })] });
      expect(caret("a")).toBeNull();
    });

    it("works at phone width, in the drawer", () => {
      viewport("phone");
      const props = renderSidebar({ threads: family });
      fireEvent.click(caret("a")!);
      fireEvent.click(screen.getByRole("button", { name: /^Asking kid/ }));
      expect(props.onSelect).toHaveBeenCalledWith("ask");
    });
  });

  it("spins a parent while a child works, unless the parent has news of its own", () => {
    const parent = { attention: "needs_prompt" as const, headSeq: 9, lastViewedSeq: 5 };
    const kid = thread("kid", { parentId: "a", attention: "working" });
    renderSidebar({ threads: [thread("a", parent), kid] });
    const row = () => screen.getByRole("button", { name: /^Thread a/ });
    expect(within(row()).getByLabelText("Working")).toBeTruthy();
    expect(within(row()).queryByLabelText("New since you last looked")).toBeNull();
    cleanup();
    // A done the server raised past a child made for an earlier request.
    renderSidebar({ threads: [thread("a", { ...parent, doneSeq: 9 }), kid] });
    expect(within(row()).getByLabelText("New since you last looked")).toBeTruthy();
  });

  it("keeps a parent's own unread done heavy beside a child's wait", () => {
    renderSidebar({
      threads: [
        thread("a", { attention: "needs_prompt", headSeq: 9, lastViewedSeq: 5, doneSeq: 9 }),
        thread("kid", { parentId: "a", attention: "needs_answer" }),
      ],
    });
    const row = screen.getByRole("button", { name: /^Thread a/ });
    expect(within(row).getByLabelText(/needs you/i)).toBeTruthy();
    expect(within(row).getByText("Thread a").className).toContain("font-semibold");
  });
});

// Covered (by a phone's drawer, Settings or the panel) the open thread is not
// being read, so a turn that ends there is news; uncovered, it is on screen.
describe("the open thread's row", () => {
  const doneUnread = { attention: "needs_prompt" as const, headSeq: 9, lastViewedSeq: 4, doneSeq: 9 };
  const threads = [thread("a", doneUnread), thread("b")];
  const row = () => screen.getByRole("button", { name: /^Thread a/ });
  const badged = () => within(row()).queryByLabelText("New since you last looked") !== null;

  it("announces a done nobody has read while the thread is covered", () => {
    viewport("phone");
    renderSidebar({ threads, activeId: "a", covered: true });
    expect(badged()).toBe(true);
    expect(within(row()).getByText("Thread a").className).toContain("font-semibold");
  });

  it("announces it beside a desktop's Settings or full-width panel too", () => {
    viewport("desktop");
    renderSidebar({ threads, activeId: "a", covered: true });
    expect(badged()).toBe(true);
  });

  it("stays quiet when the user saw the turn end before it was covered", () => {
    // The read is still on its way: the server's cursor lags what was seen.
    viewport("phone");
    renderSidebar({ threads, activeId: "a", covered: true, seen: { threadId: "a", seq: 9 } });
    expect(badged()).toBe(false);
  });

  it("announces what landed after the user last saw the thread", () => {
    viewport("phone");
    renderSidebar({ threads, activeId: "a", covered: true, seen: { threadId: "a", seq: 7 } });
    expect(badged()).toBe(true);
  });

  it("stays quiet while the thread is on screen", () => {
    viewport("desktop");
    renderSidebar({ threads, activeId: "a", covered: false });
    expect(badged()).toBe(false);
    expect(within(row()).getByText("Thread a").className).not.toContain("font-semibold");
  });
});

describe("Sidebar: agents", () => {
  const projects = [
    { id: "p1", name: "repo", folders: [], createdAt: 2 },
    { id: "p2", name: "other", folders: [], createdAt: 1 },
  ] as unknown as Project[];
  const agent = (id: string, over: Partial<Agent> = {}): Agent =>
    ({
      id,
      projectId: "p1",
      name: id,
      harness: "claude",
      workspace: "local",
      promptRev: 3,
      compactRev: 1,
      epoch: 2,
      position: 0,
      createdAt: 0,
      ...over,
    }) as Agent;
  const live = agent("backlog", { threadId: "t-live" });
  const idle = agent("triage");
  const threads = [
    thread("a"),
    thread("b", { projectId: "p2" }),
    thread("t-live", { title: "backlog thread", agentId: "backlog" }),
  ];

  it("lists an agent's thread under the agent, never as a row", () => {
    renderSidebar({ threads, projects, agents: [live, idle] });
    expect(screen.queryByRole("button", { name: /^backlog thread/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Agent backlog" })).toBeTruthy();
  });

  it("opens the agent's own thread or, with none, its page", () => {
    const props = renderSidebar({ threads, projects, agents: [live, idle] });
    fireEvent.click(screen.getByRole("button", { name: "Agent backlog" }));
    fireEvent.click(screen.getByRole("button", { name: "Agent triage" }));
    expect(props.onOpenAgentRow).toHaveBeenNthCalledWith(1, live);
    expect(props.onOpenAgentRow).toHaveBeenNthCalledWith(2, idle);
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("says when the agent's thread is waiting on the user", () => {
    renderSidebar({
      threads: [thread("a"), thread("t-live", { agentId: "backlog", attention: "needs_permission" })],
      projects,
      agents: [live],
    });
    expect(screen.getByRole("button", { name: "Agent backlog, needs you" })).toBeTruthy();
  });

  it("stands for what the agent's thread delegated, which has no row", () => {
    renderSidebar({
      threads: [
        thread("a"),
        thread("t-live", { agentId: "backlog" }),
        thread("kid", { parentId: "t-live", attention: "needs_answer" }),
      ],
      projects,
      agents: [live],
      activeId: "kid",
    });
    expect(screen.queryByRole("button", { name: /^Thread kid/ })).toBeNull();
    const row = screen.getByRole("button", { name: "Agent backlog, needs you" });
    expect(row.getAttribute("aria-current")).toBe("true");
  });

  it("makes a new agent in the project whose + was pressed", () => {
    const props = renderSidebar({ threads, projects, agents: [live] });
    fireEvent.click(screen.getByRole("button", { name: "New agent in other" }));
    expect(props.onNewAgent).toHaveBeenCalledWith("p2");
  });

  it("offers a thread's restart only to an agent that has one", async () => {
    const props = renderSidebar({ threads, projects, agents: [live, idle] });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Agent triage" }));
    expect(screen.queryByRole("menuitem", { name: /Restart thread/ })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Start thread/ }));
    expect(props.onAgentAction).toHaveBeenCalledWith(idle, "newThread");
  });

  it("opens a page tab from the row's menu", async () => {
    const props = renderSidebar({ threads, projects, agents: [live] });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Agent backlog" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Compaction/ }));
    expect(props.onOpenAgent).toHaveBeenCalledWith("backlog", "compact");
  });

  it("pins and unpins from the row without opening the agent", async () => {
    const props = renderSidebar({ threads, projects, agents: [live, agent("kept", { pinned: true })] });
    fireEvent.click(screen.getByRole("button", { name: "Pin agent backlog" }));
    expect(props.onSetAgentPinned).toHaveBeenLastCalledWith("backlog", true);
    fireEvent.click(screen.getByRole("button", { name: "Unpin agent kept" }));
    expect(props.onSetAgentPinned).toHaveBeenLastCalledWith("kept", false);
    expect(props.onOpenAgentRow).not.toHaveBeenCalled();

    fireEvent.contextMenu(screen.getByRole("button", { name: "Agent backlog" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pin" }));
    expect(props.onSetAgentPinned).toHaveBeenLastCalledWith("backlog", true);
  });

  describe("pinned among threads", () => {
    const pinnedThreads = [
      thread("a", { position: 0, pinned: true }),
      thread("b", { position: 2, pinned: true }),
      thread("c", { position: 3 }),
    ];
    const pinnedAgent = agent("mid", { position: 1, pinned: true });

    const startReordering = async () => {
      fireEvent.pointerDown(screen.getByRole("button", { name: /^Filter threads/ }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reorder list" }));
    };

    it("sits between the pinned threads by position, and leaves the Agents section", () => {
      renderSidebar({ threads: pinnedThreads, projects: [projects[0]], agents: [pinnedAgent, idle] });
      const pinned = screen.getByRole("button", { name: "Pinned, 3 items" }).closest(".grid")!;
      const names = Array.from(pinned.querySelectorAll("[data-reorder-id]")).map((el) => el.getAttribute("data-reorder-id"));
      expect(names).toEqual(["a", "mid", "b"]);
      expect(screen.getByRole("button", { name: "Agents, 1 agent" })).toBeTruthy();
    });

    it("moves the agent between its pinned neighbours, as an agent", async () => {
      const props = renderSidebar({ threads: pinnedThreads, projects: [projects[0]], agents: [pinnedAgent] });
      await startReordering();
      fireEvent.keyDown(screen.getByRole("button", { name: "Move agent mid" }), { key: "ArrowDown" });
      // Past b, the last pinned row: one step beyond it.
      expect(props.onReorderAgent).toHaveBeenLastCalledWith("mid", 3);
      fireEvent.keyDown(screen.getByRole("button", { name: "Move agent mid" }), { key: "ArrowUp" });
      expect(props.onReorderAgent).toHaveBeenLastCalledWith("mid", -1);
      expect(props.onReorder).not.toHaveBeenCalled();
    });

    it("moves a thread past an agent, as a thread", async () => {
      const props = renderSidebar({
        threads: [...pinnedThreads, thread("d", { position: 4, pinned: true })],
        projects: [projects[0]],
        agents: [pinnedAgent],
      });
      await startReordering();
      // a, mid, b, d: a stepped down lands between mid and b.
      fireEvent.keyDown(screen.getByRole("button", { name: "Move thread Thread a" }), { key: "ArrowDown" });
      expect(props.onReorder).toHaveBeenLastCalledWith("a", 1.5);
      expect(props.onReorderAgent).not.toHaveBeenCalled();
    });

    it("moves an unpinned agent among the agents only", async () => {
      const props = renderSidebar({
        threads: pinnedThreads,
        projects: [projects[0]],
        agents: [agent("x", { position: 5 }), agent("y", { position: 7 })],
      });
      await startReordering();
      fireEvent.keyDown(screen.getByRole("button", { name: "Move agent x" }), { key: "ArrowDown" });
      expect(props.onReorderAgent).toHaveBeenLastCalledWith("x", 8);
    });
  });

  it("marks the agent on screen, not the thread under its page", () => {
    renderSidebar({ threads, projects, agents: [live, idle], activeId: "a", activeAgentId: "triage", pageOpen: true });
    expect(screen.getByRole("button", { name: "Agent triage" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("button", { name: /^Thread a/ }).getAttribute("aria-current")).toBeNull();
  });
});
