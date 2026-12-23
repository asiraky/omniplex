// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import { shortTime } from "~/lib/scheduleTime";
import { beside } from "~/lib/work";
import type { Job, ScheduledPrompt, ThreadMeta } from "~/protocol";
import { render, viewport } from "~/test/harness";
import { threadTree } from "~/threadTree";

import { StatusBar, type StatusBarProps } from "./StatusBar";

const thread = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: `Thread ${id}`, createdAt: 0, ...over }) as ThreadMeta;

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

afterEach(() => vi.useRealTimers());

type Work = { own?: ThreadMeta["work"]; jobs?: Job[]; children?: ThreadMeta[]; held?: string };

/** The bar for thread s1, its counts taken off the list as the app takes them. */
function mount(props: Partial<StatusBarProps> = {}, { own, jobs = [], children = [], held = "s1" }: Work = {}) {
  const onOpenWork = vi.fn();
  const tree = threadTree([thread("s1", { work: own }), ...children.map((c) => ({ parentId: "s1", ...c }))]);
  render(
    <ThreadStoreContext.Provider value={createThreadStore({ ...emptyState(held), jobs })}>
      <StatusBar threadId="s1" tree={tree} work={beside(tree, "s1")} onOpenWork={onOpenWork} {...props} />
    </ThreadStoreContext.Provider>,
  );
  return onOpenWork;
}

const label = () => screen.getByRole("button").getAttribute("aria-label");

describe("StatusBar", () => {
  it("stays away with no work and no schedules", () => {
    mount({ schedules: [schedule({ kind: "limit" }), schedule({ id: "x", status: "sent" })] });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stays away when all there is failed, was reported and is over", () => {
    mount(
      {},
      {
        jobs: [job("Tester", { status: "failed", finishedSeq: 3, error: "weekly limit" })],
        children: [thread("done", { attention: "needs_prompt", headSeq: 9, failSeq: 0 })],
      },
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is one button to the Work view, whatever it says", () => {
    const onOpenWork = mount(
      { schedules: [schedule({ status: "failed" })] },
      { own: { a: 1, s: 1 }, children: [thread("c", { attention: "needs_permission" })] },
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button"));
    expect(onOpenWork).toHaveBeenCalledTimes(1);
  });

  it("says whether the Work view is open", () => {
    mount({ open: true }, { own: { a: 1 } });
    expect(screen.getByRole("button", { expanded: true })).toBeTruthy();
  });

  it("puts what needs the user first, then counts by kind", () => {
    mount(
      {},
      {
        own: { a: 3, s: 1, m: 1 },
        children: [thread("asks", { attention: "needs_permission" }), thread("busy", { attention: "working" })],
      },
    );
    expect(label()).toBe("Work: 1 needs you, 1 thread, 3 agents, 2 commands");
  });

  it("names the only thing running, and what it is doing", () => {
    mount({}, { own: { a: 1 }, jobs: [job("Ticker", { activity: "Reading work.go" })] });
    expect(label()).toBe("Work: Ticker, Reading work.go");
  });

  it("keeps the count until the store holds this thread's jobs", () => {
    mount({}, { own: { a: 1 }, jobs: [job("Other")], held: "s2" });
    expect(label()).toBe("Work: 1 agent");
  });

  it("says the same on a phone, leaving the fit to drop what is too wide", () => {
    viewport("phone");
    mount({}, { own: { a: 1, m: 2 } });
    expect(label()).toBe("Work: 1 agent, 2 commands");
  });

  it("shows only the soonest schedule's time, on the reader's clock whatever its zone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(3, 0));
    const zone = reader === "UTC" ? "Australia/Brisbane" : "UTC";
    const soon = schedule({ id: "a", timeZone: zone, prompt: "poll", dueAt: at(12, 30) });
    mount({ schedules: [schedule({ id: "b", dueAt: at(14, 0) }), soon] });
    await waitFor(() => expect(label()).toBe(`Work: next schedule ${shortTime(soon.dueAt)}`));
    expect(screen.getByRole("button").textContent).not.toContain("poll");
  });

  it("says a one-off schedule failed, and not that a repeating one did", () => {
    mount({ schedules: [schedule({ status: "failed" })] });
    expect(label()).toBe("Work: schedule failed");
  });
});
