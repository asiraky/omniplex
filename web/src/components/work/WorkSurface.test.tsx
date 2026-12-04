// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { WorkFocus } from "~/app/usePanel";
import { fetchWork, fetchWorkHistory } from "~/client";
import type { Job, PendingPermission, ThreadMeta } from "~/protocol";
import { render, viewport, wrap } from "~/test/harness";
import { threadTree } from "~/threadTree";

import type { WorkActions } from "./actions";
import { WorkSurface } from "./WorkSurface";

vi.mock("~/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/client")>()),
  fetchWork: vi.fn(),
  fetchWorkHistory: vi.fn(),
}));

const NOW = Date.now();

const meta = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({
    id,
    title: `Thread ${id}`,
    createdAt: 0,
    updatedAt: 0,
    headSeq: 0,
    phase: "idle",
    cwd: "",
    harness: "claude",
    position: 0,
    ...over,
  }) as ThreadMeta;

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id,
  depth: 0,
  kind: "shell",
  name: id,
  status: "running",
  usage: {},
  startedAt: NOW - 1000,
  ...over,
});

function actionsMock() {
  return {
    command: vi.fn((name: string, _args: unknown) =>
      name === "thread_job_output" ? new Promise(() => {}) : Promise.resolve({}),
    ),
    ackWork: vi.fn(),
    openThread: vi.fn(),
    interruptChild: vi.fn(),
    closeChild: vi.fn(),
    resolvePermission: vi.fn(),
    answerQuestion: vi.fn(),
    childPrompts: { prompts: [], resolvePermission: vi.fn(), resolveElicitation: vi.fn() },
    showInChat: vi.fn(),
    copy: vi.fn(),
  } satisfies WorkActions;
}

interface Setup {
  jobs?: Job[];
  pending?: PendingPermission[];
  historyCount?: number;
  threads?: ThreadMeta[];
  workAckSeq?: number;
  lastViewedSeq?: number;
  phone?: boolean;
  focus?: WorkFocus | null;
}

function mount(setup: Setup = {}) {
  const actions = actionsMock();
  const onFocusTaken = vi.fn();
  const store = createThreadStore({
    ...emptyState("s1"),
    jobs: setup.jobs ?? [],
    pendingPermissions: setup.pending ?? [],
    historyCount: setup.historyCount ?? 0,
  });
  const threads = setup.threads ?? [meta("s1", { workAckSeq: setup.workAckSeq })];
  const ui = (focus: WorkFocus | null | undefined): ReactElement => (
    <ThreadStoreContext.Provider value={store}>
      <WorkSurface
        threadId="s1"
        tree={threadTree(threads)}
        lastViewedSeq={setup.lastViewedSeq ?? 0}
        actions={actions}
        phone={!!setup.phone}
        focus={focus}
        onFocusTaken={onFocusTaken}
      />
    </ThreadStoreContext.Provider>
  );
  const view = render(ui(setup.focus));
  return { actions, onFocusTaken, refocus: (f: WorkFocus | null) => view.rerender(wrap(ui(f))) };
}

const headings = () => screen.getAllByRole("heading").map((h) => h.textContent);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-node="${id}"]`);

// Radix opens its menus on pointerdown, not click.
function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false });
}

beforeEach(() => {
  vi.mocked(fetchWork).mockReset();
  vi.mocked(fetchWorkHistory).mockReset().mockResolvedValue({ turns: [] });
  Element.prototype.scrollIntoView = vi.fn();
});

describe("WorkSurface sections", () => {
  it("lays out what needs you, what failed, what runs, what finished unseen, and the history", () => {
    const pending: PendingPermission = {
      requestId: "r1",
      toolCallId: "c9",
      toolName: "Bash",
      title: "rm -rf dist",
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Deny", kind: "reject_once" },
      ],
    };
    const { actions } = mount({
      pending: [pending],
      jobs: [
        job("broke", { kind: "agent", status: "failed", finishedSeq: 5, finishedAt: NOW }),
        job("a1", { kind: "agent", name: "Explore" }),
        job("pnpm lint", { status: "completed", exitCode: 0, finishedSeq: 9, finishedAt: NOW }),
        job("old", { status: "completed", exitCode: 0, finishedSeq: 3, finishedAt: NOW }),
      ],
      historyCount: 4,
      lastViewedSeq: 8,
    });
    expect(headings()).toEqual(["Needs you", "Failed", "Running · 1", "Since you last looked"]);
    expect(row("a1")).toBeTruthy();
    expect(row("pnpm lint")).toBeTruthy();
    // Seen before the reader last looked: history, not a row.
    expect(row("old")).toBeNull();
    expect(screen.getByRole("button", { name: /History · 5/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(actions.resolvePermission).toHaveBeenCalledWith("s1", "r1", "allow_once", "yes");
  });

  it("says there is no work yet when there is none", () => {
    mount();
    expect(screen.queryAllByRole("heading")).toEqual([]);
    expect(screen.queryByRole("button", { name: /History/ })).toBeNull();
  });

  it("keeps a failed subagent, with the end of its error, after the reader has looked", () => {
    mount({
      jobs: [job("Explore", { kind: "agent", status: "failed", finishedSeq: 5, error: "one\ntwo\nthree\ncontext overflow" })],
      lastViewedSeq: 100,
    });
    const card = screen.getByRole("group", { name: "Failed: Explore" });
    expect(card.textContent).toContain("context overflow");
    expect(card.textContent).not.toContain("one");
  });

  it("files a failed shell and monitor under Since you last looked, saying how they ended, and nothing as failed", () => {
    mount({
      jobs: [
        job("stall check", { status: "failed", exitCode: 144, finishedSeq: 5, finishedAt: NOW, error: "x\nTerminated" }),
        job("watch", { kind: "monitor", status: "failed", finishedSeq: 6, finishedAt: NOW }),
      ],
    });
    expect(headings()).toEqual(["Since you last looked"]);
    expect(screen.queryByRole("button", { name: /Dismiss/ })).toBeNull();
    expect(row("stall check")!.textContent).toContain("exit 144 · Terminated");
    expect(row("watch")).toBeTruthy();
  });

  it("places a failed shell a running subagent ran under it, as done work", () => {
    mount({
      jobs: [
        job("a1", { kind: "agent", name: "Explore" }),
        job("sh1", { name: "pnpm e2e", parentJobId: "a1", status: "failed", exitCode: 1, finishedSeq: 4, finishedAt: NOW }),
      ],
    });
    expect(headings()).toEqual(["Running · 1"]);
    expect(row("a1")!.parentElement!.contains(row("sh1"))).toBe(true);
  });

  it("dismisses one failure up to its seq, and all of them at once", () => {
    const { actions } = mount({
      jobs: [
        job("first", { kind: "agent", status: "failed", finishedSeq: 5 }),
        job("second", { kind: "agent", status: "failed", finishedSeq: 8 }),
      ],
      workAckSeq: 2,
    });
    fireEvent.click(within(screen.getByRole("group", { name: "Failed: first" })).getByRole("button", { name: "Dismiss" }));
    expect(actions.ackWork).toHaveBeenLastCalledWith("s1", { seq: 5, failedLeft: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss all" }));
    expect(actions.ackWork).toHaveBeenLastCalledWith("s1", { seq: 8, failedLeft: 0 });
  });

  it("leaves dismissed failures out", () => {
    mount({ jobs: [job("first", { kind: "agent", status: "failed", finishedSeq: 5 })], workAckSeq: 5 });
    expect(screen.queryByRole("group", { name: "Failed: first" })).toBeNull();
  });

  it("nests a subagent's shell under the agent, and folds it away", () => {
    mount({
      jobs: [job("a1", { kind: "agent", name: "Explore" }), job("sh1", { name: "npm run dev", parentJobId: "a1" })],
    });
    expect(row("a1")!.parentElement!.contains(row("sh1"))).toBe(true);
    expect(row("sh1")!.parentElement!.contains(row("a1"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Fold Explore" }));
    expect(row("a1")).toBeTruthy();
    expect(row("sh1")).toBeNull();
  });

  it("names the agent a failed subagent ran under", () => {
    mount({
      jobs: [
        job("a1", { kind: "agent", name: "Explore" }),
        job("a2", { kind: "agent", name: "Review", parentJobId: "a1", status: "failed", finishedSeq: 4 }),
      ],
    });
    expect(screen.getByRole("group", { name: "Failed: Review" }).textContent).toContain("agent: Explore");
  });

  it("keeps a thread with hundreds of finished jobs to what runs, and the rest behind a History fold", () => {
    const finished = Array.from({ length: 300 }, (_, i) =>
      job(`done${i}`, { status: "completed", exitCode: 0, finishedSeq: i + 1, finishedAt: NOW - i }),
    );
    mount({ jobs: [job("dev", { name: "npm run dev" }), ...finished], historyCount: 200, lastViewedSeq: 1000 });

    expect(document.querySelectorAll("[data-node]").length).toBe(1);
    expect(row("dev")).toBeTruthy();
    expect(headings()).toEqual(["Running · 1"]);
    const fold = screen.getByRole("button", { name: /History · 500/ });

    fireEvent.click(fold);
    expect(fetchWorkHistory).toHaveBeenCalledWith("s1", undefined, expect.anything());
  });

  it("lists in History only the finished jobs no section above shows", async () => {
    const unseen = job("unseen", { name: "sleep 1700", status: "interrupted", finishedSeq: 9 });
    const old = job("old", { name: "pnpm build", status: "completed", exitCode: 0, finishedSeq: 3 });
    vi.mocked(fetchWorkHistory).mockResolvedValue({ turns: [{ turnId: "t1", jobs: [unseen, old] }] });
    mount({ jobs: [unseen], historyCount: 1, lastViewedSeq: 5 });

    fireEvent.click(screen.getByRole("button", { name: /History · 1/ }));
    await screen.findByText("pnpm build");
    expect(screen.getAllByText("sleep 1700")).toHaveLength(1);
  });

  it("folds a long list of what finished since the reader looked", () => {
    const finished = Array.from({ length: 40 }, (_, i) =>
      job(`done${i}`, { status: "completed", exitCode: 0, finishedSeq: 10 + i, finishedAt: NOW - i }),
    );
    mount({ jobs: finished, lastViewedSeq: 1 });
    expect(document.querySelectorAll("[data-node]").length).toBe(5);

    fireEvent.click(screen.getByRole("button", { name: "+35 done" }));
    expect(document.querySelectorAll("[data-node]").length).toBe(40);
  });
});

describe("WorkSurface delegated threads", () => {
  const threads = () => [
    meta("s1"),
    meta("c1", { parentId: "s1", title: "Fix login", attention: "working", headSeq: 4, lastViewedSeq: 4 }),
  ];

  it("offers a child thread Open, Interrupt and Close", async () => {
    const { actions } = mount({ threads: threads() });
    openMenu("More for Fix login");
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Open thread", "Interrupt", "Show in chat", "Close…"]);

    fireEvent.click(items[1]);
    await waitFor(() => expect(actions.interruptChild).toHaveBeenCalledWith("c1"));
    expect(actions.closeChild).not.toHaveBeenCalled();
  });

  it("opens a child thread from its menu", async () => {
    const { actions } = mount({ threads: threads() });
    openMenu("More for Fix login");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open thread" }));
    await waitFor(() => expect(actions.openThread).toHaveBeenCalledWith("c1"));
  });

  it("asks before closing a child thread, and closes it only on yes", async () => {
    const { actions } = mount({ threads: threads() });
    openMenu("More for Fix login");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close…" }));

    const dialog = await screen.findByRole("dialog", { name: "Close Fix login?" });
    expect(actions.closeChild).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(actions.closeChild).not.toHaveBeenCalled();

    openMenu("More for Fix login");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close…" }));
    // The dialog's own X is "Close" too; the answer is the one that says so.
    const yes = within(await screen.findByRole("dialog"))
      .getAllByRole("button", { name: "Close" })
      .find((b) => b.textContent === "Close");
    fireEvent.click(yes!);
    expect(actions.closeChild).toHaveBeenCalledExactlyOnceWith("c1");
  });

  it("offers no Close for a thread already closed", async () => {
    mount({
      threads: [meta("s1"), meta("c1", { parentId: "s1", title: "Fix login", attention: "closed", work: { a: 1 } })],
    });
    openMenu("More for Fix login");
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Open thread", "Interrupt", "Show in chat"]);
  });

  it("drills into a child thread on a phone, and back", async () => {
    viewport("phone");
    vi.mocked(fetchWork).mockResolvedValue({ jobs: [], pending: [], historyCount: 0, lastViewedSeq: 0, workAckSeq: 0 });
    const { actions } = mount({ threads: threads(), phone: true });

    fireEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
    expect(screen.getByRole("button", { name: "Back to work" })).toBeTruthy();
    expect(screen.getByText("· Fix login")).toBeTruthy();
    await waitFor(() => expect(fetchWork).toHaveBeenCalledWith("c1", expect.anything()));

    fireEvent.click(screen.getByRole("button", { name: "Open Fix login" }));
    expect(actions.openThread).toHaveBeenCalledWith("c1");
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(actions.interruptChild).toHaveBeenCalledWith("c1");

    fireEvent.click(screen.getByRole("button", { name: "Back to work" }));
    expect(screen.queryByRole("button", { name: "Back to work" })).toBeNull();
    expect(row("c1")).toBeTruthy();
  });

  it("unfolds a child thread on a desktop into its live jobs, read only once unfolded, and stops them in it", async () => {
    vi.mocked(fetchWork).mockResolvedValue({
      jobs: [job("csh", { name: "go test ./..." })],
      pending: [],
      historyCount: 0,
      lastViewedSeq: 0,
      workAckSeq: 0,
    });
    const { actions } = mount({ threads: threads() });
    expect(fetchWork).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Unfold Fix login" }));
    expect(screen.getByText("Loading…")).toBeTruthy();
    await waitFor(() => expect(row("csh")).toBeTruthy());
    expect(fetchWork).toHaveBeenCalledWith("c1", expect.anything());
    expect(screen.queryByText("Loading…")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Stop go test ./..." }));
    expect(actions.command).toHaveBeenCalledWith("stop_job", { threadId: "c1", jobId: "csh" });
  });

  it("lists a drilled child's job stopped since it was last viewed", async () => {
    viewport("phone");
    vi.mocked(fetchWork).mockResolvedValue({
      jobs: [job("stopped", { name: "npm run dev", status: "stopped", finishedSeq: 9, finishedAt: NOW })],
      pending: [],
      historyCount: 0,
      lastViewedSeq: 5,
      workAckSeq: 0,
    });
    mount({ threads: threads(), phone: true });
    fireEvent.click(screen.getByRole("button", { name: /^Fix login/ }));
    await waitFor(() => expect(row("stopped")).toBeTruthy());
    expect(headings()).toContain("Since you last looked");
  });

  it("offers no Interrupt in a drilled child that has stopped working", async () => {
    viewport("phone");
    vi.mocked(fetchWork).mockResolvedValue({ jobs: [], pending: [], historyCount: 0, lastViewedSeq: 0, workAckSeq: 0 });
    mount({
      threads: [meta("s1"), meta("c1", { parentId: "s1", title: "Fix login", attention: "needs_permission" })],
      phone: true,
    });
    fireEvent.click(screen.getAllByRole("button", { name: /^Fix login/ })[0]);
    expect(screen.getByRole("button", { name: "Open Fix login" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
  });
});

describe("WorkSurface stop", () => {
  it("puts a phone's Stop in the row's action sheet, not on the row", async () => {
    viewport("phone");
    const { actions } = mount({ jobs: [job("sh1", { name: "npm run dev" })], phone: true });
    expect(screen.queryByRole("button", { name: "Stop npm run dev" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "More for npm run dev" }));
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "Stop" }));
    expect(actions.command).toHaveBeenCalledWith("stop_job", { threadId: "s1", jobId: "sh1" });
  });

  it("puts Stop on a desktop's running row", () => {
    const { actions } = mount({ jobs: [job("sh1", { name: "npm run dev" })] });
    fireEvent.click(screen.getByRole("button", { name: "Stop npm run dev" }));
    expect(actions.command).toHaveBeenCalledWith("stop_job", { threadId: "s1", jobId: "sh1" });
  });
});

describe("WorkSurface focus", () => {
  const scrolledTo = () =>
    vi.mocked(Element.prototype.scrollIntoView).mock.contexts.map((el) => (el as HTMLElement).dataset.workSection);

  it("scrolls to the section asked for, once per nonce", () => {
    const jobs = [job("f1", { kind: "agent", status: "failed", finishedSeq: 5 }), job("sh1")];
    const { refocus, onFocusTaken } = mount({ jobs, focus: { section: "failed", nonce: 1 } });
    expect(scrolledTo()).toEqual(["failed"]);
    expect(onFocusTaken).toHaveBeenCalledWith(1);

    refocus({ section: "failed", nonce: 1 });
    expect(scrolledTo()).toEqual(["failed"]);

    // Watching lives in the running tree.
    refocus({ section: "watching", nonce: 2 });
    expect(scrolledTo()).toEqual(["failed", "running"]);
    expect(onFocusTaken).toHaveBeenLastCalledWith(2);
  });

  it("opens the job asked for, and a later render with the same nonce leaves the list be", () => {
    const jobs = [job("sh1", { name: "npm run dev", outputFile: "/tmp/o" })];
    const { refocus, actions } = mount({ jobs, focus: { jobId: "sh1", nonce: 3 } });
    expect(screen.getByRole("toolbar", { name: "Output" })).toBeTruthy();
    expect(actions.command).toHaveBeenCalledWith("thread_job_output", expect.objectContaining({ jobId: "sh1" }));

    fireEvent.click(screen.getByRole("button", { name: "Back to work" }));
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();
    refocus({ jobId: "sh1", nonce: 3 });
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();

    refocus({ jobId: "sh1", nonce: 4 });
    expect(screen.getByRole("toolbar", { name: "Output" })).toBeTruthy();
  });

  it("goes back to the list when a section is asked for while a job is open", () => {
    const jobs = [job("sh1", { name: "npm run dev" })];
    const { refocus } = mount({ jobs, focus: { jobId: "sh1", nonce: 1 } });
    act(() => refocus({ section: "running", nonce: 2 }));
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();
    expect(row("sh1")).toBeTruthy();
  });
});
