import { describe, expect, it } from "vitest";

import type { ScheduledPrompt } from "~/protocol";

import { shortTime } from "./scheduleTime";

import {
  barSegments,
  fitSegments,
  needsAttention,
  visibleSchedules,
  type MeasuredSegment,
} from "./statusBar";
import type { Beside, WorkNode } from "./work";

const NONE: Beside = { needsYou: 0, threads: 0, agents: 0, commands: 0 };
const work = (over: Partial<Beside>): Beside => ({ ...NONE, ...over });
const node = (id: string): WorkNode => ({ kind: "agent", id, state: "running", children: [], moreDone: 0 });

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
  const base = { work: NONE, schedules: [] as ScheduledPrompt[], now: Date.now() };

  it("puts what needs the user and a broken schedule first, then the work by kind, then the next schedule", () => {
    expect(
      keys({
        ...base,
        work: work({ needsYou: 1, commands: 2, agents: 3, threads: 1 }),
        schedules: visibleSchedules([
          schedule({ id: "a", status: "missed", dueAt: 1 }),
          schedule({ id: "b", dueAt: Date.now() + 1000 }),
        ]),
      }),
    ).toEqual(["needsYou", "scheduleProblem", "threads", "agents", "commands", "schedule"]);
  });

  it("names the only thing running, and counts by kind once there are two", () => {
    expect(barSegments({ ...base, work: work({ agents: 1 }), only: node("a") })).toEqual([
      { key: "named", node: node("a"), urgent: false },
    ]);
    expect(barSegments({ ...base, work: work({ agents: 1, commands: 1 }), only: node("a") })).toEqual([
      { key: "agents", count: 1, urgent: false },
      { key: "commands", count: 1, urgent: false },
    ]);
  });

  it("counts a lone thing it has no name for yet", () => {
    expect(barSegments({ ...base, work: work({ threads: 1 }) })).toEqual([{ key: "threads", count: 1, urgent: false }]);
  });

  it("is empty with nothing to say", () => {
    expect(barSegments(base)).toEqual([]);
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
    expect(segs[0]).toMatchObject({ key: "schedule" });
    expect((segs[0] as { time: string }).time).toMatch(/^(4:15am|04:15)$/);
  });

  it("says what went wrong with the schedules that need looking at", () => {
    const one = barSegments({ ...base, schedules: [schedule({ status: "failed" })] });
    expect(one[0]).toMatchObject({ key: "scheduleProblem", count: 1, word: "failed" });
    const mixed = barSegments({
      ...base,
      schedules: [
        schedule({ id: "a", status: "failed" }),
        schedule({ id: "b", status: "missed" }),
        schedule({ id: "c", cron: "*/30 * * * *", lastOutcome: "missed", lastFiredAt: 1 }),
      ],
    });
    expect(mixed[0]).toMatchObject({ key: "scheduleProblem", count: 2, word: "need attention" });
  });
});

describe("visibleSchedules", () => {
  it("leaves out limit continuations and finished schedules, soonest first", () => {
    expect(
      visibleSchedules([
        schedule({ id: "late", dueAt: 9 }),
        schedule({ id: "a", dueAt: 3 }),
        schedule({ id: "b", kind: "limit" }),
        schedule({ id: "c", status: "sent" }),
        schedule({ id: "d", status: "cancelled" }),
      ]).map((p) => p.id),
    ).toEqual(["a", "late"]);
  });
});

describe("needsAttention", () => {
  it("is a one-off that missed or failed, until it is rescheduled", () => {
    expect(needsAttention(schedule({ status: "missed" }))).toBe(true);
    expect(needsAttention(schedule({ status: "failed" }))).toBe(true);
    expect(needsAttention(schedule({ lastOutcome: "missed" }))).toBe(false);
  });

  it("is never a repeating one: it goes again at the next firing", () => {
    expect(needsAttention(schedule({ cron: "0 * * * *", status: "failed", lastOutcome: "failed" }))).toBe(false);
  });
});
