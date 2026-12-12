// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { uploadStaged, type Attachment } from "~/lib/attachments";
import type { ThreadMeta } from "~/protocol";

import { draftFiles, reload } from "./draftFiles";
import { NEW_THREAD } from "./threadKeys";
import { useComposerDrafts } from "./useComposerDrafts";

const { records, slow } = vi.hoisted(() => ({
  records: new Map<string, File>(),
  slow: { write: undefined as Promise<void> | undefined },
}));

// The store itself, over a map where IndexedDB would be.
vi.mock("./draftFileStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./draftFileStore")>();
  return {
    ...real,
    draftFileStore: real.createDraftFileStore({
      keys: async () => [...records.keys()],
      get: async (key) => records.get(key),
      put: async (key, file) => {
        await slow.write;
        records.set(key, file);
      },
      remove: async (keys) => keys.forEach((key) => records.delete(key)),
    }),
  };
});
vi.mock("~/lib/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/attachments")>()),
  uploadStaged: vi.fn(),
}));

const threads: ThreadMeta[] = [];
const mount = () => renderHook(() => useComposerDrafts(threads)).result;
const chips = (page: ReturnType<typeof mount>) => page.current.attachments[NEW_THREAD] ?? [];

const picture = new File(["png"], "shot.png", { type: "image/png" });
const notes = new File(["zip"], "notes.zip", { type: "application/zip" });

beforeEach(() => {
  localStorage.clear();
  records.clear();
  slow.write = undefined;
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a new thread's files", () => {
  it("are on the draft again after a reload, in order, with the files behind them", async () => {
    const before = mount();
    act(() => before.current.attachToDraft([picture, notes]));
    await waitFor(() => expect(records.size).toBe(2));
    cleanup();

    const after = mount();
    expect(chips(after).map((a) => [a.name, a.status])).toEqual([
      ["shot.png", "restoring"],
      ["notes.zip", "restoring"],
    ]);
    await waitFor(() => expect(chips(after).map((a) => a.status)).toEqual(["staged", "staged"]));
    expect(chips(after).map((a) => after.current.draftFiles.current.get(a.key))).toEqual([picture, notes]);
  });

  it("leave one that was taken off before it was read back off", async () => {
    const before = mount();
    act(() => before.current.attachToDraft([picture, notes]));
    await waitFor(() => expect(records.size).toBe(2));
    cleanup();

    const after = mount();
    act(() => after.current.removeAttachment(NEW_THREAD, chips(after)[0].key));
    await waitFor(() => expect(chips(after).map((a) => [a.name, a.status])).toEqual([["notes.zip", "staged"]]));
    await waitFor(() => expect([...records.values()]).toEqual([notes]));
  });

  it("stay on the device until the thread they were sent to has them", async () => {
    let finish = (_: Partial<Attachment>) => {};
    vi.mocked(uploadStaged).mockImplementation(() => new Promise((done) => (finish = done)));
    const page = mount();
    act(() => page.current.attachToDraft([picture]));
    await waitFor(() => expect(records.size).toBe(1));

    const [chip] = chips(page);
    // What starting the thread does (useNewThread).
    act(() => {
      page.current.draftFiles.current.delete(chip.key);
      page.current.setAttachments(() => ({ [NEW_THREAD]: [], t1: [{ ...chip, status: "uploading" }] }));
      void page.current.uploadInto("t1", chip.key, picture);
    });
    await act(async () => void (await draftFiles.get()!.settled()));
    expect(records.size).toBe(1);

    await act(async () => finish({ status: "ready", id: "att1" }));
    await waitFor(() => expect(records.size).toBe(0));
  });
});

describe("reload", () => {
  it("waits for a file still being written", async () => {
    const go = vi.fn();
    vi.stubGlobal("location", { reload: go });
    let written = () => {};
    slow.write = new Promise((done) => (written = done));
    const page = mount();
    act(() => page.current.attachToDraft([picture]));
    await waitFor(() => expect(draftFiles.get()).toBeDefined());

    reload();
    await act(async () => {});
    expect(go).not.toHaveBeenCalled();

    written();
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1));
    expect([...records.values()]).toEqual([picture]);
  });
});
