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

describe("a batch of subagents", () => {
  it("opens the panel on the agent tapped, or on the roster when it has no job yet", () => {
    const onOpen = vi.fn();
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [job({ id: "j1", toolCallId: "a", name: "Explore" })],
    };
    mount(state, <JobsCard items={[spawn("a"), spawn("b", { status: "pending" })]} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole("button", { name: /Explore, running/ }));
    expect(onOpen).toHaveBeenLastCalledWith("j1");

    fireEvent.click(screen.getByRole("button", { name: /spawn b, starting/ }));
    expect(onOpen).toHaveBeenLastCalledWith(undefined);
  });

  const rows = () => screen.getAllByRole("listitem").map((li) => li.textContent);

  it("is one line an agent, live or ended", () => {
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
    mount(state, <JobsCard items={[spawn("a"), spawn("b"), spawn("c"), spawn("d")]} />);
    expect(rows()).toEqual(["Liverunning", "Donedone · 2m 10s", "Brokefailed · rate limited", "Cutstopped"]);
  });

  it("goes by the call when no job is held for it", () => {
    mount(emptyState("s1"), <JobsCard items={[spawn("a", { status: "completed" }), spawn("b", { status: "cancelled" })]} />);
    expect(rows()).toEqual(["spawn adone", "spawn bcancelled"]);
  });

  it("says an agent with a request waiting waits on you", () => {
    const state: ThreadState = {
      ...emptyState("s1"),
      jobs: [job({ id: "j1", toolCallId: "a", name: "Explore" })],
      pendingPermissions: [{ requestId: "r1", jobId: "j1" } as ThreadState["pendingPermissions"][number]],
    };
    mount(state, <JobsCard items={[spawn("a")]} />);
    expect(rows()).toEqual(["Explorewaiting on you"]);
  });
});
