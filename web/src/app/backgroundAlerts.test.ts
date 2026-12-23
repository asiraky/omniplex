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

  it("says neither finished nor failed for a settled request whose failed turn is not the user's to fix", () => {
    // A delegated thread's, reported to its parent: the server raised no failSeq.
    expect(kind("working", "needs_prompt", { doneSeq: 9, turnFailed: true })).toBeNull();
  });

  it("lets a question or failure still unread stand rather than say done over it", () => {
    const prev = meta("needs_prompt", { askSeq: 8, doneSeq: 3, lastViewedSeq: 5 });
    // The request that ended on a question settles a scan later.
    expect(alertFor(prev, meta("needs_prompt", { askSeq: 8, doneSeq: 9, lastViewedSeq: 5 }))).toBeNull();
    // Once the question is read, a later done is news again.
    expect(alertFor(prev, meta("needs_prompt", { askSeq: 8, doneSeq: 9, lastViewedSeq: 8 }))?.kind).toBe(
      "finished",
    );
    const failed = { turnFailed: true, failSeq: 8, lastViewedSeq: 5 };
    expect(alertFor(meta("needs_prompt", { ...failed, doneSeq: 3 }), meta("needs_prompt", { ...failed, doneSeq: 9 }))).toBeNull();
    const read = { ...failed, lastViewedSeq: 8 };
    expect(alertFor(meta("needs_prompt", { ...read, doneSeq: 3 }), meta("needs_prompt", { ...read, doneSeq: 9 }))?.kind).toBe(
      "failed",
    );
  });

  it("says nothing when a turn ends with no signal raised", () => {
    // A loop's no-op tick, or a parent whose children are still out.
    const prev = meta("working", { doneSeq: 3 });
    expect(alertFor(prev, meta("needs_prompt", { doneSeq: 3 }))).toBeNull();
    expect(alertFor(meta("working"), meta("needs_prompt"))).toBeNull();
    expect(alertFor(prev, meta("needs_prompt", { doneSeq: 3, turnFailed: true }))).toBeNull();
  });

  it("asks once when a turn ends on a question, and not again for the same one", () => {
    const asked = meta("needs_prompt", { askSeq: 9, updateSeq: 9 });
    expect(alertFor(meta("working", { askSeq: 3 }), asked)?.kind).toBe("question");
    // The next tick ends on the same question: the server raises nothing new.
    expect(alertFor(asked, meta("needs_prompt", { askSeq: 9, updateSeq: 12 }))).toBeNull();
  });

  it("says failed once per episode, not on each failing turn", () => {
    const failing = meta("needs_prompt", { failSeq: 5, turnFailed: true });
    expect(alertFor(meta("working"), failing)?.kind).toBe("failed");
    // Still failing on the next tick: same episode, no new seq.
    expect(alertFor({ ...failing, attention: "working" }, failing)).toBeNull();
    // A turn succeeded, ending the episode; the next failure is news again.
    expect(alertFor(meta("working", { failSeq: 5 }), meta("needs_prompt", { failSeq: 20, turnFailed: true }))?.kind).toBe(
      "failed",
    );
  });

  it("says nothing for an update: news to read, not to interrupt for", () => {
    expect(alertFor(meta("working", { updateSeq: 3 }), meta("needs_prompt", { updateSeq: 9 }))).toBeNull();
  });

  it("puts needing you ahead of failing, and failing ahead of done", () => {
    const prev = meta("working", { doneSeq: 3 });
    expect(alertFor(prev, meta("needs_answer", { doneSeq: 9 }))?.kind).toBe("question");
    expect(alertFor(prev, meta("needs_permission", { failSeq: 9 }))?.kind).toBe("permission");
    expect(alertFor(prev, meta("needs_prompt", { askSeq: 9, failSeq: 9, doneSeq: 9 }))?.kind).toBe("question");
    expect(alertFor(prev, meta("needs_prompt", { failSeq: 9, doneSeq: 9 }))?.kind).toBe("failed");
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

  it("leads with what the thread said it needs, its name underneath", () => {
    const prev = meta("needs_prompt", { askSeq: 3, notifyText: "Old question?" });
    const next = meta("needs_prompt", { askSeq: 9, notifyText: "Approve the deploy plan?" });
    const t = alertToast(alertFor(prev, next)!, next);
    expect(t.title).toBe("Approve the deploy plan?");
    expect(t.description).toBe("Fix the build");
  });

  it("falls back to the kind of alert when no notify said anything", () => {
    const next = meta("needs_prompt", { askSeq: 9 });
    expect(alertToast(alertFor(meta("working"), next)!, next).title).toBe("Question waiting");
  });

  it("does not put an older ask's words on a question tool waiting", () => {
    // The row still carries the text of the notify at seq 3; this alert is the
    // pending question, which moved nothing.
    const extra = { askSeq: 3, notifyText: "Old question?" };
    const next = meta("needs_answer", extra);
    expect(alertToast(alertFor(meta("working", extra), next)!, next).title).toBe("Question waiting");
  });

  it("lets a question tool waiting win over an ask in the same sighting", () => {
    // A reconnect spans an ask a turn ago and the question tool pending now.
    const next = meta("needs_answer", { askSeq: 9, notifyText: "Which branch?" });
    expect(alertToast(alertFor(meta("working", { askSeq: 3 }), next)!, next).title).toBe("Question waiting");
  });
});
