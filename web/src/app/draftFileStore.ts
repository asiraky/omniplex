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

export const LOST = "Lost in a reload. Attach it again.";

export function createDraftFileStore(db: FileDb) {
  // One pass at a time, each over what the page holds when its turn comes.
  let queue = Promise.resolve();
  let held: Held | undefined;
  const warned = new Set<string>();

  const sync = async ({ list, files, uploading }: Held) => {
    // Read with the list it is compared to: more can be attached during the
    // waits below, and is the next pass's to store.
    const listed = new Set((loadAttachments()[NEW_THREAD] ?? []).map((a) => a.key));
    const here = new Set(await db.keys().catch(() => []));
    // A file that came from here is read from here as it goes up: Safari does
    // not promise it outlives its record.
    const over = [...here].filter((key) => !listed.has(key) && !uploading.has(key));
    if (over.length) await db.remove(over).catch(() => {});

    for (const { key, name, unsaved } of list) {
      const file = files.get(key);
      if (!file || unsaved || here.has(key) || warned.has(key)) continue;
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
      if (kept || !files.has(key)) continue;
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
      queue = queue.then(() => sync(held!));
      return queue;
    },
    /** Reads back the files the last page left, into `files`. Resolves to what
        puts them on the draft: each ready to send, or marked lost. */
    async restore(list: readonly Attachment[], files: Map<string, File>) {
      const back = await Promise.all(
        list.map(async (a): Promise<Attachment> => {
          const file = await db.get(a.key).catch(() => undefined);
          // Taken off while it was being read.
          if (held && !held.list.some((b) => b.key === a.key)) return a;
          // A tile whatever it was: a lost picture has no thumbnail, only its name.
          if (!file) return { ...a, kind: "file", status: "error", error: LOST };
          files.set(a.key, file);
          return holdFile(file, a.key);
        }),
      );
      return (draft: readonly Attachment[] = []) =>
        draft.map((a) => (a.status === "restoring" && back.find((b) => b.key === a.key)) || a);
    },
    /** Once everything to be stored has been, what is attached meanwhile too. */
    async settled() {
      let last;
      do {
        last = queue;
        await last;
        // A file just attached is saved once the page has drawn it.
        await new Promise((done) => setTimeout(done));
      } while (last !== queue);
    },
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
