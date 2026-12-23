// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { WorkFocus } from "~/app/usePanel";
import { fetchWorkHistory } from "~/lib/workHistory";
import type { Job, PendingPermission, ScheduledPrompt, ThreadMeta } from "~/protocol";
import { render, viewport, wrap } from "~/test/harness";
import { threadTree } from "~/threadTree";

import type { WorkActions } from "./actions";
import { WorkSurface } from "./WorkSurface";

vi.mock("~/lib/workHistory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/workHistory")>()),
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

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "sch1",
  revision: 1,
  prompt: "",
  dueAt: NOW + 60_000,
  timeZone: "UTC",
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

function actionsMock() {
  return {
    command: vi.fn((name: string, _args: unknown) =>
      name === "thread_job_output" ? new Promise(() => {}) : Promise.resolve({}),
    ),
    openThread: vi.fn(),
    interruptChild: vi.fn(),
    closeChild: vi.fn(),
    resolvePermission: vi.fn(),
    answerQuestion: vi.fn(),
    childPrompts: { prompts: [], resolvePermission: vi.fn(), resolveElicitation: vi.fn() },
    showInChat: vi.fn(),
    editSchedule: vi.fn(),
    runSchedule: vi.fn(async () => {}),
    copy: vi.fn(),
  } satisfies WorkActions;
}

interface Setup {
  jobs?: Job[];
  pending?: PendingPermission[];
  historyCount?: number;
  threads?: ThreadMeta[];
  schedules?: ScheduledPrompt[];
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
    scheduledPrompts: setup.schedules ?? [],
  });
  const threads = setup.threads ?? [meta("s1")];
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
  vi.mocked(fetchWorkHistory).mockReset().mockResolvedValue({ turns: [] });
  Element.prototype.scrollIntoView = vi.fn();
});

describe("WorkSurface sections", () => {
  it("lays out what needs you, then what runs by kind, the schedules, what finished unseen, and the rest", () => {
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
      threads: [meta("s1"), meta("c1", { parentId: "s1", attention: "working" })],
      schedules: [schedule({ prompt: "poll" })],
      jobs: [
        job("a1", { kind: "agent", name: "Explore" }),
        job("npm run dev"),
        job("pnpm lint", { status: "completed", exitCode: 0, finishedSeq: 9, finishedAt: NOW }),
        job("old", { status: "completed", exitCode: 0, finishedSeq: 3, finishedAt: NOW }),
      ],
      historyCount: 4,
      lastViewedSeq: 8,
    });
    expect(headings()).toEqual([
      "Needs you",
      "Threads1 running",
      "Agents1 running",
      "Commands1 running",
      "Scheduled",
      "Finished since you last looked",
    ]);
    expect(row("pnpm lint")).toBeTruthy();
    // Seen before the reader last looked: earlier work, not a row.
    expect(row("old")).toBeNull();
    expect(screen.getByRole("button", { name: /Earlier work · 5/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(actions.resolvePermission).toHaveBeenCalledWith("s1", "r1", "allow_once", "yes");
  });

  it("says nothing runs when nothing does", () => {
    mount();
    expect(screen.queryAllByRole("heading")).toEqual([]);
    expect(screen.getByText("Nothing running")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Earlier work/ })).toBeNull();
  });

  it("files a failed job of any kind as finished work, saying how it ended", () => {
    mount({
      jobs: [
        job("Tester", { kind: "agent", status: "failed", finishedSeq: 4, finishedAt: NOW, error: "You've hit your weekly limit" }),
        job("stall check", { status: "failed", exitCode: 144, finishedSeq: 5, finishedAt: NOW, error: "x\nTerminated" }),
        job("watch", { kind: "monitor", status: "failed", finishedSeq: 6, finishedAt: NOW }),
      ],
    });
    expect(headings()).toEqual(["Finished since you last looked"]);
    expect(row("Tester")!.textContent).toContain("You've hit your weekly limit");
    expect(row("stall check")!.textContent).toContain("exit 144 · Terminated");
    expect(row("watch")).toBeTruthy();
  });

  it("does not say a row's title again under it, nor call it by its id when it said anything", () => {
    mount({
      jobs: [
        job("s1", { name: "Watch CI", activity: "Watch CI" }),
        job("b4q", { name: undefined, status: "completed", activity: "Routine check", finishedSeq: 5, finishedAt: NOW }),
      ],
    });
    expect(screen.getByRole("button", { name: "Show Watch CI, running" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show Routine check, done" })).toBeTruthy();
  });

  it("places a failed shell a running subagent ran under it, as done work", () => {
    mount({
      jobs: [
        job("a1", { kind: "agent", name: "Explore" }),
        job("sh1", { name: "pnpm e2e", parentJobId: "a1", status: "failed", exitCode: 1, finishedSeq: 4, finishedAt: NOW }),
      ],
    });
    expect(headings()).toEqual(["Agents1 running"]);
    expect(row("a1")!.parentElement!.contains(row("sh1"))).toBe(true);
  });

  it("nests a subagent's shell under the agent", () => {
    mount({
      jobs: [job("a1", { kind: "agent", name: "Explore" }), job("sh1", { name: "npm run dev", parentJobId: "a1" })],
    });
    expect(headings()).toEqual(["Agents1 running"]);
    expect(row("a1")!.parentElement!.contains(row("sh1"))).toBe(true);
    expect(row("sh1")!.parentElement!.contains(row("a1"))).toBe(false);
  });

  it("keeps a thread with hundreds of finished jobs to what runs, and the rest behind a fold", () => {
    const finished = Array.from({ length: 300 }, (_, i) =>
      job(`done${i}`, { status: "completed", exitCode: 0, finishedSeq: i + 1, finishedAt: NOW - i }),
    );
    mount({ jobs: [job("dev", { name: "npm run dev" }), ...finished], historyCount: 200, lastViewedSeq: 1000 });

    expect(document.querySelectorAll("[data-node]").length).toBe(1);
    expect(row("dev")).toBeTruthy();
    expect(headings()).toEqual(["Commands1 running"]);
    const fold = screen.getByRole("button", { name: /Earlier work · 500/ });

    fireEvent.click(fold);
    expect(fetchWorkHistory).toHaveBeenCalledWith("s1", undefined, expect.anything());
  });

  it("lists as earlier work only the finished jobs no section above shows", async () => {
    const unseen = job("unseen", { name: "sleep 1700", status: "interrupted", finishedSeq: 9 });
    const old = job("old", { name: "pnpm build", status: "completed", exitCode: 0, finishedSeq: 3 });
    vi.mocked(fetchWorkHistory).mockResolvedValue({ turns: [{ turnId: "t1", jobs: [unseen, old] }] });
    mount({ jobs: [unseen], historyCount: 1, lastViewedSeq: 5 });

    fireEvent.click(screen.getByRole("button", { name: /Earlier work · 1/ }));
    await screen.findByText("pnpm build");
    expect(screen.getAllByText("sleep 1700")).toHaveLength(1);
  });

  it("folds a long list of what finished since the reader looked", () => {
    const finished = Array.from({ length: 40 }, (_, i) =>
      job(`done${i}`, { status: "completed", exitCode: 0, finishedSeq: 10 + i, finishedAt: NOW - i }),
    );
    mount({ jobs: finished, lastViewedSeq: 1 });
    expect(document.querySelectorAll("[data-node]").length).toBe(5);

    fireEvent.click(screen.getByRole("button", { name: "35 more" }));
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

  it("goes to a child thread when its row is pressed, on a phone and a desktop alike", () => {
    for (const phone of [false, true]) {
      viewport(phone ? "phone" : "desktop");
      const { actions } = mount({ threads: threads(), phone });
      fireEvent.click(screen.getByRole("button", { name: /^Open thread Fix login/ }));
      expect(actions.openThread).toHaveBeenCalledWith("c1");
      cleanup();
    }
  });

  it("shows a thread under a child as a row of its own", () => {
    const { actions } = mount({
      threads: [...threads(), meta("g1", { parentId: "c1", title: "Review login", attention: "working" })],
    });
    expect(headings()).toEqual(["Threads2 running"]);
    fireEvent.click(screen.getByRole("button", { name: /^Open thread Review login/ }));
    expect(actions.openThread).toHaveBeenCalledWith("g1");
  });

  it("shows the three newest unread threads, and the rest behind one fold, a page at a time", () => {
    const old = Array.from({ length: 45 }, (_, i) => meta(`old${i}`, { parentId: "s1", updatedAt: i }));
    const fresh = Array.from({ length: 7 }, (_, i) => meta(`new${i}`, { parentId: "s1", headSeq: 9, lastViewedSeq: 1, updatedAt: i }));
    mount({ threads: [meta("s1"), ...old, ...fresh] });
    const rows = () => document.querySelectorAll("[data-node]").length;
    expect(rows()).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "49 more finished" }));
    expect(rows()).toBe(23);
    fireEvent.click(screen.getByRole("button", { name: "29 more" }));
    expect(rows()).toBe(43);
    fireEvent.click(screen.getByRole("button", { name: "49 more finished" }));
    expect(rows()).toBe(3);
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

  it("does not call a thread that recovered from a failure failed", () => {
    mount({ threads: [meta("s1"), meta("c1", { parentId: "s1", title: "Fix login", failSeq: 0, headSeq: 9, lastViewedSeq: 9 })] });
    expect(headings()).toEqual(["Threads"]);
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
  it("opens the job asked for, and a later render with the same nonce leaves the list be", () => {
    const jobs = [job("sh1", { name: "npm run dev", outputFile: "/tmp/o" })];
    const { refocus, actions } = mount({ jobs, focus: { jobId: "sh1", nonce: 3 } });
    expect(screen.getByRole("toolbar", { name: "Output" })).toBeTruthy();
    expect(actions.command).toHaveBeenCalledWith("thread_job_output", expect.objectContaining({ jobId: "sh1" }));

    fireEvent.click(screen.getByRole("button", { name: "All work" }));
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();
    refocus({ jobId: "sh1", nonce: 3 });
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();

    refocus({ jobId: "sh1", nonce: 4 });
    expect(screen.getByRole("toolbar", { name: "Output" })).toBeTruthy();
  });

  it("goes back to the list when the view is asked for with no job while a job is open", () => {
    const jobs = [job("sh1", { name: "npm run dev" })];
    const { refocus } = mount({ jobs, focus: { jobId: "sh1", nonce: 1 } });
    act(() => refocus({ nonce: 2 }));
    expect(screen.queryByRole("toolbar", { name: "Output" })).toBeNull();
    expect(row("sh1")).toBeTruthy();
  });
});
