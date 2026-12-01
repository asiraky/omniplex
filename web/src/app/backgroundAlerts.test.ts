import { describe, expect, it } from "vitest";

import type { ThreadMeta } from "~/protocol";

import { alertFor, alertToast, type AlertKind } from "./backgroundAlerts";

type Attention = ThreadMeta["attention"];

const meta = (attention: Attention, extra: Partial<ThreadMeta> = {}) =>
  ({ id: "a", title: "Fix the build", attention, ...extra }) as ThreadMeta;

const kind = (prev: Attention | null, next: Attention, extra?: Partial<ThreadMeta>) =>
  alertFor(prev === null ? undefined : meta(prev), meta(next, extra))?.kind ?? null;

describe("alertFor", () => {
  it("never alerts on a first sighting", () => {
    expect(kind(null, "needs_permission")).toBeNull();
    expect(kind(null, "needs_prompt", { doneSeq: 5 })).toBeNull();
    expect(kind(null, "failed")).toBeNull();
  });

  it.each<[Attention, Attention, AlertKind]>([
    ["working", "needs_permission", "permission"],
    ["needs_prompt", "needs_permission", "permission"],
    ["background", "needs_permission", "permission"],
    ["working", "needs_answer", "question"],
    ["needs_permission", "needs_answer", "question"],
    ["working", "failed", "failed"],
    ["needs_prompt", "failed", "failed"],
  ])("%s -> %s is %s", (prev, next, want) => {
    expect(kind(prev, next)).toBe(want);
  });

  it("says finished when the thread settles a request, and only then", () => {
    const before = meta("working", { doneSeq: 3 });
    expect(alertFor(before, meta("needs_prompt", { doneSeq: 9 }))?.kind).toBe("finished");
    expect(alertFor(meta("working"), meta("needs_prompt", { doneSeq: 9 }))?.kind).toBe("finished");
    // A sighting that missed the turn ending still owes the person the notice.
    expect(alertFor(before, meta("working", { doneSeq: 9 }))?.kind).toBe("finished");
  });

  it("reports a settled request whose last turn errored as failed", () => {
    const next = meta("needs_prompt", { doneSeq: 9, turnFailed: true });
    expect(alertFor(meta("working", { doneSeq: 3 }), next)?.kind).toBe("failed");
  });

  it("says nothing when a turn ends without settling a request", () => {
    // A loop tick, or a parent whose children are still out.
    const prev = meta("working", { doneSeq: 3 });
    expect(alertFor(prev, meta("needs_prompt", { doneSeq: 3 }))).toBeNull();
    expect(alertFor(meta("working"), meta("needs_prompt"))).toBeNull();
    expect(alertFor(prev, meta("needs_prompt", { doneSeq: 3, turnFailed: true }))).toBeNull();
  });

  it("puts a thread needing you ahead of it being done", () => {
    const prev = meta("working", { doneSeq: 3 });
    expect(alertFor(prev, meta("needs_answer", { doneSeq: 9 }))?.kind).toBe("question");
  });

  it.each<[Attention, Attention]>([
    // Still waiting: it already said so.
    ["needs_permission", "needs_permission"],
    ["needs_answer", "needs_answer"],
    ["failed", "failed"],
    // Answered, here or on another device.
    ["needs_permission", "working"],
    ["needs_permission", "needs_prompt"],
    ["needs_answer", "needs_prompt"],
    // Nothing happened, or nothing worth saying.
    ["needs_prompt", "needs_prompt"],
    ["needs_prompt", "working"],
    ["working", "background"],
    ["working", "closed"],
    [undefined, "needs_prompt"],
  ])("%s -> %s says nothing", (prev, next) => {
    expect(kind(prev, next)).toBeNull();
  });

  it("does not repeat a finish or failure the thread already reported", () => {
    const idle = meta("needs_prompt", { turnFailed: true, doneSeq: 9 });
    expect(alertFor(idle, { ...idle })).toBeNull();
  });
});

describe("alertToast", () => {
  it("names the thread, or says it has no name", () => {
    const named = (title: string) =>
      alertToast({ kind: "finished" }, meta("needs_prompt", { title })).description;
    expect(named("  Fix it  ")).toBe("Fix it");
    expect(named("   ")).toBe("Untitled thread");
  });
});
