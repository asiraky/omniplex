// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CompareRun, NewThreadInput } from "~/components/ThreadDraft";
import { toast } from "~/lib/toast";

import { createOutbox } from "./outbox";
import { NEW_THREAD } from "./threadKeys";
import type { ComposerDrafts } from "./useComposerDrafts";
import { useCompareThreads, useNewThread } from "./useNewThread";
import type { Wire } from "./useWire";

vi.mock("~/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const run = (model: string, label: string): CompareRun => ({
  input: { model, text: "fix the bug", workspace: "managed" } as NewThreadInput,
  label,
});
const runs = [run("opus", "Opus 5"), run("sonnet", "Sonnet 5"), run("gpt", "GPT-5.5")];

type Reply = { threadId: string; promptError?: string };

/** A server that answers each create when the test says so. */
function setup() {
  const calls: { model: string; resolve: (r: Reply) => void; reject: (e: Error) => void }[] = [];
  const client = {
    command: vi.fn(
      (_: string, args: NewThreadInput) =>
        new Promise<Reply>((resolve, reject) => calls.push({ model: args.model, resolve, reject })),
    ),
  };
  const wire = { clientRef: { current: client } } as unknown as Wire;
  const setDraft = vi.fn();
  const select = vi.fn();
  const setAttachments = vi.fn();
  const store = { setDraft, setAttachments } as unknown as ComposerDrafts;
  const { result } = renderHook(() => useCompareThreads({ wire, store, select }));
  return { compare: result.current, calls, setDraft, setAttachments, select };
}

beforeEach(() => vi.clearAllMocks());

describe("useCompareThreads", () => {
  it("sends every create before any answers, then opens the draft's own model", async () => {
    const { compare, calls, setDraft, select } = setup();
    let done!: Promise<void>;
    act(() => {
      done = compare(runs);
    });
    expect(calls.map((c) => c.model)).toEqual(["opus", "sonnet", "gpt"]);
    // The last to answer is the first run: it still opens, not whichever came back first.
    await act(async () => {
      calls[2].resolve({ threadId: "t3" });
      calls[1].resolve({ threadId: "t2" });
      calls[0].resolve({ threadId: "t1" });
      await done;
    });
    expect(select).toHaveBeenCalledExactlyOnceWith("t1");
    expect(setDraft).toHaveBeenCalledExactlyOnceWith(NEW_THREAD, "");
    expect(toast.success).toHaveBeenCalledWith("Started 3 threads");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("takes a lost file off the draft with its text, and leaves one attached since", async () => {
    const { compare, calls, setAttachments } = setup();
    await act(async () => {
      const done = compare(runs.slice(0, 1));
      calls[0].resolve({ threadId: "t1" });
      await done;
    });
    const draft = { [NEW_THREAD]: [{ key: "a", status: "error" }, { key: "c", status: "staged" }], t9: [{ key: "b" }] };
    expect(setAttachments.mock.calls[0][0](draft)).toEqual({ ...draft, [NEW_THREAD]: [{ key: "c", status: "staged" }] });
  });

  it("opens the first that started and names the ones that did not", async () => {
    const { compare, calls, setDraft, select } = setup();
    let done!: Promise<void>;
    act(() => {
      done = compare(runs);
    });
    await act(async () => {
      calls[0].reject(new Error("no such model"));
      calls[1].resolve({ threadId: "t2" });
      calls[2].reject(new Error("rate limited"));
      await done;
    });
    expect(select).toHaveBeenCalledExactlyOnceWith("t2");
    expect(setDraft).toHaveBeenCalledExactlyOnceWith(NEW_THREAD, "");
    // One started: nothing to count.
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Didn't start: Opus 5, GPT-5.5", {
      description: "no such model",
    });
  });

  it("throws the first failure when none started, leaving the draft alone", async () => {
    const { compare, calls, setDraft, select } = setup();
    let done!: Promise<void>;
    act(() => {
      done = compare(runs);
    });
    const settled = done.catch((e: Error) => e);
    await act(async () => {
      calls[1].reject(new Error("offline"));
      calls[0].reject(new Error("socket closed"));
      calls[2].reject(new Error("offline"));
    });
    expect(await settled).toEqual(new Error("socket closed"));
    expect(setDraft).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps an unsent message in each thread it did not reach, with one toast", async () => {
    const { compare, calls, setDraft } = setup();
    let done!: Promise<void>;
    act(() => {
      done = compare(runs);
    });
    await act(async () => {
      calls[0].resolve({ threadId: "t1", promptError: "harness crashed" });
      calls[1].resolve({ threadId: "t2" });
      calls[2].resolve({ threadId: "t3", promptError: "harness crashed" });
      await done;
    });
    expect(setDraft).toHaveBeenCalledWith("t1", "fix the bug");
    expect(setDraft).toHaveBeenCalledWith("t3", "fix the bug");
    expect(setDraft).not.toHaveBeenCalledWith("t2", expect.anything());
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "The message did not send to Opus 5, GPT-5.5",
      { description: "harness crashed" },
    );
  });
});

describe("useNewThread", () => {
  const input = { model: "opus", text: "fix the bug", workspace: "managed" } as NewThreadInput;

  /** A server that answers create_thread at once with the given reply. */
  function setupNew(reply: Reply, files: { key: string; file: File }[] = []) {
    const outbox = createOutbox();
    const client = { command: vi.fn(async () => reply) };
    const wire = { clientRef: { current: client } } as unknown as Wire;
    // What the outbox held when the thread opened: the view's first frame.
    const select = vi.fn(() => outbox.get());
    const store = {
      attachments: { [NEW_THREAD]: files.map(({ key }) => ({ key, kind: "image", status: "ready" })) },
      draftFiles: { current: new Map(files.map(({ key, file }) => [key, file])) },
      outbox,
      setDraft: vi.fn(),
      setAttachments: vi.fn(),
      uploadInto: vi.fn(async () => {}),
    } as unknown as ComposerDrafts;
    const sendWhenUploaded = vi.fn();
    const { result } = renderHook(() =>
      useNewThread({ wire, store, select, openSchedule: vi.fn(), sendWhenUploaded }),
    );
    return { start: result.current, client, outbox, select, store, sendWhenUploaded };
  }

  it("hands the message to the outbox, under the create's id, before the thread opens", async () => {
    const { start, client, outbox, select } = setupNew({ threadId: "t1" });
    await act(() => start(input));

    const [, , commandId] = client.command.mock.calls[0] as unknown as [string, unknown, string];
    expect(commandId).toEqual(expect.any(String));
    const shown = [{ commandId, threadId: "t1", text: "fix the bug", attachments: [], status: "acked" }];
    expect(select.mock.results[0].value).toMatchObject(shown);
    expect(outbox.get()).toMatchObject(shown);
  });

  it("sends the message under the id the draft drew it under", async () => {
    const { start, client, outbox } = setupNew({ threadId: "t1" });
    await act(() => start(input, false, "c-draft"));

    expect(client.command).toHaveBeenCalledWith("create_thread", input, "c-draft");
    expect(outbox.get()).toMatchObject([{ commandId: "c-draft", threadId: "t1" }]);
  });

  it("starts a thread for a message with files empty, and sends the message after under the draft's id", async () => {
    const file = new File(["x"], "a.png", { type: "image/png" });
    const { start, client, sendWhenUploaded } = setupNew({ threadId: "t1" }, [{ key: "k1", file }]);
    await act(() => start(input, false, "c-draft"));

    const [, , createId] = client.command.mock.calls[0] as unknown as [string, unknown, string];
    expect(createId).not.toBe("c-draft");
    expect(sendWhenUploaded).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: "c-draft", threadId: "t1", text: "fix the bug" }),
    );
  });

  it("hands nothing over when the message did not send, and puts it back in the composer", async () => {
    const { start, outbox, select, store } = setupNew({ threadId: "t1", promptError: "harness crashed" });
    await act(() => start(input));

    expect(select).toHaveBeenCalledExactlyOnceWith("t1");
    expect(outbox.get()).toEqual([]);
    expect(store.setDraft).toHaveBeenCalledWith("t1", "fix the bug");
  });

  it("hands nothing over for a thread started without a message, or one held for a schedule", async () => {
    const empty = setupNew({ threadId: "t1" });
    await act(() => empty.start({ ...input, text: "" }));
    expect(empty.outbox.get()).toEqual([]);

    const scheduled = setupNew({ threadId: "t2" });
    await act(() => scheduled.start(input, true));
    expect(scheduled.client.command).toHaveBeenCalledWith(
      "create_thread",
      { ...input, text: "" },
      expect.any(String),
    );
    expect(scheduled.outbox.get()).toEqual([]);
  });
});
