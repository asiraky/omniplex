import { describe, expect, it } from "vitest";

import { nodeState, type WorkNode, type WorkState } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";

import { liveCount, spentText } from "./format";
import { nodeLine } from "./line";

const thread = (state: WorkState, over: Partial<ThreadMeta> = {}, children: WorkNode[] = []): WorkNode => ({
  kind: "thread",
  id: "c1",
  state,
  thread: { id: "c1", title: "c1", createdAt: 0, ...over } as ThreadMeta,
  children,
  moreDone: 0,
});

describe("liveCount", () => {
  it("counts the kinds asked for at any depth, going, quiet or waiting, and nothing finished", () => {
    const agent = (state: WorkState, children: WorkNode[] = []): WorkNode => ({ kind: "agent", id: "a", state, children, moreDone: 0 });
    const shell: WorkNode = { kind: "shell", id: "s", state: "running", children: [], moreDone: 0 };
    const nodes = [agent("done", [agent("quiet"), shell]), agent("waiting"), agent("stopped")];
    expect(liveCount(nodes, "agent")).toBe(2);
    expect(liveCount(nodes, "shell", "monitor")).toBe(1);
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
  it("says where it stands, with what it runs for itself", () => {
    expect(nodeLine(thread("running", { attention: "working", work: { a: 2, s: 1, m: 1 } }), 0)).toEqual({
      text: "working · 2 agents · 2 commands",
    });
  });

  it("says nothing of the threads under it, which have rows of their own", () => {
    const under = thread("running", { attention: "working" });
    expect(nodeLine(thread("done", { attention: "needs_prompt" }, [under]), 0).text).toBe("done");
  });

  it("says what it waits on, in the warn tone, and what failed in the fail tone", () => {
    expect(nodeLine(thread("waiting", { attention: "needs_permission" }), 0)).toMatchObject({ tone: "warn" });
    expect(nodeLine(thread("failed", { attention: "failed" }), 0)).toMatchObject({ tone: "fail" });
  });
});

describe("nodeLine for a job", () => {
  const ended = (over: Partial<Job>): WorkNode => {
    const job = { id: "j", kind: "shell", status: "failed", usage: {}, ...over } as Job;
    return { kind: job.kind as WorkNode["kind"], id: "j", state: nodeState(job, 0, new Set()), job, children: [], moreDone: 0 };
  };

  it("says how a failed job ended, whatever its kind, with no tone", () => {
    expect(nodeLine(ended({ exitCode: 144, error: "polling\nTerminated\n" }), 0)).toEqual({ text: "exit 144 · Terminated" });
    expect(nodeLine(ended({ kind: "monitor", error: "gone" }), 0)).toEqual({ text: "gone" });
    expect(nodeLine(ended({ kind: "agent", error: "You've hit your weekly limit" }), 0)).toEqual({ text: "You've hit your weekly limit" });
    expect(nodeLine(ended({}), 0)).toEqual({ text: "failed" });
  });

  it("still says a plain stop is a stop", () => {
    expect(nodeLine(ended({ status: "stopped" }), 0)).toEqual({ text: "stopped" });
  });
});
