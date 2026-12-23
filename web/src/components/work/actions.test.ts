import { describe, expect, it } from "vitest";

import type { WorkNode } from "~/lib/work";
import type { Job, ThreadMeta } from "~/protocol";

import { nodeActions } from "./actions";

const job = (over: Partial<Job> = {}): Job => ({
  id: "j1",
  toolCallId: "call1",
  depth: 0,
  kind: "shell",
  name: "pnpm test",
  status: "running",
  usage: {},
  ...over,
});

const jobNode = (j: Job): WorkNode => ({ kind: j.kind as WorkNode["kind"], id: j.id, state: "running", job: j, children: [], moreDone: 0 });

const threadNode = (over: Partial<ThreadMeta>): WorkNode => ({
  kind: "thread",
  id: "c1",
  state: "running",
  thread: { id: "c1", title: "c1", createdAt: 0, ...over } as ThreadMeta,
  children: [],
  moreDone: 0,
});

const keys = (n: WorkNode, harness?: string) => nodeActions(n, "s1", harness).map((a) => a.key);

describe("nodeActions", () => {
  it("lets a running shell of this thread be tailed, stopped, copied and found", () => {
    expect(keys(jobNode(job()))).toEqual(["tail", "stop", "copy", "jump"]);
  });

  it("finds a job the chat can place, by its call or by the agent it ran under, and no other", () => {
    expect(keys(jobNode(job({ toolCallId: undefined, parentJobId: "a1" })))).toContain("jump");
    expect(keys(jobNode(job({ toolCallId: undefined })))).not.toContain("jump");
  });

  it("opens an agent rather than tailing it, and has no command to copy", () => {
    expect(keys(jobNode(job({ kind: "agent", name: "Explore" })))).toEqual(["open", "stop", "jump"]);
  });

  it("tails a monitor only when it writes to a file", () => {
    expect(keys(jobNode(job({ kind: "monitor", outputFile: "/tmp/m" })))[0]).toBe("tail");
    expect(keys(jobNode(job({ kind: "monitor" })))[0]).toBe("open");
  });

  it("stops a paused job, and nothing finished", () => {
    expect(keys(jobNode(job({ status: "paused" })))).toContain("stop");
    expect(keys(jobNode(job({ status: "completed" })))).not.toContain("stop");
  });

  it("offers no stop for a job of a Pi thread, whose harness cannot stop one", () => {
    expect(keys(jobNode(job()), "pi")).toEqual(["tail", "copy", "jump"]);
    expect(keys(jobNode(job()), "claude")).toContain("stop");
  });

  it("offers nothing more for a failed job than for one that finished", () => {
    for (const kind of ["agent", "shell", "monitor"] as const)
      expect(keys(jobNode(job({ kind, status: "failed", finishedSeq: 5 })))).toEqual(keys(jobNode(job({ kind, status: "completed" }))));
  });

  it("interrupts a child thread that is working, or still has work running", () => {
    expect(keys(threadNode({ attention: "working" }))).toEqual(["open", "interrupt", "close"]);
    expect(keys(threadNode({ attention: "background" }))).toContain("interrupt");
    expect(keys(threadNode({ attention: "needs_prompt", work: { s: 1 } }))).toContain("interrupt");
    expect(keys(threadNode({ attention: "needs_prompt" }))).toEqual(["open", "close"]);
  });

  it("finds the call that started a thread this one delegated, and no deeper one's", () => {
    expect(keys(threadNode({ parentId: "s1" }))).toContain("jump");
    expect(keys(threadNode({ parentId: "c0" }))).not.toContain("jump");
  });

  it("does not offer to close a thread already closed", () => {
    expect(keys(threadNode({ attention: "closed" }))).toEqual(["open"]);
  });
});
