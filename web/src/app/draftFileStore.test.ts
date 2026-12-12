// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ARTEFACT_BYTES } from "~/lib/artefacts";
import { holdFile, type Attachment } from "~/lib/attachments";
import { toast } from "~/lib/toast";

import { saveAttachments } from "./composerStorage";
import { createDraftFileStore, LOST, SETTLE_MS, type FileDb } from "./draftFileStore";
import { NEW_THREAD } from "./threadKeys";

vi.mock("~/lib/toast", () => ({ toast: { warning: vi.fn() } }));

/** IndexedDB, as far as the store can tell. */
function memoryDb() {
  const records = new Map<string, File>();
  const db = {
    keys: vi.fn(async () => [...records.keys()]),
    get: vi.fn(async (key: string) => records.get(key)),
    put: vi.fn(async (key: string, file: File) => void records.set(key, file)),
    remove: vi.fn(async (keys: string[]) => keys.forEach((key) => records.delete(key))),
  } satisfies FileDb;
  return { db, records };
}

const picture = new File(["png"], "shot.png", { type: "image/png" });
const notes = new File(["zip"], "notes.zip", { type: "application/zip" });

/** A page with these files on its draft, the list of them already stored. */
function holding(files: Record<string, File>, uploading: Record<string, File> = {}) {
  const list: Attachment[] = Object.entries(files).map(([key, file]) => holdFile(file, key));
  saveAttachments({ [NEW_THREAD]: [holdFile(notes, "before")] }, { [NEW_THREAD]: list });
  return { list, files: new Map(Object.entries(files)), uploading: new Map(Object.entries(uploading)) };
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(toast.warning).mockClear();
  // jsdom has neither.
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("saving a draft's files", () => {
  it("writes each once, and drops what leaves the draft", async () => {
    const { db, records } = memoryDb();
    const store = createDraftFileStore(db);

    await store.save(holding({ a: picture }));
    await store.save(holding({ a: picture, b: notes }));
    expect([...records]).toEqual([
      ["a", picture],
      ["b", notes],
    ]);
    expect(db.put).toHaveBeenCalledTimes(2);

    await store.save(holding({ b: notes }));
    expect([...records.keys()]).toEqual(["b"]);

    await store.save(holding({}));
    expect(records.size).toBe(0);
  });

  it("drops what an earlier page left behind", async () => {
    const { db, records } = memoryDb();
    records.set("old", picture);
    await createDraftFileStore(db).save(holding({}));
    expect(records.size).toBe(0);
  });

  it("keeps a sent file until it has gone up", async () => {
    const { db, records } = memoryDb();
    const store = createDraftFileStore(db);
    await store.save(holding({ a: picture }));

    await store.save(holding({}, { a: picture }));
    expect(records.has("a")).toBe(true);

    await store.save(holding({}));
    expect(records.has("a")).toBe(false);
  });

  it("names a file there is no room for, once, and keeps the rest", async () => {
    const { db, records } = memoryDb();
    db.put.mockImplementation(async (key, file) => {
      if (file === picture) throw new DOMException("full", "QuotaExceededError");
      records.set(key, file);
    });
    const store = createDraftFileStore(db);

    await store.save(holding({ a: picture, b: notes }));
    await store.save(holding({ a: picture, b: notes }));

    expect([...records.keys()]).toEqual(["b"]);
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toContain("shot.png");
  });

  it("names a file too big to send, without storing it", async () => {
    const { db } = memoryDb();
    const film = new File(["x"], "film.mov");
    Object.defineProperty(film, "size", { value: MAX_ARTEFACT_BYTES + 1 });
    await createDraftFileStore(db).save(holding({ a: film }));
    expect(db.put).not.toHaveBeenCalled();
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toContain("film.mov");
  });

  it("names the files when the list of them can't be stored", async () => {
    const { db } = memoryDb();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await createDraftFileStore(db).save(holding({ a: picture }));
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toContain("shot.png");
  });

  it("says nothing of a file taken off while it was being written", async () => {
    const { db } = memoryDb();
    const held = holding({ a: picture });
    db.put.mockImplementation(async () => {
      held.files.delete("a");
      throw new Error("aborted");
    });
    await createDraftFileStore(db).save(held);
    expect(toast.warning).not.toHaveBeenCalled();
  });
});

describe("bringing them back", () => {
  it("gives each its file, in the draft's order", async () => {
    const { db, records } = memoryDb();
    records.set("b", notes).set("a", picture);
    const files = new Map<string, File>();

    const back = await createDraftFileStore(db).restore(holding({ a: picture, b: notes }).list, files);

    expect(back.map((a) => [a.key, a.name, a.kind, a.status])).toEqual([
      ["a", "shot.png", "image", "staged"],
      ["b", "notes.zip", "file", "staged"],
    ]);
    expect([...files]).toEqual(expect.arrayContaining([["a", picture], ["b", notes]]));
  });

  it("marks the one that is missing or unreadable as lost, by name", async () => {
    const { db, records } = memoryDb();
    records.set("b", notes).set("c", picture);
    db.get.mockImplementation(async (key) => {
      if (key === "c") throw new Error("unreadable");
      return records.get(key);
    });
    const files = new Map<string, File>();

    const { list } = holding({ a: picture, b: notes, c: picture });
    const back = await createDraftFileStore(db).restore(list, files);

    expect(back.map((a) => [a.name, a.status, a.error])).toEqual([
      ["shot.png", "error", LOST],
      ["notes.zip", "staged", undefined],
      ["shot.png", "error", LOST],
    ]);
    expect([...files.keys()]).toEqual(["b"]);
  });
});

describe("settled", () => {
  it("waits for a file still being written, but not for ever", async () => {
    vi.useFakeTimers();
    const { db } = memoryDb();
    let written = () => {};
    db.put.mockImplementation(() => new Promise<undefined>((done) => (written = () => done(undefined))));
    const store = createDraftFileStore(db);
    const done = vi.fn();

    void store.save(holding({ a: picture }));
    void store.settled().then(done);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).not.toHaveBeenCalled();
    written();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);

    void store.save(holding({ b: notes }));
    void store.settled().then(done);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(done).toHaveBeenCalledTimes(2);
  });
});
