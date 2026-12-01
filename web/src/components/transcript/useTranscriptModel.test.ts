// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { Item, QueuedPrompt, Turn } from "~/protocol";
import { rowKey, type LocalSend } from "~/rows";

import { limitHold, placeSends, useTranscriptModel } from "./useTranscriptModel";

const limited: Turn = { id: "t1", done: true, failure: "limit", stopReason: "error", finishedAt: 100 } as Turn;
const account: Item = { id: "account:5", kind: "notice", noticeKind: "account", title: "Work", receivedAt: 200 };
const restarted: Item = { id: "restart:6", kind: "notice", noticeKind: "restart", text: "", receivedAt: 300 };

function model(items: Item[]) {
  const state = {
    phase: "idle" as const,
    closed: false,
    items,
    turns: [limited],
    pendingPermissions: [],
    pendingElicitations: [],
  };
  return renderHook(() => useTranscriptModel(state)).result.current;
}

describe("useTranscriptModel: restart notes", () => {
  it("keeps the account the thread switched to when it restarts after", () => {
    expect(model([account, restarted]).switchedTo).toBe("Work");
  });

  it("does not lift a usage limit's hold", () => {
    const { heldFor } = limitHold({ turns: [limited], items: [restarted] });
    expect(heldFor({ queueId: "q", prompt: "go", queuedAt: 50 })).toBe("send");
  });
});

describe("placeSends", () => {
  const send = (commandId: string, status: LocalSend["status"] = "pending"): LocalSend => ({ commandId, text: commandId, attachments: [], status });
  const userItem = (id: string, commandId?: string): Item => ({
    id,
    kind: "message",
    role: "user",
    contentKind: "text",
    text: id,
    ...(commandId ? { commandId } : {}),
  });
  const queued = (queueId: string, commandId?: string): QueuedPrompt => ({
    queueId,
    prompt: queueId,
    ...(commandId ? { commandId } : {}),
  });

  it("draws an unanswered send on an idle thread as a bubble", () => {
    const a = send("a");
    const placed = placeSends([a], { phase: "idle", items: [], turns: [], queuedPrompts: [] });
    expect(placed.bubbles).toEqual([a]);
    expect(placed.cards).toEqual([]);
    expect(placed.landed).toEqual([]);
  });

  it("draws it as a queued card while a turn runs or the thread is still being set up", () => {
    const a = send("a");
    for (const phase of ["turn", "provisioning", "creating"] as const) {
      const placed = placeSends([a], { phase, items: [], turns: [], queuedPrompts: [] });
      expect(placed.cards).toEqual([a]);
      expect(placed.bubbles).toEqual([]);
    }
  });

  it("stops drawing a send once the server's prompt or queued copy carries its command", () => {
    const a = send("a");
    const b = send("b");
    const c = send("c");
    const placed = placeSends([a, b, c], {
      phase: "idle",
      items: [userItem("prompt:t1", "a"), userItem("prompt:t2")],
      turns: [],
      queuedPrompts: [queued("q1", "b"), queued("q2")],
    });
    expect(placed.bubbles).toEqual([c]);
    expect(placed.landed).toEqual([a, b]);
  });

  it("holds a send still waiting on its answer whose copy ran into a failed turn, for the failure on its way", () => {
    const waiting = send("a");
    const acked = send("b", "acked");
    const failedTurn = { id: "t1", done: true, stopReason: "error" } as Turn;
    const placed = placeSends([waiting, acked], {
      phase: "idle",
      items: [{ ...userItem("prompt:t1", "a"), turnId: "t1" }, { ...userItem("prompt:t2", "b"), turnId: "t1" }],
      turns: [failedTurn],
      queuedPrompts: [],
    });
    expect(placed.bubbles).toEqual([]);
    expect(placed.cards).toEqual([]);
    expect(placed.landed).toEqual([acked]);
  });

  it("draws only the first unanswered send on an idle thread as a bubble, and queues the rest", () => {
    const a = send("a");
    const b = send("b");
    const c = send("c");
    const placed = placeSends([a, b, c], { phase: "idle", items: [], turns: [], queuedPrompts: [] });
    expect(placed.bubbles).toEqual([a]);
    expect(placed.cards).toEqual([b, c]);
  });
});

describe("useTranscriptModel: a send handed over to the server's copy", () => {
  const base = {
    phase: "idle" as const,
    closed: false,
    turns: [] as Turn[],
    pendingPermissions: [],
    pendingElicitations: [],
    queuedPrompts: [] as QueuedPrompt[],
  };
  const pending: LocalSend = { commandId: "c1", text: "hi", attachments: [], status: "pending" };
  const landed: Item = { id: "prompt:t1", kind: "message", role: "user", contentKind: "text", text: "hi", commandId: "c1" };

  it("draws the bubble once, under the same key and anchor, before and after the copy lands", () => {
    const { result, rerender } = renderHook(
      ({ items, sends }: { items: Item[]; sends: readonly LocalSend[] }) =>
        useTranscriptModel({ ...base, items }, sends),
      { initialProps: { items: [] as Item[], sends: [pending] as readonly LocalSend[] } },
    );
    const before = result.current;
    expect(before.empty).toBe(false);
    expect(before.rows.map(rowKey)).toEqual(["cmd:c1"]);

    // The copy lands while the outbox still holds the acked send.
    rerender({ items: [landed], sends: [{ ...pending, status: "acked" }] });
    const after = result.current;
    expect(after.rows.map(rowKey)).toEqual(["cmd:c1"]);
    expect(after.lastPromptID).toBe(before.lastPromptID);
    expect(after.landed.map((s) => s.commandId)).toEqual(["c1"]);
  });
});
