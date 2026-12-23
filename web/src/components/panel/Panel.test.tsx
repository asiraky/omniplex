// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Panel, type PanelProps, type PanelRequest } from "~/components/panel/Panel";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { usePanel, type PanelControls } from "~/app/usePanel";
import { savePanel } from "~/lib/panel";
import type { DiffScope, ThreadChanges, ThreadMeta } from "~/protocol";
import { render, viewport, wrap } from "~/test/harness";

function renderPanel(onClose: () => void) {
  const never = () => new Promise<never>(() => {});
  render(
    <>
      <Panel
        threadId="s1"
        open
        onClose={onClose}
        revision="r"
        loadChanges={never}
        loadDiff={never}
        loadCommits={never}
        findInDiff={never}
        loadTree={never}
        loadFile={never}
        onRequestRouted={() => {}}
      />
      <DropdownMenu>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Item</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>,
  );
}

describe("Panel", () => {
  it("closes on Escape", () => {
    const onClose = vi.fn();
    renderPanel(onClose);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves Escape to an open menu, which closes alone", async () => {
    const onClose = vi.fn();
    renderPanel(onClose);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Menu" }), { button: 0, ctrlKey: false });
    const item = await screen.findByRole("menuitem", { name: "Item" });
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function changesWith(...paths: string[]): ThreadChanges {
  return {
    root: "/wt",
    mode: "uncommitted",
    additions: 1,
    deletions: 0,
    files: paths.map((path) => ({ path, status: "modified" as const, additions: 1, deletions: 0 })),
  };
}

function props(overrides: Partial<PanelProps> = {}): PanelProps {
  const never = () => new Promise<never>(() => {});
  return {
    threadId: "s1",
    open: true,
    onClose: () => {},
    revision: "r",
    loadChanges: never,
    loadDiff: never,
    loadCommits: never,
    findInDiff: never,
    loadTree: never,
    loadFile: never,
    onRequestRouted: () => {},
    ...overrides,
  };
}

function selectedTab() {
  return screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true");
}

describe("Panel requests", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("holds a path request until the change list lands, then opens a changed path as its diff", async () => {
    const changes = deferred<ThreadChanges>();
    const loadDiff = vi.fn(() => new Promise<never>(() => {}));
    savePanel("s1", { surfaces: [{ id: "jobs", kind: "jobs" }], active: "jobs" });
    const request: PanelRequest = { kind: "path", path: "src/a.ts", nonce: 1 };
    render(<Panel {...props({ loadChanges: () => changes.promise, loadDiff, request })} />);

    expect(selectedTab()?.textContent).toBe("Work");
    await act(async () => changes.resolve(changesWith("src/a.ts")));

    expect(selectedTab()?.textContent).toBe("Diff");
    await waitFor(() => expect(loadDiff).toHaveBeenCalledWith("src/a.ts", expect.anything(), expect.anything()));
  });

  it("opens a path outside the change list as the file, and routes each nonce once", async () => {
    const loadFile = vi.fn(() => new Promise<never>(() => {}));
    const base = props({ loadChanges: () => Promise.resolve(changesWith()), loadFile });
    const { rerender } = render(<Panel {...base} request={{ kind: "path", path: "src/b.ts", nonce: 1 }} />);

    await waitFor(() => expect(selectedTab()?.textContent).toBe("b.ts"));
    expect(loadFile).toHaveBeenCalledWith("src/b.ts");

    // Moving away and re-rendering with the same request must not drag the
    // user back to the file.
    fireEvent.click(screen.getByRole("tab", { name: /Diff/ }));
    rerender(wrap(<Panel {...base} request={{ kind: "path", path: "src/b.ts", nonce: 1 }} />));
    expect(selectedTab()?.textContent).toBe("Diff");
  });

  it("reads the tree once when gitignored files are toggled, even when React replays updaters", async () => {
    savePanel("s1", { surfaces: [{ id: "files", kind: "files" }], active: "files" });
    const loadTree = vi.fn((_ignored: boolean) => Promise.resolve({ root: "/wt", files: ["a.ts"] }));
    render(
      <StrictMode>
        <Panel {...props({ loadTree })} />
      </StrictMode>,
    );
    await screen.findByText("a.ts");
    loadTree.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Show gitignored files" }));
    await screen.findByRole("button", { name: "Hide gitignored files" });

    expect(loadTree.mock.calls).toEqual([[true]]);
  });
});

describe("Panel requests across remounts", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    // Below the docking width the panel is a sheet, whose body unmounts
    // when it closes.
    viewport("phone");
  });

  // The panel as the app wires it: usePanel owns the request, the panel
  // mounts and unmounts under it.
  function renderOwned() {
    let controls!: PanelControls;
    const threadStore = createThreadStore(null);
    function Host() {
      const panel = usePanel(threadStore);
      controls = panel;
      return (
        <Panel
          {...props({ loadChanges: () => Promise.resolve(changesWith()) })}
          open={panel.open}
          onClose={panel.close}
          request={panel.request}
          onRequestRouted={panel.requestRouted}
        />
      );
    }
    render(<Host />);
    return () => controls;
  }

  it("routes a request made while the panel is unmounted on the mount it opens", async () => {
    savePanel("s1", { surfaces: [{ id: "jobs", kind: "jobs" }], active: "jobs" });
    const panel = renderOwned();
    expect(screen.queryByRole("tablist")).toBeNull();

    act(() => panel().openPath("src/b.ts"));
    await waitFor(() => expect(selectedTab()?.textContent).toBe("b.ts"));
  });

  it("does not reopen a closed file tab when the panel remounts, and still routes the next request", async () => {
    savePanel("s1", { surfaces: [{ id: "jobs", kind: "jobs" }], active: "jobs" });
    const panel = renderOwned();
    act(() => panel().openPath("src/b.ts"));
    await waitFor(() => expect(selectedTab()?.textContent).toBe("b.ts"));

    fireEvent.click(screen.getByRole("button", { name: "Close b.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "Close the panel" }));
    await waitFor(() => expect(screen.queryByRole("tablist")).toBeNull());
    act(() => panel().show());

    await screen.findByRole("tablist");
    // Give a replayed path request the change list it waits for.
    await act(async () => {});
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Work"]);

    // Asking for the same file again is a new request, and is routed.
    act(() => panel().openPath("src/b.ts"));
    await waitFor(() => expect(selectedTab()?.textContent).toBe("b.ts"));
  });
});

describe("Panel jobs request", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
    ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

  // A panel on the Diff tab, driven through usePanel as the thread view
  // drives it.
  function mountJobsPanel(threads?: ThreadMeta[]) {
    const threadStore = createThreadStore(emptyState("s1"));
    savePanel("s1", { surfaces: [{ id: "diff", kind: "diff" }], active: "diff" });
    const onWorkSlot = vi.fn();
    let controls!: PanelControls;
    function Host() {
      const panel = usePanel(threadStore);
      controls = panel;
      return (
        <Panel
          {...props({ threads, onWorkSlot })}
          open={panel.open}
          request={panel.request}
          onRequestRouted={panel.requestRouted}
        />
      );
    }
    render(
      <ThreadStoreContext.Provider value={threadStore}>
        <Host />
      </ThreadStoreContext.Provider>,
    );
    return { controls: () => controls, onWorkSlot };
  }

  it("opens the Work tab and hands its body to the thread view", () => {
    const { controls, onWorkSlot } = mountJobsPanel();
    const slot = () => onWorkSlot.mock.lastCall?.[0];
    expect(slot()).toBeUndefined();

    act(() => controls().openJobs("j1"));
    expect(selectedTab()?.textContent).toBe("Work");
    expect(slot()).toBeInstanceOf(HTMLElement);
    expect(screen.getByRole("complementary", { name: "Thread panel" }).contains(slot())).toBe(true);

    // Leaving the tab takes the slot away.
    fireEvent.click(screen.getByRole("tab", { name: /Diff/ }));
    expect(slot()).toBeNull();
  });

  it("badges the Work tab with the work under the thread", () => {
    const { controls } = mountJobsPanel([
      thread("s1"),
      thread("c1", { parentId: "s1", attention: "working" }),
      thread("c2", { parentId: "s1", attention: "working" }),
    ]);
    act(() => controls().openJobs());
    expect(selectedTab()?.textContent).toBe("Work2");
  });

  it("puts no badge on the Work tab when only finished work is left", () => {
    const { controls } = mountJobsPanel([thread("s1"), thread("c1", { parentId: "s1" })]);
    act(() => controls().openJobs());
    expect(selectedTab()?.textContent).toBe("Work");
  });
});

describe("Panel turn diff", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  const KEY = "omniplex.diffComparison:s1";
  const trigger = () => screen.getByRole("combobox", { name: "Diff comparison" });

  it("shows a card's turn, and switching away neither forgets it nor stores it", async () => {
    const loadChanges = vi.fn((_scope: DiffScope) => Promise.resolve(changesWith("src/a.ts")));
    const loadDiff = vi.fn(() => new Promise<never>(() => {}));
    const request: PanelRequest = { kind: "diff", path: "src/a.ts", turn: { id: "t2", number: 2 }, nonce: 1 };
    render(<Panel {...props({ loadChanges, loadDiff, request })} />);

    await waitFor(() => expect(loadDiff).toHaveBeenCalledWith("src/a.ts", expect.anything(), expect.anything()));
    expect(loadChanges.mock.calls).toEqual([[{ comparison: "turn", turnId: "t2" }]]);
    expect(trigger().textContent).toBe("Turn 2");
    expect(localStorage.getItem(KEY)).toBeNull();

    fireEvent.click(trigger());
    fireEvent.click(await screen.findByRole("option", { name: "Uncommitted changes" }));
    await waitFor(() => expect(loadChanges).toHaveBeenLastCalledWith({ comparison: "uncommitted" }));
    expect(localStorage.getItem(KEY)).toBe("uncommitted");

    // The way back is still on offer, and takes the same turn.
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByRole("option", { name: "Turn 2" }));
    await waitFor(() => expect(loadChanges).toHaveBeenLastCalledWith({ comparison: "turn", turnId: "t2" }));
    expect(localStorage.getItem(KEY)).toBe("uncommitted");
  });

  const cardDiff = {
    turnId: "t2",
    files: [{ path: "src/card.ts", status: "added" as const, additions: 3, deletions: 0 }],
    additions: 3,
    deletions: 0,
  };

  it("lists the card's files before the server answers, then takes the server's list", async () => {
    const changes = deferred<ThreadChanges>();
    const loadChanges = vi.fn((_scope: DiffScope) => changes.promise);
    const request: PanelRequest = { kind: "diff", turn: { id: "t2", number: 2, diff: cardDiff }, nonce: 1 };
    render(<Panel {...props({ loadChanges, request })} />);

    expect(await screen.findByText("card.ts")).toBeTruthy();
    expect(screen.queryByText("Reading the worktree…")).toBeNull();

    await act(async () => changes.resolve({ ...changesWith("src/server.ts"), mode: "turn", turnId: "t2" }));
    expect(screen.getByText("server.ts")).toBeTruthy();
    expect(screen.queryByText("card.ts")).toBeNull();
  });

  it("retries a failed turn read when the same card asks again", async () => {
    const loadChanges = vi
      .fn((_scope: DiffScope) => Promise.resolve(changesWith("src/a.ts")))
      .mockRejectedValueOnce(new Error("socket closed"));
    const turn = { id: "t2", number: 2, diff: cardDiff };
    const { rerender } = render(<Panel {...props({ loadChanges })} request={{ kind: "diff", turn, nonce: 1 }} />);
    expect(await screen.findByText("socket closed")).toBeTruthy();

    rerender(wrap(<Panel {...props({ loadChanges })} request={{ kind: "diff", turn, nonce: 2 }} />));
    await waitFor(() => expect(screen.queryByText("socket closed")).toBeNull());
    expect(loadChanges.mock.calls).toEqual([[{ comparison: "turn", turnId: "t2" }], [{ comparison: "turn", turnId: "t2" }]]);
  });

  it("does not re-read a turn when a later turn ends", async () => {
    const loadChanges = vi.fn((_scope: DiffScope) => Promise.resolve(changesWith("src/a.ts")));
    const request: PanelRequest = { kind: "diff", turn: { id: "t2", number: 2 }, nonce: 1 };
    const { rerender } = render(<Panel {...props({ loadChanges, request })} />);
    await waitFor(() => expect(loadChanges).toHaveBeenCalledOnce());

    rerender(wrap(<Panel {...props({ loadChanges, request, revision: "r2" })} />));
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByRole("option", { name: "Uncommitted changes" }));
    await waitFor(() => expect(loadChanges).toHaveBeenLastCalledWith({ comparison: "uncommitted" }));
    expect(loadChanges).toHaveBeenCalledTimes(2);
  });

  it("leaves the comparison alone for a diff request that names no turn", async () => {
    localStorage.setItem(KEY, "branch");
    const loadChanges = vi.fn((_scope: DiffScope) => Promise.resolve(changesWith()));
    render(<Panel {...props({ loadChanges, request: { kind: "diff", nonce: 1 } })} />);

    await waitFor(() => expect(loadChanges).toHaveBeenCalled());
    expect(loadChanges.mock.calls).toEqual([[{ comparison: "branch" }]]);
    expect(trigger().textContent).toBe("Branch changes");
  });
});

describe("Panel commit scope", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  const trigger = () => screen.getByRole("combobox", { name: "Diff comparison" });
  const COMMITS = {
    commits: [
      { sha: "bbb2222000000", subject: "Second" },
      { sha: "aaa1111000000", subject: "First" },
    ],
  };

  it("reads a picked commit, and opens on it again next mount", async () => {
    const loadChanges = vi.fn((_scope: DiffScope) => Promise.resolve(changesWith()));
    const base = props({ loadChanges, loadCommits: () => Promise.resolve(COMMITS) });
    const first = render(<Panel {...base} request={{ kind: "diff", nonce: 1 }} />);
    await waitFor(() => expect(loadChanges).toHaveBeenCalled());

    fireEvent.click(trigger());
    fireEvent.click(await screen.findByRole("option", { name: /aaa1111\s*First/ }));
    await waitFor(() =>
      expect(loadChanges).toHaveBeenLastCalledWith({ comparison: "commit", from: "aaa1111000000", to: "aaa1111000000" }),
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Extend to a range of commits" }));
    fireEvent.click(await screen.findByRole("option", { name: /through\s*bbb2222/ }));
    await waitFor(() =>
      expect(loadChanges).toHaveBeenLastCalledWith({ comparison: "commit", from: "aaa1111000000", to: "bbb2222000000" }),
    );
    first.unmount();

    loadChanges.mockClear();
    render(<Panel {...base} />);
    await waitFor(() => expect(loadChanges).toHaveBeenCalled());
    expect(loadChanges.mock.calls).toEqual([[{ comparison: "commit", from: "aaa1111000000", to: "bbb2222000000" }]]);
    expect(trigger().textContent).toBe("aaa1111…bbb2222");
  });

  it("opens on uncommitted changes when the stored commits are unreadable", async () => {
    localStorage.setItem("omniplex.diffComparison:s1", "commit");
    localStorage.setItem("omniplex.diffCommits:s1", "{not json");
    const loadChanges = vi.fn((_scope: DiffScope) => Promise.resolve(changesWith()));
    render(<Panel {...props({ loadChanges, request: { kind: "diff", nonce: 1 } })} />);
    await waitFor(() => expect(loadChanges).toHaveBeenCalled());
    expect(loadChanges.mock.calls).toEqual([[{ comparison: "uncommitted" }]]);
  });
});

describe("Panel width", () => {
  // jsdom lays nothing out. The panel is laid out as the width it asks for, up
  // to `room`: what the chat column's minimum leaves it.
  let room = Infinity;
  beforeEach(() => {
    localStorage.clear();
    room = Infinity;
    const measure = HTMLElement.prototype.getBoundingClientRect;
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("aria-label") !== "Thread panel") return measure.call(this);
      if (this.classList.contains("hidden")) return DOMRect.fromRect({ width: 0 });
      return DOMRect.fromRect({ width: Math.min(parseFloat(this.style.width), room) });
    });
    return () => spy.mockRestore();
  });

  const panelWidth = () => screen.getByRole("complementary", { name: "Thread panel" }).style.width;
  const dragTo = (width: number) => {
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize the panel" }), { pointerId: 1, isPrimary: true });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: window.innerWidth - width });
    fireEvent.pointerUp(window, { pointerId: 1 });
  };

  it("remembers a dragged width for the next mount", () => {
    const first = render(<Panel {...props()} />);
    dragTo(500);
    first.unmount();

    render(<Panel {...props()} />);
    expect(panelWidth()).toBe("500px");
  });

  it("ends a drag past the chat column's minimum on the width the panel got", () => {
    room = 600;
    const first = render(<Panel {...props()} />);
    dragTo(900);
    // Not 900: that would spring the panel wider than it was dragged to when
    // the sidebar closes.
    expect(panelWidth()).toBe("600px");
    first.unmount();

    room = Infinity;
    render(<Panel {...props()} />);
    expect(panelWidth()).toBe("600px");
  });

  it("keeps the dragged width when the panel closed before the drag ended", () => {
    const first = render(<Panel {...props()} />);
    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize the panel" }), { pointerId: 1, isPrimary: true });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: window.innerWidth - 700 });
    first.rerender(wrap(<Panel {...props({ open: false })} />));
    fireEvent.pointerUp(window, { pointerId: 1 });
    first.unmount();

    render(<Panel {...props()} />);
    expect(panelWidth()).toBe("700px");
  });

  it("keeps its own minimum when the layout squeezed it below that", () => {
    room = 200;
    const first = render(<Panel {...props()} />);
    dragTo(700);
    first.unmount();

    room = Infinity;
    render(<Panel {...props()} />);
    expect(panelWidth()).toBe("320px");
  });
});

describe("Panel as a sheet", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("leaves Escape in a line's comment box to the box, and stays open", async () => {
    viewport("phone");
    const onClose = vi.fn();
    const diff = { path: "src/a.ts", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new line\n" };
    render(
      <Panel
        {...props({
          onClose,
          loadChanges: () => Promise.resolve(changesWith("src/a.ts")),
          loadDiff: () => Promise.resolve(diff),
          request: { kind: "path", path: "src/a.ts", nonce: 1 },
          onAddComment: () => {},
        })}
      />,
    );

    fireEvent.click(await screen.findByText("new line"));
    const box = screen.getByRole("textbox", { name: "Comment on this line" });
    fireEvent.keyDown(box, { key: "Escape" });

    expect(screen.queryByRole("textbox", { name: "Comment on this line" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("new line")).toBeTruthy();
  });
});
