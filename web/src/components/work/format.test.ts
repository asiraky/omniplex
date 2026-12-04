import { describe, expect, it } from "vitest";

import { nodeState, type WorkNode, type WorkRollup, type WorkState } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";

import { beyondItself, spentText } from "./format";
import { nodeLine, rowLine } from "./line";

const rollup = (needsYou: number): WorkRollup => ({ running: 2, watching: 1, needsYou, failed: 1 });

const thread = (state: WorkState): WorkNode => ({
  kind: "thread",
  id: "c1",
  state,
  thread: { id: "c1", title: "c1", createdAt: 0 } as ThreadMeta,
  children: [],
  moreDone: 0,
});

describe("beyondItself", () => {
  it("takes a waiting thread's own ask out of its rollup", () => {
    expect(beyondItself(thread("waiting"), rollup(3))).toEqual(rollup(2));
  });

  it("never goes below zero", () => {
    expect(beyondItself(thread("waiting"), rollup(0)).needsYou).toBe(0);
  });

  it("leaves a thread in any other state as it is", () => {
    for (const state of ["running", "failed", "done"] as const) {
      expect(beyondItself(thread(state), rollup(3))).toEqual(rollup(3));
    }
  });

  it("leaves a job's rollup as it is, waiting or not", () => {
    const agent: WorkNode = { kind: "agent", id: "a1", state: "waiting", children: [], moreDone: 0 };
    expect(beyondItself(agent, rollup(3))).toEqual(rollup(3));
  });
});

describe("spentText", () => {
  const job = (usage?: Job["usage"]) => ({ id: "j", usage }) as Job;

  it("sums tokens and dollars over the jobs on hand", () => {
    expect(spentText([job({ totalTokens: 400_000, cost: 1 }), job({ totalTokens: 12_000, cost: 0.2 }), job()], false)).toBe(
      "412k tok · $1.20",
    );
  });

  it("marks the sum a floor when some jobs are not on hand", () => {
    expect(spentText([job({ totalTokens: 5_000 })], true)).toBe("≥ 5k tok");
  });

  it("says nothing when nothing was spent, partial or not", () => {
    expect(spentText([job(), job({ totalTokens: 0 })], true)).toBe("");
  });

  it("floors a sub-cent cost", () => {
    expect(spentText([job({ cost: 0.004 })], false)).toBe("<$0.01");
  });
});

describe("nodeLine for a delegated thread", () => {
  const none: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };

  it("says a thread in its turn is working", () => {
    const n = { ...thread("running"), thread: { ...thread("running").thread!, attention: "working" } as ThreadMeta };
    expect(nodeLine(n, 0).text).toBe("working");
  });

  it("says what still runs under a thread whose turn ended", () => {
    const n = { ...thread("done"), rollup: { ...none, watching: 1 } };
    expect(nodeLine(n, 0).text).toBe("done · 1 still running");
  });

  it("says done when nothing runs under it", () => {
    expect(nodeLine({ ...thread("done"), rollup: none }, 0).text).toBe("done");
  });
});

describe("nodeLine for a job", () => {
  const ended = (over: Partial<Job>): WorkNode => {
    const job = { id: "j", kind: "shell", status: "failed", usage: {}, ...over } as Job;
    return { kind: job.kind as WorkNode["kind"], id: "j", state: nodeState(job, 0, new Set()), job, children: [], moreDone: 0 };
  };

  it("says how a failed shell or monitor ended, with no tone", () => {
    expect(nodeLine(ended({ exitCode: 144, error: "polling\nTerminated\n" }), 0)).toEqual({ text: "exit 144 · Terminated" });
    expect(nodeLine(ended({ kind: "monitor", error: "gone" }), 0)).toEqual({ text: "gone" });
    expect(nodeLine(ended({}), 0)).toEqual({ text: "ended" });
  });

  it("says a failed subagent failed, in the fail tone", () => {
    expect(nodeLine(ended({ kind: "agent", error: "context overflow" }), 0)).toEqual({ text: "context overflow", tone: "fail" });
    expect(nodeLine(ended({ kind: "agent" }), 0)).toEqual({ text: "failed", tone: "fail" });
  });

  it("still says a plain stop is a stop", () => {
    expect(nodeLine(ended({ status: "stopped" }), 0)).toEqual({ text: "stopped" });
  });
});

describe("rowLine", () => {
  const none: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };
  const row = (own: WorkState, state: WorkState, r: Partial<WorkRollup>, attention?: ThreadMeta["attention"]) => {
    const t = thread(own);
    return { node: { ...t, thread: { ...t.thread!, attention } as ThreadMeta, rollup: { ...none, ...r } }, state, muted: false };
  };

  it("says only what a waiting thread waits on", () => {
    expect(rowLine(row("waiting", "waiting", { needsYou: 1 }, "needs_permission"), 0)).toEqual({
      text: "needs approval",
      tone: "warn",
    });
  });

  it("says what waits under a thread that does not wait itself", () => {
    expect(rowLine(row("running", "waiting", { needsYou: 1 }), 0)).toEqual({ text: "1 under it needs you", tone: "warn" });
    expect(rowLine(row("running", "waiting", { needsYou: 2 }), 0).text).toBe("2 under it need you");
  });

  it("says what failed under it", () => {
    expect(rowLine(row("done", "failed", { failed: 2 }), 0)).toEqual({ text: "2 failed under it", tone: "fail" });
  });

  it("counts what runs on under a thread whose turn ended", () => {
    expect(rowLine(row("done", "running", { running: 1, watching: 2 }), 0)).toEqual({ text: "3 still running" });
  });

  it("is the thread's own line when the state is its own", () => {
    expect(rowLine(row("running", "running", { running: 3 }), 0).text).toBe("working");
  });
});
