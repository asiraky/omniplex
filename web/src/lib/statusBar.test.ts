import { describe, expect, it } from "vitest";

import type { ScheduledPrompt } from "~/protocol";

import { shortTime } from "./scheduleTime";

import {
  barSegments,
  fitSegments,
  hasNewProblem,
  scheduleProblemKeys,
  visibleSchedules,
  workProblemKeys,
  type MeasuredSegment,
} from "./statusBar";
import type { LiveRow, WorkRollup } from "./work";

const NONE: WorkRollup = { running: 0, watching: 0, needsYou: 0, failed: 0 };
const roll = (over: Partial<WorkRollup>): WorkRollup => ({ ...NONE, ...over });

const row = (id: string, over: Partial<LiveRow> & { kind?: LiveRow["node"]["kind"] } = {}): LiveRow => ({
  node: { kind: over.kind ?? "agent", id, state: over.state ?? "running", children: [], moreDone: 0 },
  state: over.state ?? "running",
  muted: over.muted ?? false,
});

const schedule = (over: Partial<ScheduledPrompt>): ScheduledPrompt => ({
  id: "s1",
  revision: 1,
  prompt: "",
  dueAt: Date.now() + 60_000,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  model: "",
  mode: "default",
  effort: "",
  serviceTier: "",
  status: "pending",
  ...over,
});

const keys = (...args: Parameters<typeof barSegments>) => barSegments(...args).map((s) => s.key);

describe("fitSegments", () => {
  const seg = (key: string, width: number, over: Partial<MeasuredSegment> = {}): MeasuredSegment => ({
    key,
    width,
    ...over,
  });
  const line = [
    seg("needsYou", 80, { urgent: true }),
    seg("named", 300, { minWidth: 120 }),
    seg("more", 20),
    seg("schedule", 70),
  ];

  it("keeps everything that fits, the name at full width", () => {
    expect(fitSegments(line, 80 + 300 + 20 + 70 + 3 * 10, 10)).toEqual(["needsYou", "named", "more", "schedule"]);
  });

  it("lets the name give way to its minimum before anything drops", () => {
    expect(fitSegments(line, 80 + 120 + 20 + 70 + 3 * 10, 10)).toEqual(["needsYou", "named", "more", "schedule"]);
  });

  it("drops from the end, counts before the name", () => {
    expect(fitSegments(line, 80 + 120 + 20 + 2 * 10, 10)).toEqual(["needsYou", "named", "more"]);
    expect(fitSegments(line, 80 + 120 + 10, 10)).toEqual(["needsYou", "named"]);
  });

  it("drops the name last, and never what is urgent", () => {
    expect(fitSegments(line, 150, 10)).toEqual(["needsYou"]);
    expect(fitSegments(line, 10, 10)).toEqual(["needsYou"]);
  });

  it("keeps every urgent segment whatever comes after it", () => {
    const loud = [seg("needsYou", 80, { urgent: true }), seg("failed", 60, { urgent: true }), seg("schedule", 70)];
    expect(fitSegments(loud, 160, 10)).toEqual(["needsYou", "failed"]);
  });

  it("keeps all of them before anything is laid out", () => {
    expect(fitSegments(line, 0, 10)).toEqual(["needsYou", "named", "more", "schedule"]);
  });
});

describe("barSegments", () => {
  const base = { rollup: NONE, rows: [] as LiveRow[], schedules: [] as ScheduledPrompt[], now: Date.now() };

  it("puts what needs the user, what failed and a broken schedule first, then the work, then the next schedule", () => {
    expect(
      keys({
        ...base,
        rollup: roll({ needsYou: 1, failed: 2, running: 3 }),
        rows: [row("live")],
        schedules: visibleSchedules([
          schedule({ id: "a", status: "missed", dueAt: 1 }),
          schedule({ id: "b", dueAt: Date.now() + 1000 }),
        ]),
      }),
    ).toEqual(["needsYou", "failed", "scheduleProblem", "named", "more", "schedule"]);
  });

  it("names the live work and counts the rest, as the Work badge does", () => {
    const segs = barSegments({ ...base, rollup: roll({ running: 2, watching: 1 }), rows: [row("a"), row("b")] });
    expect(segs.find((s) => s.kind === "named")).toMatchObject({ row: { node: { id: "a" } } });
    expect(segs.find((s) => s.kind === "more")).toMatchObject({ count: 2 });
  });

  it("names nothing that failed or waits: those are counted already", () => {
    const segs = barSegments({
      ...base,
      rollup: roll({ failed: 1, running: 1 }),
      rows: [row("broke", { state: "failed" }), row("live")],
    });
    expect(segs.find((s) => s.kind === "named")).toMatchObject({ row: { node: { id: "live" } } });
  });

  it("counts what runs when there is no row to name", () => {
    expect(keys({ ...base, rollup: roll({ running: 2, watching: 1 }) })).toEqual(["running", "watching"]);
  });

  it("counts a shell beside what it names, and names it when it is all there is", () => {
    const rollup = roll({ running: 1, watching: 1 });
    const rows = [row("deploy", { kind: "thread" }), row("sh", { kind: "shell", muted: true })];
    const segs = barSegments({ ...base, rollup, rows });
    expect(segs.map((s) => s.key)).toEqual(["named", "more"]);
    expect(segs[1]).toMatchObject({ count: 1 });
    expect(keys({ ...base, rollup: roll({ watching: 1 }), rows: [row("sh", { kind: "shell", muted: true })] })).toEqual([
      "named",
    ]);
  });

  it("shows the soonest schedule still to fire as its time alone", () => {
    const now = new Date(2026, 11, 4, 3, 0).getTime();
    const segs = barSegments({
      ...base,
      now,
      timeOf: shortTime,
      schedules: visibleSchedules([
        schedule({ id: "late", dueAt: new Date(2026, 11, 4, 9, 0).getTime() }),
        schedule({ id: "soon", dueAt: new Date(2026, 11, 4, 4, 15).getTime() }),
      ]),
    });
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ kind: "schedule" });
    expect((segs[0] as { time: string }).time).toMatch(/^(4:15am|04:15)$/);
  });

  it("says what went wrong with the schedules that need looking at", () => {
    const one = barSegments({ ...base, schedules: [schedule({ status: "failed" })] });
    expect(one[0]).toMatchObject({ kind: "scheduleProblem", count: 1, word: "failed" });
    const mixed = barSegments({
      ...base,
      schedules: [
        schedule({ id: "a", status: "failed" }),
        schedule({ id: "b", cron: "*/30 * * * *", lastOutcome: "missed", lastFiredAt: 1 }),
      ],
    });
    expect(mixed[0]).toMatchObject({ kind: "scheduleProblem", count: 2, word: "need attention" });
  });
});

describe("problems", () => {
  it("leaves out limit continuations and finished schedules", () => {
    expect(
      visibleSchedules([
        schedule({ id: "a" }),
        schedule({ id: "b", kind: "limit" }),
        schedule({ id: "c", status: "sent" }),
        schedule({ id: "d", status: "cancelled" }),
      ]).map((p) => p.id),
    ).toEqual(["a"]);
  });

  it("does not hold a rescheduled one-off's old miss against it", () => {
    expect(scheduleProblemKeys([schedule({ lastOutcome: "missed" })])).toEqual([]);
  });

  it("keys a repeating schedule's problem by its firing, not its status", () => {
    const watch = (status: ScheduledPrompt["status"], lastFiredAt: number) =>
      scheduleProblemKeys([schedule({ cron: "*/30 * * * *", status, lastFiredAt, lastOutcome: "failed" })]);
    expect(watch("ready", 1)).toEqual(watch("pending", 1));
    expect(watch("pending", 2)).not.toEqual(watch("pending", 1));
  });

  it("counts failed work and delegated threads that wait, not this thread's own requests", () => {
    expect(
      workProblemKeys(
        [
          row("job", { state: "failed" }),
          row("kid", { kind: "thread", state: "waiting" }),
          row("asking", { state: "waiting" }),
          row("live"),
        ],
        [{ id: "grandkid", attention: "needs_answer" }],
      ),
    ).toEqual(["work:job:failed", "work:kid:waiting", "thread:grandkid:needs_answer"]);
  });

  it("finds a problem new when it was not there before", () => {
    expect(hasNewProblem([], ["a"])).toBe(true);
    expect(hasNewProblem(["a", "b"], ["a"])).toBe(false);
    expect(hasNewProblem(["a"], ["a", "b"])).toBe(true);
  });
});
