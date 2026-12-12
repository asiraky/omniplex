import { describe, expect, it } from "vitest";

import type { Job, PendingElicitation, PendingPermission, ThreadMeta } from "~/protocol";
import { threadTree } from "~/threadTree";

import {
  dismissal,
  foldDone,
  jobPath,
  jobState,
  kindCounts,
  liveRows,
  nodeState,
  ringBusy,
  stripSegments,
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
      t("p", { work: { a: 1, s: 2, f: 1 } }),
      t("c", { parentId: "p", work: { a: 2, m: 1 } }),
      t("g", { parentId: "c", work: { s: 1, f: 2 } }),
      t("other", { work: { a: 9 } }),
    ]);
    expect(threadRollup(tree, "p")).toEqual({ running: 3, watching: 4, needsYou: 0, failed: 3 });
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
    expect(threadRollup(threadTree([]), "x")).toEqual({ running: 0, watching: 0, needsYou: 0, failed: 0 });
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

  it("reads a failed shell or monitor as stopped for the Work model, and only a subagent as failed", () => {
    const failed = (kind: Job["kind"]) => nodeState(job("j", { kind, status: "failed" }), now, NOTHING);
    expect([failed("agent"), failed("shell"), failed("monitor")]).toEqual(["failed", "stopped", "stopped"]);
    expect(nodeState(job("j", { kind: "shell", status: "completed" }), now, NOTHING)).toBe("done");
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
    workAckSeq: 0,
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

describe("workSections: failed", () => {
  it("keeps failures past the ack, and never a stop or an interruption", () => {
    const jobs = [
      job("old", { status: "failed", finishedSeq: 4 }),
      job("new", { status: "failed", finishedSeq: 9 }),
      job("stop", { status: "stopped", finishedSeq: 9 }),
      job("int", { status: "interrupted", finishedSeq: 9 }),
    ];
    expect(sections({ jobs, workAckSeq: 5 }).failed.map((j) => j.id)).toEqual(["new"]);
  });

  it("never holds a failed shell or monitor, at any depth, and files them as finished work", () => {
    const jobs = [
      job("sh", { kind: "shell", status: "failed", exitCode: 144, finishedSeq: 4, finishedAt: 4 }),
      job("mon", { kind: "monitor", status: "failed", finishedSeq: 5, finishedAt: 5 }),
      job("agent", { status: "completed", finishedSeq: 6, finishedAt: 6 }),
      job("deep", { kind: "shell", parentJobId: "agent", status: "failed", exitCode: 2, finishedSeq: 7, finishedAt: 7 }),
    ];
    const s = sections({ jobs });
    expect(s.failed).toEqual([]);
    expect(s.running).toEqual([]);
    expect(s.sinceLastLooked.map((n) => `${n.id}:${n.state}`)).toEqual(["deep:stopped", "agent:done", "mon:stopped", "sh:stopped"]);
  });
});

describe("workSections: running", () => {
  it("nests live jobs under their parents in start order, and marks a job a request names as waiting", () => {
    const jobs = [
      job("late", { startedAt: 30 }),
      job("agent", { startedAt: 10 }),
      job("sh", { kind: "shell", parentJobId: "agent", startedAt: 20 }),
      job("sub", { parentJobId: "agent", startedAt: 15 }),
      job("orphan", { kind: "monitor", parentJobId: "gone", startedAt: 5 }),
    ];
    const s = sections({ jobs, pending: [permission("r", "sub")] });
    expect(shape(s.running)).toEqual(["orphan:running", ["agent:running", ["sub:waiting", "sh:running"]], "late:running"]);
    expect(s.runningCount).toBe(5);
  });

  it("keeps a finished job that holds a live one, as context", () => {
    const jobs = [job("agent", { status: "completed", finishedSeq: 3 }), job("sh", { kind: "shell", parentJobId: "agent" })];
    const s = sections({ jobs });
    expect(shape(s.running)).toEqual([["agent:done", ["sh:running"]]]);
    expect(s.runningCount).toBe(1);
    expect(s.sinceLastLooked).toEqual([]);
  });

  it("shows a live parent's finished children, the newest five, folding the rest", () => {
    const done = Array.from({ length: 7 }, (_, i) =>
      job(`d${i}`, { kind: "shell", parentJobId: "agent", status: "completed", startedAt: i, finishedAt: 100 + i, finishedSeq: 10 + i }),
    );
    const jobs = [
      job("agent"),
      ...done,
      job("stopped", { kind: "shell", parentJobId: "agent", status: "stopped", startedAt: 8, finishedAt: 200, finishedSeq: 51 }),
      // A failed shell is finished work like the rest, not pulled out.
      job("bad", { kind: "shell", parentJobId: "agent", status: "failed", startedAt: 9, finishedAt: 300, finishedSeq: 52 }),
    ];
    const s = sections({ jobs });
    expect(shape(s.running)).toEqual([
      ["agent:running +4", ["d4:done", "d5:done", "d6:done", "stopped:stopped", "bad:stopped"]],
    ]);
    // Neither those folded away nor the shown ones are listed again.
    expect(s.sinceLastLooked).toEqual([]);
    expect(s.failed).toEqual([]);
  });

  it("still pulls a failed subagent out of a live parent, to the failed section", () => {
    const jobs = [job("agent"), job("sub", { parentJobId: "agent", status: "failed", finishedSeq: 5 })];
    const s = sections({ jobs });
    expect(shape(s.running)).toEqual(["agent:running"]);
    expect(s.failed.map((j) => j.id)).toEqual(["sub"]);
  });

  it("leaves out hidden and housekeeping jobs everywhere", () => {
    const jobs = [job("h", { hidden: true }), job("plan", { kind: "inert" }), job("x", { hidden: true, status: "failed", finishedSeq: 2 })];
    const s = sections({ jobs });
    expect([s.running, s.failed, s.sinceLastLooked]).toEqual([[], [], []]);
  });

  it("adds delegated threads with anything going on, nested, with their rollup", () => {
    const tree = threadTree([
      t("p"),
      t("busy", { parentId: "p", attention: "working", createdAt: 50 }),
      t("asks", { parentId: "p", attention: "needs_answer", createdAt: 60 }),
      t("idle", { parentId: "p", createdAt: 70 }),
      t("shells", { parentId: "p", createdAt: 80, work: { s: 1 } }),
      t("mid", { parentId: "p", createdAt: 90 }),
      t("deep", { parentId: "mid", attention: "failed" }),
    ]);
    const s = sections({ tree, jobs: [job("j", { startedAt: 55 })] });
    expect(shape(s.running)).toEqual([
      "busy:running",
      "j:running",
      "asks:waiting",
      "shells:done",
      ["mid:done", ["deep:failed"]],
    ]);
    expect(s.running.find((n) => n.id === "mid")?.rollup).toEqual({ running: 0, watching: 0, needsYou: 1, failed: 0 });
    expect(s.runningCount).toBe(3);
  });
});

describe("workSections: since you last looked", () => {
  it("lists what finished or stopped after the latched seq, newest first, but not open failures or live work", () => {
    const jobs = [
      job("seen", { status: "completed", finishedSeq: 5, finishedAt: 5 }),
      job("a", { status: "completed", finishedSeq: 6, finishedAt: 6 }),
      job("b", { kind: "shell", status: "interrupted", finishedSeq: 8, finishedAt: 8 }),
      job("acked", { status: "failed", finishedSeq: 7, finishedAt: 7 }),
      job("open", { status: "failed", finishedSeq: 9, finishedAt: 9 }),
      job("sh", { kind: "shell", status: "failed", finishedSeq: 9, finishedAt: 9.5 }),
      job("stop", { status: "stopped", finishedSeq: 10, finishedAt: 10 }),
      job("seenStop", { status: "stopped", finishedSeq: 4, finishedAt: 4 }),
      job("live"),
    ];
    const s = sections({ jobs, lastViewedSeq: 5, workAckSeq: 7 });
    expect(s.sinceLastLooked.map((n) => `${n.id}:${n.state}`)).toEqual(["stop:stopped", "sh:stopped", "b:interrupted", "acked:failed", "a:done"]);
  });

  it("lists direct children whose turn ended unread, but not closed or busy ones", () => {
    const tree = threadTree([
      t("p"),
      t("done", { parentId: "p", headSeq: 9, lastViewedSeq: 2, updatedAt: 20 }),
      t("read", { parentId: "p", headSeq: 9, lastViewedSeq: 9 }),
      t("closed", { parentId: "p", headSeq: 9, lastViewedSeq: 2, attention: "closed" }),
      t("busy", { parentId: "p", headSeq: 9, lastViewedSeq: 2, attention: "working" }),
      t("grand", { parentId: "done", headSeq: 9, lastViewedSeq: 2 }),
    ]);
    const s = sections({ tree, jobs: [job("j", { status: "completed", finishedSeq: 3, finishedAt: 10 })] });
    expect(s.sinceLastLooked.map((n) => `${n.kind}:${n.id}`)).toEqual(["thread:done", "agent:j"]);
  });
});

describe("liveRows", () => {
  const NOW = 100 * MIN;
  const rowsOf = (over: Partial<WorkInput>) =>
    liveRows(
      workSections({
        threadId: "p",
        tree: threadTree([t("p")]),
        jobs: [],
        pending: [],
        workAckSeq: 0,
        lastViewedSeq: 0,
        historyCount: 0,
        now: NOW,
        ...over,
      }),
      NOW,
    );
  const ids = (rows: { node: WorkNode }[]) => rows.map((r) => r.node.id);
  const fresh = { startedAt: NOW - MIN, lastActivityAt: NOW };

  it("puts what waits first, then failures, the quiet, the running, and shells and monitors last", () => {
    const rows = rowsOf({
      jobs: [
        job("sh", { kind: "shell", ...fresh }),
        job("mon", { kind: "monitor", ...fresh }),
        job("run", fresh),
        job("quiet", { startedAt: 0, lastActivityAt: NOW - 6 * MIN }),
        job("bad", { status: "failed", finishedSeq: 5 }),
        job("asks", fresh),
      ],
      pending: [permission("r", "asks")],
    });
    expect(ids(rows)).toEqual(["asks", "bad", "quiet", "run", "sh", "mon"]);
    expect(rows.filter((r) => r.muted).map((r) => r.node.id)).toEqual(["sh", "mon"]);
  });

  it("keeps a quiet shell among the muted, lifts a waiting one out, and has no row for a failed one", () => {
    const rows = rowsOf({
      jobs: [
        job("silent", { kind: "shell", startedAt: 0, lastActivityAt: 0 }),
        job("run", fresh),
        job("asks", { kind: "shell", status: "paused", ...fresh }),
        job("bad", { kind: "shell", status: "failed", finishedSeq: 5 }),
        job("badMon", { kind: "monitor", status: "failed", finishedSeq: 6 }),
      ],
    });
    expect(ids(rows)).toEqual(["asks", "run", "silent"]);
  });

  it("is every depth of job once, and no finished one", () => {
    const rows = rowsOf({
      jobs: [
        job("a", { status: "completed", startedAt: 1 }),
        job("b", { parentJobId: "a", ...fresh }),
        job("c", { parentJobId: "b", ...fresh }),
        job("bad", { parentJobId: "b", status: "failed", finishedSeq: 5 }),
        job("badShell", { kind: "shell", parentJobId: "b", status: "failed", finishedSeq: 6 }),
        job("seen", { status: "failed", finishedSeq: 1 }),
      ],
      workAckSeq: 2,
    });
    expect(ids(rows)).toEqual(["bad", "b", "c"]);
  });

  it("orders by last activity, but holds rows that both spoke lately in start order", () => {
    const at = (id: string, startedAt: number, last: number) => job(id, { startedAt, lastActivityAt: last });
    expect(
      ids(rowsOf({ jobs: [at("old", 1, NOW - 3 * MIN), at("first", 2, NOW - 20_000), at("second", 3, NOW - 1_000)] })),
    ).toEqual(["first", "second", "old"]);
  });

  it("gives a delegated thread one row, in the worst state under it", () => {
    const tree = threadTree([
      t("p"),
      t("idle", { parentId: "p", attention: "needs_prompt" }),
      t("asksUnder", { parentId: "p", attention: "working", createdAt: 2 }),
      t("g", { parentId: "asksUnder", attention: "needs_permission" }),
      t("runsUnder", { parentId: "p", attention: "needs_prompt", createdAt: 3 }),
      t("g2", { parentId: "runsUnder", attention: "working" }),
      t("shellUnder", { parentId: "p", attention: "needs_prompt", createdAt: 4, work: { s: 1 } }),
      t("failedUnder", { parentId: "p", attention: "working", createdAt: 5, work: { f: 1 } }),
    ]);
    expect(rowsOf({ tree }).map((r) => [r.node.id, r.state, r.muted])).toEqual([
      ["asksUnder", "waiting", false],
      ["failedUnder", "failed", false],
      ["runsUnder", "running", false],
      ["shellUnder", "running", true],
    ]);
  });
});

describe("foldDone", () => {
  it("shows five and counts the rest", () => {
    expect(foldDone([1, 2, 3, 4, 5, 6, 7])).toEqual({ shown: [1, 2, 3, 4, 5], more: 2 });
    expect(foldDone([1])).toEqual({ shown: [1], more: 0 });
  });
});

describe("stripSegments", () => {
  it("goes worst first and leaves out what is not there", () => {
    expect(stripSegments({ running: 4, watching: 2, needsYou: 1, failed: 0 })).toEqual([
      { state: "needsYou", count: 1 },
      { state: "running", count: 4 },
      { state: "watching", count: 2 },
    ]);
    expect(stripSegments({ running: 0, watching: 0, needsYou: 0, failed: 0 })).toEqual([]);
  });
});

describe("tabBadge", () => {
  it("counts what needs you and what failed, amber over red", () => {
    expect(tabBadge({ running: 4, watching: 1, needsYou: 1, failed: 1 })).toEqual({ count: 2, tone: "amber" });
    expect(tabBadge({ running: 4, watching: 1, needsYou: 0, failed: 2 })).toEqual({ count: 2, tone: "red" });
  });

  it("falls back to everything live, plain, and to nothing", () => {
    expect(tabBadge({ running: 2, watching: 3, needsYou: 0, failed: 0 })).toEqual({ count: 5, tone: "plain" });
    expect(tabBadge({ running: 0, watching: 0, needsYou: 0, failed: 0 })).toBeNull();
  });
});

describe("dismissal", () => {
  const jobs = [
    job("old", { status: "failed", finishedSeq: 4 }),
    job("mid", { status: "failed", finishedSeq: 6 }),
    job("new", { status: "failed", finishedSeq: 9 }),
    job("ok", { status: "completed", finishedSeq: 12 }),
  ];

  it("acks up to one row's finish, taking older failures with it", () => {
    expect(dismissal(jobs, 0, "mid")).toEqual({ seq: 6, failedLeft: 1 });
  });

  it("acks up to the newest failure for all", () => {
    expect(dismissal(jobs, 0)).toEqual({ seq: 9, failedLeft: 0 });
  });

  it("never dismisses a failed shell or monitor, nor counts one as left", () => {
    const shells = [
      job("sh", { kind: "shell", status: "failed", finishedSeq: 10 }),
      job("mon", { kind: "monitor", status: "failed", finishedSeq: 11 }),
    ];
    expect(dismissal(shells, 0)).toBeNull();
    expect(dismissal(shells, 0, "sh")).toBeNull();
    expect(dismissal([...jobs, ...shells], 0, "old")).toEqual({ seq: 4, failedLeft: 2 });
  });

  it("has nothing to do for an acked, unknown or unfailed job, or with no failures", () => {
    expect(dismissal(jobs, 4, "old")).toBeNull();
    expect(dismissal(jobs, 0, "ok")).toBeNull();
    expect(dismissal(jobs, 0, "zz")).toBeNull();
    expect(dismissal(jobs, 9)).toBeNull();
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
