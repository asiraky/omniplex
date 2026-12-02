import { afterEach, describe, expect, it, vi } from "vitest";

import { emptyState } from "~/apply";
import { offerChatJump } from "~/components/transcript/chatJump";
import { toast } from "~/lib/toast";
import type { Item, Job, ThreadState } from "~/protocol";

import { originIn, showInChat } from "./showInChat";

vi.mock("~/lib/toast", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

const call = (id: string, over: Partial<Item> = {}) => ({ id, kind: "tool", status: "completed", ...over }) as Item;
const job = (id: string, over: Partial<Job> = {}) => ({ id, kind: "agent", status: "running", ...over }) as Job;
const started = (threadId: string) =>
  [{ type: "text", text: `Started delegated thread ${threadId} in the background.` }] as Item["content"];

const state = (over: Partial<ThreadState>): ThreadState => ({ ...emptyState("s1"), ...over });

const stops: (() => void)[] = [];
function offer(threadId = "s1", landed = true) {
  const jump = vi.fn(async () => landed);
  stops.push(offerChatJump(threadId, jump));
  return jump;
}

afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function serve(status: number, body: unknown = {}) {
  const fetch = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("originIn", () => {
  it("is the call a job was started by", () => {
    expect(originIn(state({ items: [call("t1")], jobs: [job("a", { toolCallId: "t1" })] }), { kind: "agent", id: "a" })?.id).toBe("t1");
  });

  it("is the outermost agent's call for a job inside it", () => {
    const s = state({
      items: [call("t1"), call("t2", { parentId: "t1" })],
      jobs: [job("a", { toolCallId: "t1" }), job("b", { parentJobId: "a", toolCallId: "t2" })],
    });
    expect(originIn(s, { kind: "shell", id: "b" })?.id).toBe("t1");
  });

  it("is the call that delegated a thread", () => {
    const s = state({ items: [call("t0", { content: started("other") }), call("t1", { content: started("kid") })] });
    expect(originIn(s, { kind: "thread", id: "kid" })?.id).toBe("t1");
  });

  it("is nothing when the call is above the loaded window", () => {
    expect(originIn(state({ items: [call("t9")], jobs: [job("a", { toolCallId: "t1" })] }), { kind: "agent", id: "a" })).toBeUndefined();
  });
});

describe("showInChat", () => {
  const far = state({ items: [call("t9")], jobs: [job("a", { toolCallId: "t1" })] });

  it("jumps without asking the server when the call is loaded", async () => {
    const fetch = serve(500);
    const jump = offer();
    await showInChat("s1", state({ items: [call("t1")], jobs: [job("a", { toolCallId: "t1" })] }), { kind: "agent", id: "a" });
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ id: "t1" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks the server where an unloaded call is, and jumps there", async () => {
    const fetch = serve(200, { id: "t1", index: 4 });
    const jump = offer();
    await showInChat("s1", far, { kind: "agent", id: "a" });
    expect(fetch.mock.calls[0][0]).toContain("job=a");
    expect(jump).toHaveBeenCalledWith({ id: "t1", index: 4 });
  });

  it("says so when nothing in the chat started it", async () => {
    serve(404);
    const jump = offer();
    await showInChat("s1", far, { kind: "agent", id: "a" });
    expect(jump).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });

  it("says so when the server fails or the page does not load", async () => {
    offer("s1", false);
    serve(500);
    await showInChat("s1", far, { kind: "agent", id: "a" });
    expect(toast.error).toHaveBeenCalledTimes(1);
    serve(200, { id: "t1", index: 4 });
    await showInChat("s1", far, { kind: "agent", id: "a" });
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it("jumps nowhere once another thread is on screen", async () => {
    serve(200, { id: "t1", index: 4 });
    const jump = offer("s2");
    await showInChat("s1", far, { kind: "agent", id: "a" });
    expect(jump).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
