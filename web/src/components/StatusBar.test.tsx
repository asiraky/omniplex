// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { shortTime } from "~/lib/scheduleTime";
import { forgetShownProblems } from "~/lib/statusBar";
import type { WorkRollup } from "~/lib/work";
import type { Job, ScheduledPrompt, ThreadMeta } from "~/protocol";
import { render, viewport, wrap } from "~/test/harness";
import { threadTree } from "~/threadTree";

import { StatusBar, type StatusBarProps } from "./StatusBar";

const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

const NONE: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };
const roll = (over: Partial<WorkRollup>): WorkRollup => ({ ...NONE, ...over });

const job = (id: string, over: Partial<Job> = {}): Job =>
  ({ id, kind: "agent", status: "running", name: id, startedAt: Date.now(), usage: {}, ...over }) as Job;

const reader = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (h: number, m: number) => new Date(2026, 11, 4, h, m).getTime();

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 1,
  prompt: "",
  dueAt: Date.now() + 60_000,
  timeZone: reader,
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
  forgetShownProblems();
});

type Work = { jobs?: Job[]; children?: ThreadMeta[]; ackSeq?: number };

function mount(props: Partial<StatusBarProps> = {}, work: Work = {}) {
  const on = {
    onOpenWork: vi.fn(),
    onOpenWaiting: vi.fn(),
    onOpenJob: vi.fn(),
    onOpenThread: vi.fn(),
    onShowInChat: vi.fn(),
    onEditSchedule: vi.fn(),
    onScheduleAction: vi.fn(async () => {}),
  };
  const store = createThreadStore({ ...emptyState("s1"), jobs: work.jobs ?? [] });
  const ui = (p: Partial<StatusBarProps>, w: Work) => {
    const tree = threadTree([
      thread("s1", { workAckSeq: w.ackSeq ?? 0 }),
      ...(w.children ?? []).map((c) => ({ parentId: "s1", ...c })),
    ]);
    return (
      <ThreadStoreContext.Provider value={store}>
        <StatusBar threadId="s1" tree={tree} rollup={NONE} needsYou={[]} {...on} {...p} />
      </ThreadStoreContext.Provider>
    );
  };
  const { rerender } = render(ui(props, work));
  return {
    ...on,
    /** New props, and the store's jobs with them when given. */
    update(next: Partial<StatusBarProps>, w: Work = work) {
      if (w.jobs) act(() => store.set({ ...emptyState("s1"), jobs: w.jobs! }));
      rerender(wrap(ui({ ...props, ...next }, w)));
    },
  };
}

const bar = () => screen.getByRole("button", { expanded: false });
const openBar = () => screen.getByRole("button", { expanded: true });
const panel = () => screen.queryByRole("region", { name: "Work and schedules" });
const cards = () => document.querySelectorAll("[data-schedule-id]");
const label = () => (screen.queryByRole("button", { expanded: false }) ?? openBar()).getAttribute("aria-label")!;
async function open(...args: Parameters<typeof mount>) {
  const on = mount(...args);
  // A problem has opened it already.
  if (!screen.queryByRole("button", { expanded: true })) fireEvent.click(bar());
  await screen.findByRole("region", { name: "Work and schedules" });
  return on;
}
const rowNames = () =>
  screen.getAllByRole("listitem").map((li) => li.querySelector("button")!.getAttribute("aria-label"));

describe("StatusBar", () => {
  it("stays away with no work and no schedules", () => {
    mount({ schedules: [schedule({ kind: "limit" }), schedule({ id: "x", status: "sent" })] });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is one bar for work and schedules together", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(3, 0));
    mount(
      { rollup: roll({ running: 1 }), schedules: [schedule({ prompt: "poll", dueAt: at(12, 30), cron: "*/30 * * * *" })] },
      { jobs: [job("Ticker", { activity: "Reading work.go", startedAt: Date.now() - 46_000 })] },
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
    await waitFor(() => expect(label()).toMatch(/^Ticker, Reading work\.go, next schedule (12:30pm|12:30)$/));
    // The schedule is its time alone: not its name, not its rule.
    expect(bar().textContent).not.toContain("poll");
    expect(bar().textContent).not.toContain("every");
  });

  it("says the worst first: needs you, failed, running, watching", () => {
    mount({
      rollup: roll({ running: 4, watching: 2, needsYou: 1, failed: 3 }),
      needsYou: [thread("c", { attention: "needs_permission" })],
    });
    expect(label()).toBe("1 needs you, 3 failed, 4 running, 2 watching");
  });

  it("drops watching on a phone when there is anything else to say, and keeps it when it is all", () => {
    viewport("phone");
    mount({ rollup: roll({ running: 1, watching: 2 }) });
    expect(label()).toBe("1 running");
    cleanup();
    mount({ rollup: roll({ watching: 2 }) });
    expect(label()).toBe("2 watching");
  });

  it("names the one thing live and how many more, counting what the badge counts", () => {
    mount(
      { rollup: roll({ running: 2, watching: 1 }) },
      {
        jobs: [
          job("Old", { lastActivityAt: Date.now() - 60_000 }),
          job("New", { lastActivityAt: Date.now(), activity: "Writing" }),
          job("sh", { kind: "shell" }),
        ],
      },
    );
    expect(label()).toBe("New, Writing, 2 more");
    expect(bar().textContent).toContain("+2");
  });

  it("keeps what failed first, as a count, with the live one after it", () => {
    mount(
      { rollup: roll({ running: 1, failed: 1 }) },
      { jobs: [job("Live", { activity: "Reading" }), job("Broke", { status: "failed", finishedSeq: 3 })] },
    );
    expect(label()).toBe("1 failed, Live, Reading");
  });

  it("leaves another thread's jobs out while the store still holds it", () => {
    mount({ threadId: "s2", rollup: roll({ running: 1 }) }, { jobs: [job("Other")] });
    expect(label()).toBe("1 running");
  });

  it("shows only the soonest schedule's time, on the reader's clock whatever its zone", async () => {
    const zone = reader === "UTC" ? "Australia/Brisbane" : "UTC";
    const soon = schedule({ id: "a", timeZone: zone, dueAt: Date.now() + 60_000 });
    mount({ schedules: [schedule({ id: "b", dueAt: Date.now() + 3_600_000 }), soon] });
    await waitFor(() => expect(label()).toMatch(new RegExp(`next schedule ${shortTime(soon.dueAt)}$`)));
  });
});

describe("StatusBar's panel", () => {
  it("opens and closes on the bar, and is not remembered", async () => {
    await open({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    expect(openBar().getAttribute("aria-controls")).toBe(panel()!.id);
    fireEvent.click(openBar());
    expect(panel()).toBeNull();
    fireEvent.click(bar());
    await screen.findByRole("region", { name: "Work and schedules" });
    cleanup();
    mount({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    expect(panel()).toBeNull();
  });

  it("closes on Escape, and claims the key so it does not also stop the turn", async () => {
    await open({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(panel()).toBeNull();
  });

  it("lists what failed, then what runs, then shells; no failed shell or monitor", async () => {
    await open(
      { rollup: roll({ running: 2, failed: 1, watching: 1 }) },
      {
        jobs: [
          job("sh1", { kind: "shell" }),
          job("A", { lastActivityAt: Date.now() - 60_000 }),
          job("B", { lastActivityAt: Date.now(), activity: "Writing" }),
          job("Broke", { status: "failed", finishedSeq: 3, error: "no network" }),
          job("stall", { kind: "shell", status: "failed", exitCode: 144, finishedSeq: 4 }),
        ],
        ackSeq: 0,
      },
    );
    expect(rowNames()).toEqual(["Broke, no network", "B, Writing", "A, working…", expect.stringMatching(/^sh1,/)]);
  });

  it("goes from a delegated thread to the one under it that is asking", async () => {
    const deep = thread("deep", { title: "Deep", parentId: "mid", attention: "needs_permission" });
    const on = await open(
      { rollup: roll({ needsYou: 1 }), needsYou: [deep] },
      { children: [thread("mid", { title: "Mid", attention: "working" }), deep] },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Mid,/ }));
    expect(on.onOpenWaiting).toHaveBeenCalledWith("deep");
  });

  it("opens a job, a thread, a waiting thread and everything, closing as it goes", async () => {
    const on = await open(
      { rollup: roll({ running: 2, needsYou: 1 }), needsYou: [thread("ask", { attention: "needs_permission" })] },
      {
        jobs: [job("A")],
        children: [
          thread("kid", { title: "Kid", attention: "working" }),
          thread("ask", { title: "Asks", attention: "needs_permission" }),
        ],
      },
    );
    const reopen = async () => {
      expect(panel()).toBeNull();
      fireEvent.click(bar());
      await screen.findByRole("region", { name: "Work and schedules" });
    };
    // A waiting delegated thread goes where its card is.
    fireEvent.click(screen.getByRole("button", { name: /^Asks,/ }));
    expect(on.onOpenWaiting).toHaveBeenCalledWith("ask");
    expect(on.onOpenThread).not.toHaveBeenCalled();
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: /^A,/ }));
    expect(on.onOpenJob).toHaveBeenCalledWith("A");
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: /^Kid,/ }));
    expect(on.onOpenThread).toHaveBeenCalledWith("kid");
    await reopen();
    fireEvent.click(screen.getByRole("button", { name: /All work/ }));
    expect(on.onOpenWork).toHaveBeenCalled();
    expect(panel()).toBeNull();
  });

  it("shows a row in the chat, and offers it only where the chat started it", async () => {
    const on = await open({ rollup: roll({ running: 2 }) }, { jobs: [job("A", { toolCallId: "t1" }), job("B")] });
    const buttons = screen.getAllByRole("button", { name: "Show in chat" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(on.onShowInChat).toHaveBeenCalledWith(expect.objectContaining({ id: "A" }));
  });

  it("lists the schedules after the work, and acts on them without closing", async () => {
    const p = schedule({ prompt: "check the deploy" });
    const on = await open(
      { rollup: roll({ running: 1 }), schedules: [p, schedule({ id: "limit", prompt: "carry on", kind: "limit" })] },
      { jobs: [job("A")] },
    );
    const region = screen.getByRole("region", { name: "Scheduled messages" });
    expect(screen.getByRole("list", { name: "Running work" }).compareDocumentPosition(region)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    // The usage-limit card shows and cancels the continuation it armed.
    expect(cards()).toHaveLength(1);
    expect(screen.queryByText("carry on")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(on.onEditSchedule).toHaveBeenCalledWith(p);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send now" })));
    expect(on.onScheduleAction).toHaveBeenCalledWith("send_schedule", p);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(on.onScheduleAction).toHaveBeenCalledWith("cancel_schedule", p);
    expect(panel()).not.toBeNull();
  });

  it("says why an action failed", async () => {
    const on = await open({ schedules: [schedule({ prompt: "deploy" })] });
    on.onScheduleAction.mockRejectedValueOnce(new Error("provider is out of tokens"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send now" })));
    expect(screen.getByRole("alert").textContent).toBe("provider is out of tokens");
  });

  it("keeps an action in flight, and its failure, across closing the panel", async () => {
    const on = await open({ schedules: [schedule({ prompt: "deploy" })] });
    let fail!: (e: Error) => void;
    on.onScheduleAction.mockImplementationOnce(() => new Promise<void>((_, reject) => (fail = reject)));
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    fireEvent.click(openBar());
    expect(panel()).toBeNull();
    fireEvent.click(bar());
    await screen.findByRole("region", { name: "Work and schedules" });
    expect(screen.getByRole("button", { name: "Send now" })).toHaveProperty("disabled", true);

    fireEvent.click(openBar());
    await act(async () => fail(new Error("provider is out of tokens")));
    expect(screen.getByRole("alert").textContent).toBe("provider is out of tokens");
    expect(screen.getByRole("button", { name: "Send now" })).toHaveProperty("disabled", false);
  });

  it("counts down from the time of the render, not the last minute tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-11T10:00:00Z"));
    const { update } = await open({ rollup: roll({ running: 1 }) }, { jobs: [job("A")] });
    // 59 seconds after the tick, a schedule made for five minutes from now arrives.
    vi.setSystemTime(new Date("2026-11-11T10:00:59Z"));
    update({ schedules: [schedule({ dueAt: Date.now() + 5 * 60_000 })] });
    expect(screen.getByText(/in 5 min/)).toBeTruthy();
  });

  it("shows an agent's repeating new-thread schedule, and opens its last run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const p = schedule({
      id: "agent",
      title: "Backlog watch",
      prompt: "triage new issues",
      cron: "0 9 * * 1-5",
      timeZone: "Australia/Brisbane",
      dueAt: Date.now() + 3 * 3_600_000,
      target: "new",
      run: { harness: "codex", model: "gpt-5.5", effort: "high" },
      by: "agent",
      lastFiredAt: Date.now() - 86_400_000,
      lastOutcome: "started",
      lastThreadId: "run-7",
    });
    const on = await open({ schedules: [p] });
    expect(screen.getByText("by agent")).toBeTruthy();
    const detail = screen.getByText("0 9 * * 1-5").parentElement!.textContent!;
    expect(detail).toContain("in 3 h");
    expect(detail).toContain("new thread");
    expect(detail).toContain("gpt-5.5 · high");
    expect(screen.getByText("run started")).toBeTruthy();
    expect(screen.getByText(/^Last/).textContent).toMatch(/^Last Thu (8:00pm|20:00)/);
    expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open last run" }));
    expect(on.onOpenThread).toHaveBeenCalledWith("run-7");
    expect(panel()).toBeNull();
  });
});

describe("StatusBar on a problem", () => {
  it("opens by itself for a failed schedule, and again for a new failure after it was closed", async () => {
    const failed = schedule({ prompt: "deploy", status: "failed" });
    const { update } = mount({ schedules: [failed] });
    await screen.findByRole("region", { name: "Work and schedules" });
    expect(label()).toBe("schedule failed");
    expect(screen.getByRole("button", { name: "Retry now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reschedule" })).toBeTruthy();

    fireEvent.click(openBar());
    update({ schedules: [failed] });
    expect(panel()).toBeNull();
    update({ schedules: [failed, schedule({ id: "s2", prompt: "poll", status: "missed" })] });
    expect(cards()).toHaveLength(2);
    expect(label()).toBe("2 schedules need attention");
  });

  it("stays closed when one of two failures clears, and opens when one fails again", async () => {
    const failing = (id: string, lastFiredAt: number) =>
      schedule({ id, cron: "*/30 * * * *", lastFiredAt, lastOutcome: "failed" });
    const fixed = schedule({ id: "a", cron: "*/30 * * * *", lastOutcome: "sent" });
    const { update } = mount({ schedules: [failing("a", 1), failing("b", 1)] });
    await screen.findByRole("region", { name: "Work and schedules" });
    fireEvent.click(openBar());
    update({ schedules: [fixed, failing("b", 1)] });
    expect(panel()).toBeNull();
    update({ schedules: [fixed, failing("b", 2)] });
    expect(cards()).toHaveLength(2);
  });

  it("stays closed when a repeating schedule with an old miss comes due", async () => {
    const watch = (status: ScheduledPrompt["status"]) =>
      schedule({ cron: "*/30 * * * *", status, lastFiredAt: 1, lastOutcome: "missed" });
    const { update } = mount({ schedules: [watch("pending")] });
    await screen.findByRole("region", { name: "Work and schedules" });
    fireEvent.click(openBar());
    update({ schedules: [watch("ready")] });
    expect(panel()).toBeNull();
  });

  it("does not open for a rescheduled one-off's old miss", () => {
    mount({ schedules: [schedule({ prompt: "deploy", lastOutcome: "missed" })] });
    expect(panel()).toBeNull();
  });

  it("stays open once the problem it opened for is dealt with", async () => {
    const ok = schedule({ id: "ok", prompt: "poll" });
    const { update } = mount({ schedules: [schedule({ prompt: "deploy", status: "failed" }), ok] });
    await screen.findByRole("region", { name: "Work and schedules" });
    update({ schedules: [ok] });
    expect(cards()).toHaveLength(1);
    expect(label()).not.toContain("failed");
  });

  it("opens by itself once for failed work, and again for the next failure", async () => {
    const live = job("Live");
    const { update } = mount({ rollup: roll({ running: 1 }) }, { jobs: [live] });
    expect(panel()).toBeNull();
    update({ rollup: roll({ failed: 1 }) }, { jobs: [job("Live", { status: "failed", finishedSeq: 3 })] });
    await screen.findByRole("region", { name: "Work and schedules" });
    fireEvent.click(openBar());
    update({ rollup: roll({ failed: 1, running: 1 }) }, { jobs: [job("Live", { status: "failed", finishedSeq: 3 }), job("New")] });
    expect(panel()).toBeNull();
    update(
      { rollup: roll({ failed: 2 }) },
      { jobs: [job("Live", { status: "failed", finishedSeq: 3 }), job("New", { status: "failed", finishedSeq: 4 })] },
    );
    await screen.findByRole("region", { name: "Work and schedules" });
  });

  it("does not open again for the same problem on coming back to the thread", async () => {
    const failed = { jobs: [job("Live", { status: "failed", finishedSeq: 3 })] };
    mount({ rollup: roll({ failed: 1 }) }, failed);
    await screen.findByRole("region", { name: "Work and schedules" });
    fireEvent.click(openBar());
    cleanup();
    mount({ rollup: roll({ failed: 1 }) }, failed);
    expect(screen.getByRole("button", { name: "1 failed", expanded: false })).toBeTruthy();
    expect(panel()).toBeNull();
  });

  it("opens by itself once for a delegated thread that needs the user", async () => {
    const kid = (attention: ThreadMeta["attention"]) => thread("kid", { title: "Kid", attention });
    const { update } = mount({ rollup: roll({ running: 1 }) }, { children: [kid("working")] });
    expect(panel()).toBeNull();
    update(
      { rollup: roll({ needsYou: 1 }), needsYou: [kid("needs_permission")] },
      { children: [kid("needs_permission")] },
    );
    await screen.findByRole("region", { name: "Work and schedules" });
    expect(label()).toMatch(/^1 needs you/);
    fireEvent.click(openBar());
    update(
      { rollup: roll({ needsYou: 1, running: 1 }), needsYou: [kid("needs_permission")] },
      { children: [kid("needs_permission"), thread("other", { attention: "working" })] },
    );
    expect(panel()).toBeNull();
  });
});
