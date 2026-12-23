import { describe, expect, it } from "vitest";

import { attentionLabel, newCount, rowStatus, wantsYou } from "./threadStatus";
import type { ThreadMeta } from "~/protocol";

const thread = (over: Partial<ThreadMeta>): ThreadMeta =>
  ({ id: "a", phase: "idle", headSeq: 10, lastViewedSeq: 10, ...over }) as ThreadMeta;

describe("rowStatus", () => {
  it("is quiet when idle and read", () => {
    expect(rowStatus(thread({ attention: "needs_prompt", doneSeq: 9, updateSeq: 10 }))).toBe("quiet");
  });

  it("stays quiet when the log moved on but nothing was raised: a loop's no-op tick", () => {
    expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 7, doneSeq: 5 }))).toBe("quiet");
  });

  it("is new when a request settled, a question was asked or a failure began since the reader looked", () => {
    for (const k of ["doneSeq", "askSeq", "failSeq"] as const) {
      expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 7, [k]: 9 }))).toBe("new");
      expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 9, [k]: 9 }))).toBe("quiet");
    }
  });

  it("is only unread for an update: worth reading, not a badge", () => {
    expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 7, updateSeq: 9 }))).toBe("unread");
    expect(
      rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 7, updateSeq: 9, doneSeq: 8 })),
    ).toBe("new");
  });

  it("is new while an approval or question waits, read or not", () => {
    expect(rowStatus(thread({ attention: "needs_answer" }))).toBe("new");
    expect(rowStatus(thread({ attention: "needs_permission", lastViewedSeq: undefined }))).toBe("new");
  });

  it("reads a thread nobody has read at all as unread, and new if it raised something", () => {
    expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 0 }))).toBe("unread");
    expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 0, doneSeq: 3 }))).toBe("new");
    expect(rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: 0, headSeq: 0 }))).toBe("quiet");
  });

  it("keeps a running turn busy over a done or an update", () => {
    expect(rowStatus(thread({ attention: "working", lastViewedSeq: 1, doneSeq: 9 }))).toBe("busy");
    expect(rowStatus(thread({ attention: "background", lastViewedSeq: 1, updateSeq: 9 }))).toBe("busy");
  });

  it("says it needs you over any work still running", () => {
    for (const attention of ["working", "background"] as const) {
      expect(rowStatus(thread({ attention, lastViewedSeq: 1, askSeq: 9 }))).toBe("new");
    }
  });

  it("holds a failure against a thread only until it is working again, or closed", () => {
    const failing = { lastViewedSeq: 1, failSeq: 9 };
    expect(rowStatus(thread({ ...failing, attention: "needs_prompt" }))).toBe("new");
    expect(rowStatus(thread({ ...failing, attention: "working" }))).toBe("busy");
    expect(wantsYou(thread({ ...failing, attention: "closed" }))).toBe(false);
  });

  it("shows a done raised past background work from before the request", () => {
    expect(rowStatus(thread({ attention: "background", lastViewedSeq: 1, doneSeq: 9 }))).toBe("new");
    expect(rowStatus(thread({ attention: "background", lastViewedSeq: 9, doneSeq: 9 }))).toBe("busy");
  });

  it("reports a failed workspace over everything else", () => {
    expect(rowStatus(thread({ attention: "failed", lastViewedSeq: 1, doneSeq: 9 }))).toBe("failed");
  });

  it("reads all as read when the server sends no read cursor", () => {
    expect(
      rowStatus(thread({ attention: "needs_prompt", lastViewedSeq: undefined, doneSeq: 9, updateSeq: 9 })),
    ).toBe("quiet");
  });
});

describe("newCount", () => {
  it("counts new threads, leaving out the one on screen and the merely unread", () => {
    const threads = [
      thread({ id: "a", lastViewedSeq: 1, doneSeq: 5 }),
      thread({ id: "b", lastViewedSeq: 1, askSeq: 5 }),
      thread({ id: "c", lastViewedSeq: 1, doneSeq: 5, attention: "working" }),
      thread({ id: "d", lastViewedSeq: 1, updateSeq: 5 }),
      thread({ id: "e" }),
    ];
    expect(newCount(threads, "b")).toBe(1);
    expect(newCount(threads, null)).toBe(2);
  });
});

describe("attentionLabel", () => {
  it("tells a stopped thread whose last turn failed from one that finished", () => {
    expect(attentionLabel(thread({ attention: "needs_prompt", turnFailed: true, failSeq: 9 }))).toEqual({
      label: "Last turn failed",
      tone: "failed",
    });
    // A failure that is its parent's to deal with is a fact, not an alarm.
    expect(attentionLabel(thread({ attention: "needs_prompt", turnFailed: true }))).toEqual({
      label: "Last turn failed",
      tone: "quiet",
    });
    expect(attentionLabel(thread({ attention: "needs_prompt" }))?.tone).toBe("quiet");
  });

  it("says nothing rather than guess when the server sends no attention", () => {
    expect(attentionLabel(thread({ phase: "turn" }))).toBeNull();
  });
});
