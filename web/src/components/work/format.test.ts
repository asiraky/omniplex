import { describe, expect, it } from "vitest";

import type { WorkNode, WorkRollup, WorkState } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";

import { beyondItself, nodeLine, spentText } from "./format";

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
