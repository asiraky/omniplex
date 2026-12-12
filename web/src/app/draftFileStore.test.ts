// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ARTEFACT_BYTES } from "~/lib/artefacts";
import { holdFile, type Attachment } from "~/lib/attachments";
import { toast } from "~/lib/toast";

import { saveAttachments } from "./composerStorage";
import { createDraftFileStore, LOST, type FileDb } from "./draftFileStore";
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

  it("stores a file attached while it was storing another, and reports neither", async () => {
    const { db, records } = memoryDb();
    const store = createDraftFileStore(db);
    const first = holding({ a: picture });
    db.keys.mockImplementationOnce(async () => {
      // The page's map of files is the same one throughout.
      const both = holding({ a: picture, b: notes });
      first.files.set("b", notes);
      void store.save({ ...both, files: first.files });
      return [];
    });
    await store.save(first);
    await vi.waitFor(() => expect([...records.keys()]).toEqual(["a", "b"]));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("never writes a private chat's, and says nothing of it", async () => {
    const { db } = memoryDb();
    const held = holding({ a: picture });
    const list = held.list.map((a) => ({ ...a, unsaved: true }));
    saveAttachments({ [NEW_THREAD]: held.list }, { [NEW_THREAD]: list });
    await createDraftFileStore(db).save({ ...held, list });
    expect(db.put).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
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

    const { list } = holding({ a: picture, b: notes });
    const restoring = list.map((a) => ({ ...a, status: "restoring" as const }));
    // One attached while they were being read stays after them.
    const draft = [...restoring, holdFile(notes, "c")];
    const back = (await createDraftFileStore(db).restore(restoring, files))(draft);

    expect(back.map((a) => [a.key, a.name, a.kind, a.status])).toEqual([
      ["a", "shot.png", "image", "staged"],
      ["b", "notes.zip", "file", "staged"],
      ["c", "notes.zip", "file", "staged"],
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

    const list = holding({ a: picture, b: notes, c: picture }).list.map((a) => ({ ...a, status: "restoring" as const }));
    const back = (await createDraftFileStore(db).restore(list, files))(list);

    expect(back.map((a) => [a.name, a.status, a.error])).toEqual([
      ["shot.png", "error", LOST],
      ["notes.zip", "staged", undefined],
      ["shot.png", "error", LOST],
    ]);
    expect([...files.keys()]).toEqual(["b"]);
  });

  it("holds on to nothing for one taken off while it was being read", async () => {
    const { db, records } = memoryDb();
    records.set("a", picture);
    const store = createDraftFileStore(db);
    const { list } = holding({ a: picture });
    db.get.mockImplementation(async (key) => {
      void store.save(holding({}));
      return records.get(key);
    });
    const preview = vi.spyOn(URL, "createObjectURL");
    const files = new Map<string, File>();
    await store.restore(list, files);
    expect(files.size).toBe(0);
    expect(preview).not.toHaveBeenCalled();
  });
});

describe("settled", () => {
  it("waits for a file still being written, and for one attached meanwhile", async () => {
    const { db, records } = memoryDb();
    const writes: (() => void)[] = [];
    db.put.mockImplementation(
      (key, file) =>
        new Promise((done) => writes.push(() => done(void records.set(key, file)))),
    );
    const store = createDraftFileStore(db);
    const done = vi.fn();

    void store.save(holding({ a: picture }));
    void store.settled().then(done);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    void store.save(holding({ a: picture, b: notes }));
    writes[0]();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(done).not.toHaveBeenCalled();

    writes[1]();
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect([...records.keys()]).toEqual(["a", "b"]);
  });
});
