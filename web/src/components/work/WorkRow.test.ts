import { describe, expect, it } from "vitest";

import type { WorkNode, WorkRollup, WorkState } from "~/lib/work";
import type { ThreadMeta } from "~/protocol";

import { beyondItself } from "./WorkRow";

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
