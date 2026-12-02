// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { createThreadStore, ThreadStoreContext } from "~/app/threadStore";
import type { Item, Job, ThreadState } from "~/protocol";
import { render } from "~/test/harness";

import { JobsCard } from "./JobsCard";

const spawn = (id: string, over: Partial<Item> = {}): Item => ({
  id,
  kind: "tool",
  toolKind: "agent",
  title: `spawn ${id}`,
  status: "in_progress",
  ...over,
});

const job = (over: Partial<Job> & { id: string }): Job => ({
  depth: 0,
  kind: "agent",
  status: "running",
  usage: {},
  ...over,
});

function mount(state: ThreadState, ui: React.ReactElement) {
  return render(<ThreadStoreContext.Provider value={createThreadStore(state)}>{ui}</ThreadStoreContext.Provider>);
}

describe("the agents card", () => {
  it("opens the panel on the agent tapped, or on the roster when it has no job yet", () => {
    const onOpen = vi.fn();
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [job({ id: "j1", toolCallId: "a", name: "Explore" })],
    };
    mount(state, <JobsCard items={[spawn("a"), spawn("b", { status: "pending" })]} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole("button", { name: /Explore, running/ }));
    expect(onOpen).toHaveBeenLastCalledWith("j1");

    fireEvent.click(screen.getByRole("button", { name: /spawn b, queued/ }));
    expect(onOpen).toHaveBeenLastCalledWith(undefined);
  });

  it("shows what a running agent is doing, and why a failed one failed", () => {
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [
        job({ id: "j1", toolCallId: "a", name: "Explore", activity: "Reading rows.ts" }),
        job({ id: "j2", toolCallId: "b", name: "Fix", status: "failed", error: "rate limited" }),
      ],
    };
    mount(state, <JobsCard items={[spawn("a"), spawn("b")]} />);
    expect(screen.getByText("Reading rows.ts")).toBeTruthy();
    expect(screen.getByText("rate limited")).toBeTruthy();
    expect(screen.getByText("2 agents")).toBeTruthy();
  });

  it("ticks a running agent's time and freezes a finished one's", () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const state: ThreadState = {
        ...emptyState("s1"),
        jobs: [
          job({ id: "j1", toolCallId: "a", name: "Live", startedAt: now - 5_000 }),
          job({ id: "j2", toolCallId: "b", name: "Done", status: "completed", startedAt: now - 90_000, finishedAt: now - 30_000 }),
          // Settled but never stamped: no clock rather than one that runs forever.
          job({ id: "j3", toolCallId: "c", name: "Old", status: "completed", startedAt: now - 10_000 }),
        ],
      };
      mount(state, <JobsCard items={[spawn("a"), spawn("b"), spawn("c")]} />);
      const time = (name: RegExp) => screen.getByRole("button", { name }).textContent;
      expect(time(/Live/)).toContain("5s");
      expect(time(/Done/)).toContain("1m 0s");
      vi.advanceTimersByTime(3_000);
      expect(time(/Live/)).toContain("8s");
      expect(time(/Done/)).toContain("1m 0s");
      expect(time(/Old/)).not.toMatch(/\d+s/);
    } finally {
      vi.useRealTimers();
    }
  });

  const rows = () => screen.getAllByRole("listitem").map((li) => li.textContent);

  it("is one line an agent once the turn goes on without them, live or ended", () => {
    const now = Date.now();
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [
        job({ id: "j1", toolCallId: "a", name: "Live", activity: "Reading rows.ts", startedAt: now }),
        job({ id: "j2", toolCallId: "b", name: "Done", status: "completed", startedAt: now - 130_000, finishedAt: now }),
        job({ id: "j3", toolCallId: "c", name: "Broke", status: "failed", error: "rate limited\nat x" }),
        job({ id: "j4", toolCallId: "d", name: "Cut", status: "stopped" }),
      ],
    };
    const done = { status: "completed" as const };
    mount(state, <JobsCard items={[spawn("a", done), spawn("b", done), spawn("c", done), spawn("d", done)]} />);
    expect(rows()).toEqual(["Liverunning", "Donedone · 2m 10s", "Brokefailed · rate limited", "Cutstopped"]);
  });

  it("is one line for an agent sent to the background whose call has not returned", () => {
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [job({ id: "j1", toolCallId: "a", name: "Away", backgrounded: true, activity: "Reading" })],
    };
    mount(state, <JobsCard items={[spawn("a")]} />);
    expect(rows()).toEqual(["Awayrunning"]);
  });

  it("stays a card while the turn waits on one, and settles to lines when its call returns", () => {
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [job({ id: "j1", toolCallId: "a", name: "Explore", activity: "Reading rows.ts" })],
    };
    const view = mount(state, <JobsCard items={[spawn("a"), spawn("b", { status: "completed" })]} />);
    expect(screen.getByText("Reading rows.ts")).toBeTruthy();
    view.unmount();
    mount(state, <JobsCard items={[spawn("a", { status: "completed" }), spawn("b", { status: "completed" })]} />);
    expect(screen.queryByText("Reading rows.ts")).toBeNull();
  });
});
