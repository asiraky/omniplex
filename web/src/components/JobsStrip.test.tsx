// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { WorkRollup } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";
import { render, viewport } from "~/test/harness";
import { threadTree } from "~/threadTree";

import { JobsStrip } from "./JobsStrip";

const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

const NONE: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };
const roll = (over: Partial<WorkRollup>): WorkRollup => ({ ...NONE, ...over });

const job = (id: string, over: Partial<Job> = {}): Job =>
  ({ id, kind: "agent", status: "running", name: id, startedAt: Date.now(), usage: {}, ...over }) as Job;

beforeEach(() => localStorage.clear());

function mount(
  props: Partial<React.ComponentProps<typeof JobsStrip>> = {},
  work: { jobs?: Job[]; children?: ThreadMeta[]; ackSeq?: number } = {},
) {
  const on = {
    onOpen: vi.fn(),
    onOpenWaiting: vi.fn(),
    onOpenJob: vi.fn(),
    onOpenThread: vi.fn(),
    onShowInChat: vi.fn(),
  };
  const tree = threadTree([
    thread("s1", { workAckSeq: work.ackSeq ?? 0 }),
    ...(work.children ?? []).map((c) => ({ ...c, parentId: "s1" })),
  ]);
  render(
    <ThreadStoreContext.Provider value={createThreadStore({ ...emptyState("s1"), jobs: work.jobs ?? [] })}>
      <JobsStrip threadId="s1" tree={tree} rollup={NONE} needsYou={[]} {...on} {...props} />
    </ThreadStoreContext.Provider>,
  );
  return on;
}

// The counts as read, the arrow at the end left out.
const segments = () =>
  screen
    .getAllByRole("button")
    .map((b) => b.textContent)
    .filter((t) => t);

const toggle = () => screen.getByRole("button", { name: "Show running work" });

// Radix opens its menus on pointerdown, not click.
function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false });
}

describe("JobsStrip", () => {
  it("stays away with no work", () => {
    mount();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says the worst first: needs you, failed, running, watching", () => {
    mount({
      rollup: roll({ running: 4, watching: 2, needsYou: 1, failed: 3 }),
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    expect(segments()).toEqual(["1 needs you", "3 failed", "4 running", "2 watching"]);
  });

  it("leaves out what is not there", () => {
    mount({ rollup: roll({ failed: 1, watching: 2 }) });
    expect(segments()).toEqual(["1 failed", "2 watching"]);
  });

  it("drops watching on a phone when there is anything else to say", () => {
    viewport("phone");
    mount({ rollup: roll({ running: 1, watching: 2 }) });
    expect(segments()).toEqual(["1 running"]);
  });

  it("keeps watching on a phone when it is all there is", () => {
    viewport("phone");
    mount({ rollup: roll({ watching: 2 }) });
    expect(segments()).toEqual(["2 watching"]);
  });

  it("opens the Work view at the section a segment names", () => {
    const { onOpen, onOpenWaiting } = mount({ rollup: roll({ failed: 1, running: 2 }) });
    fireEvent.click(screen.getByRole("button", { name: "1 failed" }));
    expect(onOpen).toHaveBeenLastCalledWith("failed");
    fireEvent.click(screen.getByRole("button", { name: "2 running" }));
    expect(onOpen).toHaveBeenLastCalledWith("running");
    fireEvent.click(screen.getByRole("button", { name: "All work" }));
    expect(onOpen).toHaveBeenLastCalledWith();
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("goes straight to the one thread waiting, not the Work view", () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 1, running: 2 }),
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(onOpenWaiting).toHaveBeenCalledWith("c");
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the Work view's Needs you when this thread asks too", () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 3 }),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "3 needs you" }));
    expect(onOpen).toHaveBeenCalledWith("needsYou");
    expect(onOpenWaiting).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the Work view's Needs you when only this thread asks", () => {
    const { onOpen } = mount({ rollup: roll({ needsYou: 1 }) });
    fireEvent.click(screen.getByRole("button", { name: "1 needs you" }));
    expect(onOpen).toHaveBeenCalledWith("needsYou");
  });

  it("lists only the waiting threads when several wait, and goes to the one picked", async () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 3, running: 5 }),
      needsYou: [
        thread("a", { attention: "needs_permission" }),
        thread("b", { attention: "needs_answer", title: "" }),
        thread("c", { attention: "failed" }),
      ],
    });
    openMenu("3 needs you");
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Thread aNeeds approval",
      "UntitledNeeds answer",
      "Thread cFailed",
      "All work",
    ]);
    fireEvent.click(items[1]);
    await waitFor(() => expect(onOpenWaiting).toHaveBeenCalledWith("b"));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the Work view a tap away from the list", async () => {
    const { onOpen, onOpenWaiting } = mount({
      rollup: roll({ needsYou: 2 }),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 needs you");
    fireEvent.click(await screen.findByRole("menuitem", { name: "All work" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("needsYou"));
    expect(onOpenWaiting).not.toHaveBeenCalled();
  });

  it("leaves focus where the pick put it, not back on the pill", async () => {
    const card = document.createElement("button");
    document.body.append(card);
    mount({
      rollup: roll({ needsYou: 2 }),
      onOpenWaiting: () => card.focus(),
      needsYou: [thread("a", { attention: "needs_permission" }), thread("b", { attention: "needs_permission" })],
    });
    openMenu("2 needs you");
    fireEvent.click((await screen.findAllByRole("menuitem"))[0]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(card);
    card.remove();
  });
});

describe("JobsStrip's one line", () => {
  it("names the one thing live: its name, what it is doing and for how long", () => {
    mount(
      { rollup: roll({ running: 1 }) },
      { jobs: [job("a", { name: "Ticker", activity: "Reading work.go", startedAt: Date.now() - 46_000 })] },
    );
    expect(toggle().textContent).toContain("Ticker");
    expect(toggle().textContent).toContain("Reading work.go");
    expect(toggle().textContent).toContain("46s");
    expect(toggle().textContent).not.toContain("+");
  });

  it("says how many more there are, counting what the badge counts", () => {
    mount(
      { rollup: roll({ running: 2, watching: 1 }) },
      { jobs: [job("Old", { lastActivityAt: Date.now() - 60_000 }), job("New", { lastActivityAt: Date.now() }), job("sh", { kind: "shell" })] },
    );
    expect(toggle().textContent).toContain("New");
    expect(toggle().textContent).toContain("+2");
  });

  it("keeps what failed first, as a count, with the live one after it", () => {
    const { onOpen } = mount(
      { rollup: roll({ running: 1, failed: 1 }) },
      { jobs: [job("Live"), job("Broke", { status: "failed", finishedSeq: 3 })] },
    );
    expect(segments()[0]).toBe("1 failed");
    expect(toggle().textContent).toContain("Live");
    expect(toggle().textContent).not.toContain("Broke");
    fireEvent.click(screen.getByRole("button", { name: "1 failed" }));
    expect(onOpen).toHaveBeenCalledWith("failed");
  });

  it("names no shell on a phone when something failed, and still opens the list", () => {
    viewport("phone");
    mount(
      { rollup: roll({ watching: 1, failed: 1 }) },
      { jobs: [job("watcher", { kind: "shell" }), job("Broke", { status: "failed", finishedSeq: 3 })] },
    );
    expect(segments()).toEqual(["1 failed"]);
    expect(toggle()).toBeTruthy();
  });

  it("leaves another thread's jobs out while the store still holds it", () => {
    mount({ threadId: "s2", rollup: roll({ running: 1 }) }, { jobs: [job("Other")] });
    expect(segments()).toEqual(["1 running"]);
  });
});

describe("JobsStrip's list", () => {
  async function open(...args: Parameters<typeof mount>) {
    const on = mount(...args);
    fireEvent.click(toggle());
    await screen.findByRole("list", { name: "Running work" });
    return on;
  }
  const rowNames = () => screen.getAllByRole("listitem").map((li) => li.querySelector("button")!.getAttribute("aria-label"));

  it("lists what failed, then what runs, then shells, four at most", async () => {
    await open(
      { rollup: roll({ running: 2, failed: 1, watching: 2 }) },
      {
        jobs: [
          job("sh1", { kind: "shell" }),
          job("sh2", { kind: "shell" }),
          job("A", { lastActivityAt: Date.now() - 60_000 }),
          job("B", { lastActivityAt: Date.now(), activity: "Writing" }),
          job("Broke", { status: "failed", finishedSeq: 3, error: "no network" }),
        ],
      },
    );
    expect(rowNames()).toHaveLength(4);
    expect(rowNames().slice(0, 3)).toEqual(["Broke, no network", "B, Writing", "A, working…"]);
  });

  it("lists no failed shell or monitor, at any depth: only the work that runs", async () => {
    await open(
      { rollup: roll({ running: 1 }) },
      {
        jobs: [
          job("A", { activity: "Reading" }),
          job("stall", { kind: "shell", status: "failed", exitCode: 144, finishedSeq: 3 }),
          job("watch", { kind: "monitor", status: "failed", finishedSeq: 4 }),
          job("e2e", { kind: "shell", parentJobId: "A", status: "failed", exitCode: 1, finishedSeq: 5 }),
        ],
      },
    );
    expect(rowNames()).toEqual(["A, Reading"]);
  });

  it("shows three on a phone", async () => {
    viewport("phone");
    await open({ rollup: roll({ running: 5 }) }, { jobs: ["a", "b", "c", "d", "e"].map((id) => job(id)) });
    expect(rowNames()).toHaveLength(3);
  });

  it("opens a job on its row, a thread on its own, and everything from All work", async () => {
    const on = await open(
      { rollup: roll({ running: 2 }) },
      { jobs: [job("A")], children: [thread("kid", { title: "Kid", attention: "working" })] },
    );
    fireEvent.click(screen.getByRole("button", { name: /^A,/ }));
    expect(on.onOpenJob).toHaveBeenCalledWith("A");
    fireEvent.click(screen.getByRole("button", { name: /^Kid,/ }));
    expect(on.onOpenThread).toHaveBeenCalledWith("kid");
    fireEvent.click(screen.getByRole("button", { name: "All work" }));
    expect(on.onOpen).toHaveBeenCalledWith();
  });

  it("shows a row in the chat, and offers it only where the chat started it", async () => {
    const on = await open({ rollup: roll({ running: 2 }) }, { jobs: [job("A", { toolCallId: "t1" }), job("B")] });
    const buttons = screen.getAllByRole("button", { name: "Show in chat" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(on.onShowInChat).toHaveBeenCalledWith(expect.objectContaining({ id: "A" }));
  });

  it("stays open on this device until closed", async () => {
    await open({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    cleanup();
    mount({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    expect(await screen.findByRole("list", { name: "Running work" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide running work" }));
    expect(screen.queryByRole("list")).toBeNull();
    cleanup();
    mount({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    expect(toggle()).toBeTruthy();
  });
});
