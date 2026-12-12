// The bytes of the files attached to a thread not yet started, kept in
// IndexedDB so a reload gets them back. localStorage has the list of them,
// names and order, beside the draft's text (composerStorage.ts), and decides
// what belongs here: a file on the list and not here was lost, and one here
// and not on the list is left over.

import { MAX_ARTEFACT_BYTES } from "~/lib/artefacts";
import { holdFile, type Attachment } from "~/lib/attachments";
import { toast } from "~/lib/toast";

import { loadAttachments } from "./composerStorage";
import { NEW_THREAD } from "./threadKeys";

export interface FileDb {
  keys(): Promise<string[]>;
  get(key: string): Promise<File | undefined>;
  put(key: string, file: File): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

/** What a page holds: the draft's list, the files behind it, and the files of
    a message that went, still on their way up. */
interface Held {
  list: readonly Attachment[];
  files: ReadonlyMap<string, File>;
  uploading: ReadonlyMap<string, File>;
}

/** How long a reload waits for files still being written. */
export const SETTLE_MS = 10_000;

export const LOST = "Lost in a reload. Attach it again.";

export function createDraftFileStore(db: FileDb) {
  // One pass at a time, each over what the page holds when its turn comes.
  let queue = Promise.resolve();
  let held: Held;
  const warned = new Set<string>();

  const sync = async () => {
    const listed = new Set((loadAttachments()[NEW_THREAD] ?? []).map((a) => a.key));
    const here = new Set(await db.keys().catch(() => []));
    // A file that came from here is read from here as it goes up: Safari does
    // not promise it outlives its record.
    const over = [...here].filter((key) => !listed.has(key) && !held.uploading.has(key));
    if (over.length) await db.remove(over).catch(() => {});

    for (const { key, name } of held.list) {
      const file = held.files.get(key);
      if (!file || here.has(key) || warned.has(key)) continue;
      const kept =
        // Larger than can be sent, so not worth the room.
        file.size <= MAX_ARTEFACT_BYTES &&
        // Nothing would ask for it after a reload: localStorage is blocked or full.
        listed.has(key) &&
        (await db.put(key, file).then(
          () => true,
          () => false,
        ));
      // Taken off or sent while it was being written, so there is nothing to lose.
      if (kept || !held.files.has(key)) continue;
      warned.add(key);
      toast.warning(`Couldn't save ${name} on this device`, {
        description: "It's still attached, but you'd lose it if the app reloads.",
      });
    }
  };

  return {
    /** Stores what is new on the draft's list and drops what has left it. */
    save(next: Held) {
      held = next;
      queue = queue.then(sync);
      return queue;
    },
    /** The files the last page left, as the draft shows them: each with its
        file, put in `files`, or marked lost. */
    restore(list: readonly Attachment[], files: Map<string, File>): Promise<Attachment[]> {
      return Promise.all(
        list.map(async (a) => {
          const file = await db.get(a.key).catch(() => undefined);
          // A tile whatever it was: a lost picture has no thumbnail, only its name.
          if (!file) return { ...a, kind: "file", status: "error", error: LOST } as const;
          files.set(a.key, file);
          return holdFile(file, a.key);
        }),
      );
    },
    /** Once everything to be stored has been, or has taken too long. */
    settled: () => Promise.race([queue, new Promise<void>((done) => setTimeout(done, SETTLE_MS))]),
  };
}

const FILES = "files";

/** Opened for each use: iOS drops the connection of a page it had suspended. */
function withFiles<T>(mode: IDBTransactionMode, run: (files: IDBObjectStore) => IDBRequest<T> | void) {
  return new Promise<T>((resolve, reject) => {
    const opening = indexedDB.open("omniplex.draftFiles", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(FILES);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const tx = db.transaction(FILES, mode);
        const request = run(tx.objectStore(FILES));
        // Not the request's success: a full disk fails the commit after it.
        tx.oncomplete = () => resolve(request?.result as T);
        tx.onabort = () => reject(tx.error);
      } catch (e) {
        reject(e);
      } finally {
        // Waits for the transaction.
        db.close();
      }
    };
  });
}

export const draftFileStore = createDraftFileStore({
  keys: () => withFiles("readonly", (files) => files.getAllKeys() as IDBRequest<string[]>),
  get: (key) => withFiles<File | undefined>("readonly", (files) => files.get(key)),
  put: async (key, file) => {
    await withFiles("readwrite", (files) => files.put(file, key));
  },
  remove: (keys) =>
    withFiles("readwrite", (files) => {
      for (const key of keys) files.delete(key);
    }),
});
