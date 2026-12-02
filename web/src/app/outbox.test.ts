// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Attachment } from "~/lib/attachments";

import { ACKED_EXPIRY_MS, createOutbox, useFailedSend, useSends, useWaitingSend } from "./outbox";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const send = (commandId: string, threadId = "t1", text = `text of ${commandId}`) => ({
  commandId,
  threadId,
  text,
  attachments: [],
});

describe("outbox", () => {
  it("holds a send as pending, then as acked until it is dropped", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    expect(outbox.get()).toEqual([{ ...send("c1"), status: "pending", sentAt: expect.any(Number) }]);

    expect(outbox.ack("c1")).toMatchObject({ text: "text of c1", status: "acked", ackedAt: expect.any(Number) });
    expect(outbox.get()).toMatchObject([{ commandId: "c1", status: "acked" }]);
    // A second ack, or a late failure, changes nothing: the server has it.
    const acked = outbox.get();
    expect(outbox.ack("c1")).toBeUndefined();
    expect(outbox.fail("c1", "socket closed")).toBeUndefined();
    expect(outbox.get()).toBe(acked);

    expect(outbox.drop("c1")?.status).toBe("acked");
    expect(outbox.get()).toEqual([]);
    expect(outbox.drop("c1")).toBeUndefined();
  });

  it("drops an acked send on its own once the server's copy is overdue", () => {
    vi.useFakeTimers();
    const outbox = createOutbox();
    outbox.add(send("c1"));
    outbox.ack("c1");
    outbox.handover(send("c2"));

    vi.advanceTimersByTime(ACKED_EXPIRY_MS - 1);
    expect(outbox.get().map((e) => e.commandId)).toEqual(["c1", "c2"]);
    vi.advanceTimersByTime(1);
    expect(outbox.get()).toEqual([]);
  });

  it("does not expire a later send under the same id on an earlier ack's clock", () => {
    vi.useFakeTimers();
    const outbox = createOutbox();
    outbox.handover(send("c1"));
    vi.advanceTimersByTime(ACKED_EXPIRY_MS / 2);
    outbox.add(send("c1"));

    vi.advanceTimersByTime(ACKED_EXPIRY_MS);
    expect(outbox.get()).toMatchObject([{ commandId: "c1", status: "pending" }]);
  });

  it("lets an acked or pending send's previews go when dropped, not a failed one's", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const pic = (key: string): Attachment => ({ key, name: `${key}.png`, previewUrl: `blob:${key}`, status: "ready" });
    const outbox = createOutbox();
    for (const id of ["a", "p", "f", "w"]) outbox.add({ ...send(id), attachments: [pic(id)] });
    outbox.ack("a");
    outbox.fail("f", "x");
    outbox.wait({ ...send("w"), attachments: [pic("w")] });

    // Acking keeps them: the bubble still shows the pictures.
    expect(revoke).not.toHaveBeenCalled();
    for (const id of ["a", "p", "f", "w"]) outbox.drop(id);
    expect(revoke.mock.calls).toEqual([["blob:a"], ["blob:p"]]);
    expect(outbox.get()).toEqual([]);
  });

  it("hands a new thread's first message over as acked, the latest send", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    outbox.add(send("c2"));
    outbox.fail("c2", "x");
    outbox.handover(send("c2", "t1", "again"));

    expect(outbox.get()).toMatchObject([
      { commandId: "c1", status: "pending" },
      { commandId: "c2", status: "acked", text: "again" },
    ]);
    expect(outbox.get()[1]).not.toHaveProperty("reason");
    expect(outbox.fail("c2", "x")).toBeUndefined();
    expect(outbox.isWaiting("t1")).toBe(false);
  });

  it("removes a failed send on its ack, since its text is already back in the composer", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    outbox.fail("c1", "x");
    expect(outbox.ack("c1")?.status).toBe("failed");
    expect(outbox.get()).toEqual([]);
  });

  it("leaves acked sends out of what a new send takes as failed", () => {
    const outbox = createOutbox();
    outbox.handover(send("c1"));
    expect(outbox.takeFailed("t1")).toEqual([]);
    outbox.prune(() => false);
    expect(outbox.get()).toEqual([]);
  });

  it("hands back a failed send once, however many times it is reported", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));

    const failed = outbox.fail("c1", "timed out");
    expect(failed).toMatchObject({ commandId: "c1", status: "failed", reason: "timed out" });
    expect(outbox.fail("c1", "socket closed")).toBeUndefined();
    expect(outbox.get()[0]).toMatchObject({ reason: "timed out" });
    expect(outbox.fail("unknown", "x")).toBeUndefined();
  });

  it("puts a retried send back to pending, as the latest", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    outbox.add(send("c2"));
    outbox.fail("c1", "timed out");

    outbox.add(send("c1", "t1", "edited"));

    expect(outbox.get().map((e) => [e.commandId, e.status, e.text])).toEqual([
      ["c2", "pending", "text of c2"],
      ["c1", "pending", "edited"],
    ]);
    expect(outbox.get()[1]).not.toHaveProperty("reason");
    // Pending again, so it can fail again.
    expect(outbox.fail("c1", "again")).toBeDefined();
  });

  it("resends a failed entry as it went, steer or queue choice included, note dropped", () => {
    const outbox = createOutbox();
    outbox.add({ ...send("c1"), delivery: "queue" });
    outbox.fail("c1", "timed out");
    outbox.dismiss("c1");

    // As Retry hands it over: the failed entry itself.
    outbox.add(outbox.get()[0]);

    const [again] = outbox.get();
    expect(again).toMatchObject({ commandId: "c1", status: "pending", delivery: "queue" });
    expect(again).not.toHaveProperty("reason");
    expect(again).not.toHaveProperty("dismissed");
  });

  it("takes only the thread's failed sends", () => {
    const outbox = createOutbox();
    outbox.add(send("a1", "a"));
    outbox.add(send("a2", "a"));
    outbox.add(send("b1", "b"));
    outbox.fail("a1", "x");
    outbox.fail("b1", "x");

    expect(outbox.takeFailed("a").map((e) => e.commandId)).toEqual(["a1"]);
    expect(outbox.get().map((e) => e.commandId)).toEqual(["a2", "b1"]);
  });

  it("keeps a dismissed send, note put away, for a retry to find", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    outbox.dismiss("c1");
    expect(outbox.get()[0]).not.toHaveProperty("dismissed");

    outbox.fail("c1", "x");
    outbox.dismiss("c1");
    const dismissed = outbox.get();
    outbox.dismiss("c1");
    expect(outbox.get()).toBe(dismissed);
    expect(outbox.takeFailed("t1")).toMatchObject([{ commandId: "c1", dismissed: true }]);
  });

  it("drops the entries of threads that are gone", () => {
    const outbox = createOutbox([
      { ...send("a1", "a"), status: "pending", sentAt: 1 },
      { ...send("b1", "b"), status: "failed", reason: "x", sentAt: 2 },
    ]);
    const listener = vi.fn();
    outbox.subscribe(listener);

    outbox.prune(() => true);
    expect(listener).not.toHaveBeenCalled();

    outbox.prune((id) => id === "b");
    expect(outbox.get().map((e) => e.commandId)).toEqual(["b1"]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("holds a send waiting on its uploads, then sends it under the same id", () => {
    const outbox = createOutbox();
    outbox.wait(send("c1"));
    expect(outbox.get()).toMatchObject([{ commandId: "c1", status: "waiting" }]);
    // Nothing to resend or take: it has not gone yet, and has not failed.
    expect(outbox.takeFailed("t1")).toEqual([]);

    outbox.add(send("c1"));
    expect(outbox.get()).toMatchObject([{ commandId: "c1", status: "pending" }]);
    expect(outbox.ack("c1")?.commandId).toBe("c1");
    expect(outbox.get()).toMatchObject([{ commandId: "c1", status: "acked" }]);
  });

  it("fails a waiting send as an upload failure, with its files as they came out", () => {
    const outbox = createOutbox();
    outbox.wait(send("c1"));
    const chip = { key: "k1", name: "shot.png", previewUrl: "", status: "error" as const, error: "disk full" };

    const failed = outbox.fail("c1", "shot.png did not upload", {
      cannotRetry: true,
      attachments: [chip],
    });

    expect(failed).toMatchObject({ status: "failed", cannotRetry: true, attachments: [chip] });
    expect(outbox.get()).toEqual([failed]);
    expect(outbox.fail("c1", "again")).toBeUndefined();
    expect(outbox.fail("missing", "x", { cannotRetry: true })).toBeUndefined();
    // Sent again, it is an ordinary send: the upload failure was the old one's.
    outbox.add(send("c1"));
    expect(outbox.get()[0]).not.toHaveProperty("cannotRetry");
  });

  it("keeps the same snapshot while nothing changes", () => {
    const outbox = createOutbox();
    outbox.add(send("c1"));
    const before = outbox.get();
    const listener = vi.fn();
    outbox.subscribe(listener);

    outbox.ack("nope");
    outbox.dismiss("nope");
    outbox.takeFailed("t1");

    expect(outbox.get()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("useFailedSend", () => {
  it("returns the thread's latest failure and keeps it through unrelated changes", () => {
    const outbox = createOutbox();
    let renders = 0;
    const hook = renderHook(() => {
      renders++;
      return useFailedSend(outbox, "a");
    });
    expect(hook.result.current).toBeUndefined();

    act(() => {
      outbox.add(send("a1", "a"));
      outbox.add(send("a2", "a"));
      outbox.fail("a1", "x");
      outbox.fail("a2", "y");
    });
    const latest = hook.result.current;
    expect(latest?.commandId).toBe("a2");
    const rendersAfterFail = renders;

    act(() => {
      outbox.add(send("b1", "b"));
      outbox.fail("b1", "z");
      outbox.add(send("a3", "a"));
    });
    expect(hook.result.current).toBe(latest);
    expect(renders).toBe(rendersAfterFail);

    act(() => outbox.dismiss("a2"));
    expect(hook.result.current?.commandId).toBe("a1");
    act(() => outbox.dismiss("a1"));
    expect(hook.result.current).toBeUndefined();
  });

  it("reads nothing for no thread", () => {
    const outbox = createOutbox([{ ...send("a1", "a"), status: "failed", reason: "x", sentAt: 1 }]);
    const hook = renderHook(() => useFailedSend(outbox, null));
    expect(hook.result.current).toBeUndefined();
  });
});

describe("useWaitingSend", () => {
  it("flips with the thread's waiting send, and not for another thread's", () => {
    const outbox = createOutbox();
    let renders = 0;
    const hook = renderHook(() => {
      renders++;
      return useWaitingSend(outbox, "a");
    });
    expect(hook.result.current).toBe(false);

    act(() => outbox.wait(send("a1", "a")));
    expect(hook.result.current).toBe(true);
    const rendersWaiting = renders;

    act(() => {
      outbox.wait(send("b1", "b"));
      outbox.add(send("a2", "a"));
    });
    expect(renders).toBe(rendersWaiting);

    act(() => outbox.add(send("a1", "a")));
    expect(hook.result.current).toBe(false);

    act(() => outbox.wait(send("a3", "a")));
    act(() => outbox.fail("a3", "x", { cannotRetry: true }));
    expect(hook.result.current).toBe(false);
  });

  it("reads false for no thread", () => {
    const outbox = createOutbox();
    outbox.wait(send("a1", "a"));
    expect(renderHook(() => useWaitingSend(outbox, null)).result.current).toBe(false);
  });
});

describe("useSends", () => {
  it("lists the thread's sends not failed, in send order, the same array until that changes", () => {
    const outbox = createOutbox();
    let renders = 0;
    const hook = renderHook(() => {
      renders++;
      return useSends(outbox, "a");
    });
    const empty = hook.result.current;
    expect(empty).toEqual([]);

    act(() => {
      outbox.add(send("a1", "a"));
      outbox.wait(send("a2", "a"));
      outbox.add(send("a3", "a"));
    });
    expect(hook.result.current.map((e) => [e.commandId, e.status])).toEqual([
      ["a1", "pending"],
      ["a2", "waiting"],
      ["a3", "pending"],
    ]);
    const listed = hook.result.current;
    const rendersListed = renders;

    // Another thread's sends, and a no-op, leave it alone.
    act(() => {
      outbox.add(send("b1", "b"));
      outbox.ack("b1");
      outbox.ack("nope");
    });
    expect(hook.result.current).toBe(listed);
    expect(renders).toBe(rendersListed);

    act(() => {
      outbox.ack("a1");
      outbox.fail("a3", "x");
    });
    expect(hook.result.current.map((e) => [e.commandId, e.status])).toEqual([
      ["a1", "acked"],
      ["a2", "waiting"],
    ]);

    act(() => {
      outbox.drop("a1");
      outbox.fail("a2", "x", { cannotRetry: true });
    });
    expect(hook.result.current).toBe(empty);
  });

  it("reads nothing for no thread", () => {
    const outbox = createOutbox();
    outbox.add(send("a1", "a"));
    expect(renderHook(() => useSends(outbox, null)).result.current).toEqual([]);
  });
});
