import { describe, expect, it } from "vitest";

import type { ThreadMeta } from "~/protocol";

import { addAck, holdAcks, type WorkAcks } from "./workAcks";

const t = (id: string, over: Partial<ThreadMeta> = {}) => ({ id, title: id, headSeq: 1, ...over }) as ThreadMeta;

describe("holdAcks", () => {
  it("shows an unconfirmed dismissal on its row, keeping the failures it leaves", () => {
    const acks: WorkAcks = new Map([["a", { seq: 9, failedLeft: 1 }]]);
    const list = [t("a", { workAckSeq: 2, work: { a: 1, f: 3 } }), t("b")];
    const out = holdAcks(list, acks);
    expect(out[0]).toMatchObject({ workAckSeq: 9, work: { a: 1, f: 1 } });
    expect(out[1]).toBe(list[1]);
  });

  it("drops the rollup when the dismissal leaves nothing", () => {
    const acks: WorkAcks = new Map([["a", { seq: 9, failedLeft: 0 }]]);
    expect(holdAcks([t("a", { work: { f: 2 } })], acks)[0].work).toBeUndefined();
  });

  it("holds through a frame the server sent before it took the ack", () => {
    const acks: WorkAcks = new Map([["a", { seq: 9, failedLeft: 0 }]]);
    holdAcks([t("a", { work: { f: 2 } })], acks);
    const stale = holdAcks([t("a", { workAckSeq: 2, work: { f: 2 } })], acks);
    expect(stale[0]).toMatchObject({ workAckSeq: 9, work: undefined });
  });

  it("lets go once the row has caught up, or gone, and then leaves the server's row alone", () => {
    const acks: WorkAcks = new Map([
      ["a", { seq: 9, failedLeft: 0 }],
      ["gone", { seq: 3, failedLeft: 0 }],
    ]);
    const caught = [t("a", { workAckSeq: 9, work: { f: 1 } })];
    expect(holdAcks(caught, acks)).toBe(caught);
    expect(acks.size).toBe(0);
    const later = [t("a", { workAckSeq: 9, work: { f: 2 } })];
    expect(holdAcks(later, acks)).toBe(later);
  });

  it("never raises a failed count the server already lowered", () => {
    const acks: WorkAcks = new Map([["a", { seq: 9, failedLeft: 2 }]]);
    expect(holdAcks([t("a", { work: { f: 1 } })], acks)[0].work).toEqual({ f: 1 });
  });
});

describe("addAck", () => {
  it("keeps the furthest ack per thread", () => {
    const acks: WorkAcks = new Map();
    addAck(acks, "a", { seq: 5, failedLeft: 1 });
    addAck(acks, "a", { seq: 3, failedLeft: 2 });
    expect(acks.get("a")).toEqual({ seq: 5, failedLeft: 1 });
    addAck(acks, "a", { seq: 8, failedLeft: 0 });
    expect(acks.get("a")).toEqual({ seq: 8, failedLeft: 0 });
  });
});
