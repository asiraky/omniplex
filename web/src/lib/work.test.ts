import { describe, expect, it } from "vitest";

import type { Job, PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";
import { threadTree } from "~/threadTree";

import {
  beside,
  foldDone,
  jobPath,
  jobState,
  kindCounts,
  nodeState,
  onlyLive,
  ringBusy,
  tabBadge,
  threadRollup,
  workSections,
  type WorkInput,
  type WorkNode,
} from "./work";
import { mergeHistory } from "./workHistory";

const t = (id: string, over: Partial<ThreadMeta> = {}) =>
  ({ id, title: id, createdAt: 0, updatedAt: 0, headSeq: 1, lastViewedSeq: 1, ...over }) as ThreadMeta;

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id,
  depth: 0,
  kind: "agent",
  status: "running",
  usage: {},
  ...over,
});

const permission = (requestId: string, jobId?: string) =>
  ({ requestId, toolCallId: requestId, toolName: "Bash", title: requestId, options: [], jobId }) as PendingPermission;

const MIN = 60_000;
const NOTHING = new Set<string>();

describe("threadRollup", () => {
  it("adds a thread's own counts to everything under it", () => {
    const tree = threadTree([
      t("p", { work: { a: 1, s: 2 } }),
      t("c", { parentId: "p", work: { a: 2, m: 1 } }),
      t("g", { parentId: "c", work: { s: 1 } }),
      t("other", { work: { a: 9 } }),
    ]);
    expect(threadRollup(tree, "p")).toEqual({ running: 3, watching: 4, needsYou: 0 });
  });

  it("counts a live delegated thread as one running, but not the thread itself", () => {
    const tree = threadTree([
      t("p", { attention: "working" }),
      t("c", { parentId: "p", attention: "working" }),
      t("d", { parentId: "p", attention: "background", work: { a: 1 } }),
      t("e", { parentId: "p", attention: "needs_prompt" }),
    ]);
    expect(threadRollup(tree, "p").running).toBe(3);
  });

  it("counts a delegated thread that asks or failed as needing you, at least once", () => {
    const tree = threadTree([
      t("p", { work: { w: 1 } }),
      t("asks", { parentId: "p", attention: "needs_permission" }),
      t("counted", { parentId: "p", attention: "needs_answer", work: { w: 3 } }),
      t("failed", { parentId: "p", turnFailed: true, failSeq: 2, lastViewedSeq: 1 }),
    ]);
    expect(threadRollup(tree, "p").needsYou).toBe(1 + 1 + 3 + 1);
  });

  it("does not count the thread's own failed turn as needing you", () => {
    const tree = threadTree([t("p", { turnFailed: true }), t("q", { attention: "needs_permission" })]);
    expect(threadRollup(tree, "p").needsYou).toBe(0);
    expect(threadRollup(tree, "q").needsYou).toBe(1);
  });

  it("is zero for a thread not in the list", () => {
    expect(threadRollup(threadTree([]), "x")).toEqual({ running: 0, watching: 0, needsYou: 0 });
  });
});

describe("beside", () => {
  it("counts its own agents and commands, and each busy thread under it once, whatever that thread runs", () => {
    const tree = threadTree([
      t("p", { attention: "working", work: { a: 2, s: 1, m: 1 } }),
      t("c", { parentId: "p", attention: "working", work: { a: 4, s: 3 } }),
      t("g", { parentId: "c", attention: "background", work: { a: 1 } }),
      t("shells", { parentId: "p", work: { s: 2 } }),
      t("idle", { parentId: "p" }),
    ]);
    expect(beside(tree, "p")).toEqual({ needsYou: 0, threads: 2, agents: 2, commands: 2 });
  });

  it("counts each thread under it that asks or failed, but not itself", () => {
    const tree = threadTree([
      t("p", { attention: "needs_permission" }),
      t("asks", { parentId: "p", attention: "needs_answer", work: { w: 3 } }),
      t("broke", { parentId: "asks", failSeq: 2, lastViewedSeq: 1 }),
      t("recovered", { parentId: "p", failSeq: 0, lastViewedSeq: 1 }),
      t("seen", { parentId: "p", failSeq: 2, lastViewedSeq: 3 }),
    ]);
    expect(beside(tree, "p").needsYou).toBe(2);
  });

  it("is nothing for a thread not in the list", () => {
    expect(beside(threadTree([]), "x")).toEqual({ needsYou: 0, threads: 0, agents: 0, commands: 0 });
  });
});

describe("ringBusy", () => {
  it("spins for the thread's own turn or subagents", () => {
    const tree = threadTree([
      t("turn", { attention: "working" }),
      t("agents", { attention: "background" }),
      t("counted", { attention: "needs_permission", work: { a: 1 } }),
      t("idle"),
    ]);
    expect(["turn", "agents", "counted", "idle"].map((id) => ringBusy(tree, id))).toEqual([true, true, true, false]);
  });

  it("spins for a busy thread at any depth below", () => {
    const tree = threadTree([t("p"), t("c", { parentId: "p" }), t("g", { parentId: "c", work: { a: 1 } })]);
    expect(ringBusy(tree, "p")).toBe(true);
    expect(ringBusy(tree, "c")).toBe(true);
  });

  it("never spins for shells or monitors, here or below", () => {
    const tree = threadTree([t("p", { work: { s: 2, m: 1 } }), t("c", { parentId: "p", work: { s: 1 } })]);
    expect(ringBusy(tree, "p")).toBe(false);
  });

  it("survives a parent chain that loops", () => {
    const tree = threadTree([t("a", { parentId: "b" }), t("b", { parentId: "a" })]);
    expect(ringBusy(tree, "a")).toBe(false);
  });
});

describe("jobState", () => {
  const now = 100 * MIN;

  it("names a finished job by how it ended", () => {
    const states = (["completed", "failed", "stopped", "interrupted"] as const).map((status) =>
      jobState(job("j", { status }), now, NOTHING),
    );
    expect(states).toEqual(["done", "failed", "stopped", "interrupted"]);
  });

  it("reads any failed job as stopped for the Work model: its starter has the result", () => {
    const failed = (kind: Job["kind"]) => nodeState(job("j", { kind, status: "failed" }), now, NOTHING);
    expect([failed("agent"), failed("shell"), failed("monitor")]).toEqual(["stopped", "stopped", "stopped"]);
    expect(nodeState(job("j", { status: "completed" }), now, NOTHING)).toBe("done");
  });

  it("is waiting when a request names it, or the harness paused it", () => {
    expect(jobState(job("j"), now, new Set(["j"]))).toBe("waiting");
    expect(jobState(job("j", { status: "paused" }), now, NOTHING)).toBe("waiting");
  });

  it("goes quiet after five minutes for an agent and thirty for a shell or monitor", () => {
    const since = now - 6 * MIN;
    expect(jobState(job("a", { lastActivityAt: since }), now, NOTHING)).toBe("quiet");
    expect(jobState(job("s", { kind: "shell", lastActivityAt: since }), now, NOTHING)).toBe("running");
    expect(jobState(job("m", { kind: "monitor", lastActivityAt: now - 31 * MIN }), now, NOTHING)).toBe("quiet");
  });

  it("measures from the start when there has been no activity, and not at all with neither", () => {
    expect(jobState(job("a", { startedAt: now - 6 * MIN }), now, NOTHING)).toBe("quiet");
    expect(jobState(job("a", { startedAt: now - 6 * MIN, lastActivityAt: now - MIN }), now, NOTHING)).toBe("running");
    expect(jobState(job("a"), now, NOTHING)).toBe("running");
  });
});

describe("jobPath", () => {
  it("walks from the outermost job down to the one named", () => {
    const jobs = [job("a"), job("b", { parentJobId: "a" }), job("c", { parentJobId: "b" })];
    expect(jobPath(jobs, "c").map((j) => j.id)).toEqual(["a", "b", "c"]);
    expect(jobPath(jobs, undefined)).toEqual([]);
    expect(jobPath(jobs, "zz")).toEqual([]);
  });

  it("stops at a loop", () => {
    const jobs = [job("a", { parentJobId: "b" }), job("b", { parentJobId: "a" })];
    expect(jobPath(jobs, "a").map((j) => j.id)).toEqual(["b", "a"]);
  });
});

function sections(over: Partial<WorkInput>) {
  return workSections({
    threadId: "p",
    tree: threadTree([t("p")]),
    jobs: [],
    pending: [],
    lastViewedSeq: 0,
    historyCount: 0,
    now: 0,
    ...over,
  });
}

/** A tree as nested ids, `id:state` with `+N` for folded done. */
const shape = (nodes: WorkNode[]): unknown[] =>
  nodes.map((n) => {
    const label = `${n.id}:${n.state}${n.moreDone ? ` +${n.moreDone}` : ""}`;
    return n.children.length ? [label, shape(n.children)] : label;
  });

describe("workSections: needs you", () => {
  it("lists own approvals with the jobs above the asker, questions, then delegated threads with theirs", () => {
    const tree = threadTree([
      t("p"),
      t("c", { parentId: "p", attention: "working" }),
      t("g", { parentId: "c", attention: "needs_permission" }),
      t("f", { parentId: "p", attention: "failed" }),
    ]);
    const jobs = [job("a"), job("b", { parentJobId: "a" })];
    const q = { requestId: "q1", prompt: "?", schema: {} } as PendingElicitation;
    const card = { ...q, requestId: "card", card: { kind: "x" } } as unknown as PendingElicitation;
    const s = sections({ tree, jobs, pending: [permission("r1", "b"), permission("r2")], elicitations: [q, card] });
    expect(
      s.needsYou.map((e) =>
        e.kind === "thread"
          ? `${e.thread.id}<${e.crumb.map((c) => c.id).join(">")}`
          : `${e.request.requestId}<${e.crumb.map((c) => c.id).join(">")}`,
      ),
    ).toEqual(["r1<a>b", "r2<", "q1<", "g<c>g", "f<f"]);
  });
});

describe("workSections: agents and commands", () => {
  it("nests live jobs under their parents in start order, agents apart from commands, and marks a job a request names as waiting", () => {
    const jobs = [
      job("late", { startedAt: 30 }),
      job("agent", { startedAt: 10 }),
      job("sh", { kind: "shell", parentJobId: "agent", startedAt: 20 }),
      job("sub", { parentJobId: "agent", startedAt: 15 }),
      job("orphan", { kind: "monitor", parentJobId: "gone", startedAt: 5 }),
    ];
    const s = sections({ jobs, pending: [permission("r", "sub")] });
    expect(shape(s.agents)).toEqual([["agent:running", ["sub:waiting", "sh:running"]], "late:running"]);
    expect(shape(s.commands)).toEqual(["orphan:running"]);
  });

  it("keeps a finished job that holds a live one, as context", () => {
    const jobs = [job("agent", { status: "completed", finishedSeq: 3 }), job("sh", { kind: "shell", parentJobId: "agent" })];
    const s = sections({ jobs });
    expect(shape(s.agents)).toEqual([["agent:done", ["sh:running"]]]);
    expect(s.recent).toEqual([]);
  });

  it("shows a live parent's finished children, however they ended: the newest five, folding the rest", () => {
    const done = Array.from({ length: 7 }, (_, i) =>
      job(`d${i}`, { kind: "shell", parentJobId: "agent", status: "completed", startedAt: i, finishedAt: 100 + i, finishedSeq: 10 + i }),
    );
    const jobs = [
      job("agent"),
      ...done,
      job("stopped", { kind: "shell", parentJobId: "agent", status: "stopped", startedAt: 8, finishedAt: 200, finishedSeq: 51 }),
      job("bad", { parentJobId: "agent", status: "failed", startedAt: 9, finishedAt: 300, finishedSeq: 52 }),
    ];
    const s = sections({ jobs });
    expect(shape(s.agents)).toEqual([
      ["agent:running +4", ["d4:done", "d5:done", "d6:done", "stopped:stopped", "bad:stopped"]],
    ]);
    // Neither those folded away nor the shown ones are listed again.
    expect(s.recent).toEqual([]);
  });

  it("leaves out hidden and housekeeping jobs everywhere", () => {
    const jobs = [job("h", { hidden: true }), job("plan", { kind: "inert" }), job("x", { hidden: true, status: "failed", finishedSeq: 2 })];
    const s = sections({ jobs });
    expect([s.agents, s.commands, s.recent, s.needsYou]).toEqual([[], [], [], []]);
  });
});

describe("workSections: threads", () => {
  it("nests delegated threads with anything going on under what delegated them, in start order", () => {
    const tree = threadTree([
      t("p"),
      t("late", { parentId: "p", attention: "working", createdAt: 90 }),
      t("busy", { parentId: "p", attention: "working", createdAt: 50 }),
      t("shells", { parentId: "p", createdAt: 60, work: { s: 1 } }),
      t("mid", { parentId: "p", createdAt: 70 }),
      t("deep", { parentId: "mid", attention: "background", work: { a: 1 } }),
      t("idle", { parentId: "p", createdAt: 80 }),
    ]);
    const s = sections({ tree });
    expect(shape(s.threads)).toEqual(["busy:running", "shells:done", ["mid:done", ["deep:running"]], "late:running"]);
    expect(s.finishedThreads.rest.map((n) => n.id)).toEqual(["idle"]);
  });

  it("lists one that asks or failed under needsYou alone", () => {
    const tree = threadTree([
      t("p"),
      t("asks", { parentId: "p", attention: "needs_answer" }),
      t("broke", { parentId: "p", attention: "failed" }),
    ]);
    const s = sections({ tree });
    expect(s.needsYou.map((e) => e.kind === "thread" && e.thread.id)).toEqual(["asks", "broke"]);
    expect([s.threads, s.finishedThreads.news, s.finishedThreads.rest]).toEqual([[], [], []]);
  });

  it("splits finished ones by whether anyone read them, newest first, a closed one always read", () => {
    const tree = threadTree([
      t("p"),
      t("older", { parentId: "p", headSeq: 9, lastViewedSeq: 2, updatedAt: 10 }),
      t("newer", { parentId: "p", headSeq: 9, lastViewedSeq: 2, updatedAt: 20 }),
      t("read", { parentId: "p", headSeq: 9, lastViewedSeq: 9 }),
      t("closed", { parentId: "p", headSeq: 9, lastViewedSeq: 2, attention: "closed", updatedAt: 5 }),
      t("busy", { parentId: "p", headSeq: 9, lastViewedSeq: 2, attention: "working" }),
    ]);
    const s = sections({ tree });
    expect(shape(s.finishedThreads.news)).toEqual(["newer:done", "older:done"]);
    expect(shape(s.finishedThreads.rest)).toEqual(["closed:stopped", "read:done"]);
  });

  it("gives only the newest few unread ones a row, and still counts the rest as unread", () => {
    const tree = threadTree([
      t("p"),
      ...[1, 2, 3, 4, 5].map((n) => t(`u${n}`, { parentId: "p", headSeq: 9, lastViewedSeq: 2, updatedAt: n })),
      t("read", { parentId: "p", headSeq: 9, lastViewedSeq: 9, updatedAt: 9 }),
    ]);
    const { news, rest, unread } = sections({ tree }).finishedThreads;
    expect(news.map((n) => n.id)).toEqual(["u5", "u4", "u3"]);
    expect(rest.map((n) => n.id)).toEqual(["read", "u2", "u1"]);
    expect(unread).toBe(5);
  });

  it("shows one whose last turn broke off as stopped, not as done or failed", () => {
    const tree = threadTree([t("p"), t("broke", { parentId: "p", turnFailed: true })]);
    const s = sections({ tree });
    expect(s.needsYou).toEqual([]);
    expect(shape(s.finishedThreads.rest)).toEqual(["broke:stopped"]);
  });

  it("survives a parent chain that loops", () => {
    const tree = threadTree([t("p", { parentId: "c" }), t("c", { parentId: "p", attention: "working" })]);
    expect(shape(sections({ tree }).threads)).toEqual(["c:running"]);
  });
});

describe("workSections: recent", () => {
  it("lists what finished after the latched seq, newest first, however it ended, and no live work", () => {
    const jobs = [
      job("seen", { status: "completed", finishedSeq: 5, finishedAt: 5 }),
      job("a", { status: "completed", finishedSeq: 6, finishedAt: 6 }),
      job("b", { kind: "shell", status: "interrupted", finishedSeq: 8, finishedAt: 8 }),
      job("limit", { status: "failed", finishedSeq: 9, finishedAt: 9 }),
      job("stop", { status: "stopped", finishedSeq: 10, finishedAt: 10 }),
      job("live"),
    ];
    const s = sections({ jobs, lastViewedSeq: 5 });
    expect(s.recent.map((n) => `${n.id}:${n.state}`)).toEqual(["stop:stopped", "limit:stopped", "b:interrupted", "a:done"]);
    expect(s.needsYou).toEqual([]);
  });
});

describe("onlyLive", () => {
  it("finds the live one below finished parents, threads first, and nothing among finished work", () => {
    const jobs = [job("agent", { status: "completed", finishedSeq: 3 }), job("sh", { kind: "shell", parentJobId: "agent" })];
    expect(onlyLive(sections({ jobs }))?.id).toBe("sh");
    const tree = threadTree([t("p"), t("mid", { parentId: "p" }), t("deep", { parentId: "mid", attention: "working" })]);
    expect(onlyLive(sections({ jobs, tree }))?.id).toBe("deep");
    expect(onlyLive(sections({ jobs: [job("x", { status: "completed", finishedSeq: 1 })] }))).toBeUndefined();
  });
});

describe("foldDone", () => {
  it("shows five and counts the rest", () => {
    expect(foldDone([1, 2, 3, 4, 5, 6, 7])).toEqual({ shown: [1, 2, 3, 4, 5], more: 2 });
    expect(foldDone([1])).toEqual({ shown: [1], more: 0 });
  });
});

describe("tabBadge", () => {
  const none = { needsYou: 0, threads: 0, agents: 0, commands: 0 };

  it("counts what needs you, over anything that runs", () => {
    expect(tabBadge({ ...none, needsYou: 2, agents: 4 })).toEqual({ count: 2, tone: "amber" });
  });

  it("falls back to everything running, plain, and to nothing", () => {
    expect(tabBadge({ needsYou: 0, threads: 1, agents: 2, commands: 3 })).toEqual({ count: 6, tone: "plain" });
    expect(tabBadge(none)).toBeNull();
  });
});

describe("mergeHistory", () => {
  it("joins a turn a page boundary cut, and appends new turns in order", () => {
    const first = mergeHistory([], {
      turns: [
        { turnId: "t3", jobs: [job("a")] },
        { turnId: "t2", turnSeq: 20, jobs: [job("b")] },
      ],
    });
    const both = mergeHistory(first, {
      turns: [
        { turnId: "t2", turnSeq: 20, jobs: [job("b"), job("c")] },
        { turnId: "t1", jobs: [job("d")] },
      ],
    });
    expect(both.map((t) => [t.turnId, t.jobs.map((j) => j.id)])).toEqual([
      ["t3", ["a"]],
      ["t2", ["b", "c"]],
      ["t1", ["d"]],
    ]);
    // The earlier merge is not changed under its holder.
    expect(first[1].jobs.map((j) => j.id)).toEqual(["b"]);
  });
});

describe("kindCounts", () => {
  it("counts by kind, ignoring housekeeping", () => {
    const jobs = [job("a"), job("b"), job("s", { kind: "shell" }), job("i", { kind: "inert" })];
    expect(kindCounts(jobs)).toEqual({ agent: 2, shell: 1, monitor: 0 });
  });
});
