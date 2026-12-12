// What the composers hold, kept in localStorage so a reload gets it back. A
// phone discards a backgrounded tab without asking, and coming back to it is a
// fresh page load: without this every half-written prompt and every prompt
// still waiting on its ack is gone.
//
// One key per thread, and per outbox entry, rather than one blob: two tabs
// then write different keys and cannot clobber each other.
//
// Every access is wrapped. Storage can be denied outright (Safari private
// mode) or full; that costs the memory, never the interaction.

import { uuid } from "~/client";
import { attachmentUrl, type Attachment } from "~/lib/attachments";
import type { ThreadMention } from "~/lib/threadMentions";
import type { Delivery } from "~/protocol";

import type { DraftStore } from "./draftStore";
import type { FailedSend, Outbox, OutboxEntry } from "./outbox";
import { MAX_STASH, type StashEntry, type Stashes, type StashStore } from "./stashStore";
import { NEW_THREAD } from "./threadKeys";

const DRAFT_PREFIX = "omniplex.draft.v1:";
const ATTACHMENTS_PREFIX = "omniplex.attachments.v1:";
const OUTBOX_PREFIX = "omniplex.outbox.v1:";
const STASH_PREFIX = "omniplex.stash.v1:";
const MENTIONS_PREFIX = "omniplex.mentions.v1:";
const TAB_KEY = "omniplex.tab.v1";

/** Long enough to skip the writes between keystrokes, short enough that a
    crash loses a word rather than a paragraph. */
export const DRAFT_DEBOUNCE_MS = 400;

/** How long another tab's pending send is taken to be that tab's, still
    waiting on its ack. A live tab on a dead connection fails it within the
    client's command deadline and probe, under 20s, but a hidden one runs its
    timers up to a minute late. */
const ABANDONED_AFTER_MS = 60_000;

/** How old a send still unanswered at load can be and still go by itself.
    Older than this, the person has moved on: it comes back to the composer
    with a note instead of turning up in the thread out of nowhere. */
const LAPSED_AFTER_MS = 10 * 60_000;

/** Why a lapsed send is shown as not sent. */
export const LAPSED_REASON = "the page closed before the server answered";

/** Why a send that was waiting on its uploads when the page died is shown as
    not sent. */
export const UPLOAD_LAPSED_REASON = "the page closed before its files finished uploading";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Denied or full.
  }
}

function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Denied.
  }
}

/** Every stored key under the prefix, paired with what follows it. */
function keysUnder(prefix: string): [key: string, id: string][] {
  const found: [string, string][] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix) && key.length > prefix.length) {
        found.push([key, key.slice(prefix.length)]);
      }
    }
  } catch {
    // Denied: nothing was kept.
  }
  return found;
}

function parse(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const optional = <T extends "string" | "number">(
  v: unknown,
  type: T,
): v is (T extends "string" ? string : number) | undefined => v === undefined || typeof v === type;

// Drafts

export function loadDrafts(): Record<string, string> {
  const drafts: Record<string, string> = {};
  for (const [key, threadId] of keysUnder(DRAFT_PREFIX)) {
    const text = read(key);
    if (text) drafts[threadId] = text;
  }
  return drafts;
}

/**
 * Writes the store's drafts back. Debounced, since the store changes per
 * keystroke, and flushed at once when the page is hidden or torn down: a
 * discard happens to a hidden tab, where a pending timer would never fire.
 *
 * Only threads whose text changed since the last write are touched, so a
 * thread another tab is typing into is left alone until this tab changes it.
 * The baseline is what storage holds, not what the store was seeded with: the
 * caller may have changed a draft on load, and that has to reach storage now.
 *
 * A draft emptied, which is what sending does, is written at once: its prompt
 * is in the outbox already, and a page that died with the old text still
 * stored would come back holding a prompt that is also being sent again.
 */
export function persistDrafts(store: DraftStore): () => void {
  let written: Readonly<Record<string, string>> = loadDrafts();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const next = store.all();
    if (next === written) return;
    for (const [threadId, text] of Object.entries(next)) {
      if ((written[threadId] ?? "") === text) continue;
      if (text) write(DRAFT_PREFIX + threadId, text);
      else remove(DRAFT_PREFIX + threadId);
    }
    for (const threadId of Object.keys(written)) {
      if (!(threadId in next)) remove(DRAFT_PREFIX + threadId);
    }
    written = next;
  };

  const schedule = () => {
    const next = store.all();
    for (const [threadId, text] of Object.entries(written)) {
      if (text && !next[threadId]) return flush();
    }
    clearTimeout(timer);
    timer = setTimeout(flush, DRAFT_DEBOUNCE_MS);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") flush();
  };

  flush();
  const unsubscribe = store.subscribe(schedule);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", flush);

  return () => {
    unsubscribe();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", flush);
    flush();
  };
}

// Attachments

/** An attachment as stored, without what is tied to this page: the server's
    reference to it, or for a new thread's the key its file is kept under. */
type StoredRef = Omit<Attachment, "previewUrl" | "progress" | "error" | "unsaved">;

/**
 * What of a composer's attachments survives a reload. In a thread's, only the
 * ready ones: an upload cut off by the reload would have to be picked again
 * anyway. All of a new thread's: the files themselves are in IndexedDB
 * (draftFileStore.ts), and this list of them is how one missing is noticed.
 * Those are stored the same, as "ready", whether they have been read back yet or not, so a
 * tab reading its own back does not write over what another has added.
 */
function storedRefs(list: readonly Attachment[] | undefined, threadId?: string): StoredRef[] {
  const refs: StoredRef[] = [];
  for (const a of list ?? []) {
    const { key, name, kind, status, id, artefactId, mediaType, size } = a;
    if (threadId === NEW_THREAD ? a.unsaved : status !== "ready" || !(id || artefactId)) continue;
    refs.push({ key, name, kind, status: "ready", id, artefactId, mediaType, size });
  }
  return refs;
}

/** A stored ref back as an attachment, its thumbnail pointed at the server's
    copy since the object URL died with the page. A new thread's has none until
    its file is read back. */
function revive(threadId: string, v: unknown): Attachment | undefined {
  if (!isRecord(v)) return undefined;
  const { key, name, kind, status, id, artefactId, mediaType, size } = v;
  const held = threadId === NEW_THREAD;
  if (typeof key !== "string" || typeof name !== "string" || (!held && status !== "ready")) return undefined;
  if (kind !== undefined && kind !== "image" && kind !== "file") return undefined;
  if (!optional(id, "string") || !optional(artefactId, "string")) return undefined;
  if (!optional(mediaType, "string") || !optional(size, "number")) return undefined;
  if (!held && !id && !artefactId) return undefined;
  return {
    key,
    name,
    kind,
    status: held ? "restoring" : "ready",
    id,
    artefactId,
    mediaType,
    size,
    previewUrl: kind !== "file" && id ? attachmentUrl(threadId, id) : "",
  };
}

function reviveAll(threadId: string, v: unknown): Attachment[] {
  if (!Array.isArray(v)) return [];
  return v.map((a) => revive(threadId, a)).filter((a): a is Attachment => !!a);
}

export function loadAttachments(): Record<string, Attachment[]> {
  const all: Record<string, Attachment[]> = {};
  for (const [key, threadId] of keysUnder(ATTACHMENTS_PREFIX)) {
    const list = reviveAll(threadId, parse(read(key)));
    if (list.length) all[threadId] = list;
  }
  return all;
}

/** Writes the threads whose list changed. Upload progress replaces a list many
    times without changing what would be stored, so those skip the write. */
export function saveAttachments(
  prev: Record<string, Attachment[]>,
  next: Record<string, Attachment[]>,
) {
  for (const [threadId, list] of Object.entries(next)) {
    const before = prev[threadId];
    if (before === list) continue;
    const refs = storedRefs(list, threadId);
    const json = JSON.stringify(refs);
    if (JSON.stringify(storedRefs(before, threadId)) === json) continue;
    if (refs.length) write(ATTACHMENTS_PREFIX + threadId, json);
    else remove(ATTACHMENTS_PREFIX + threadId);
  }
  for (const threadId of Object.keys(prev)) {
    if (!(threadId in next)) remove(ATTACHMENTS_PREFIX + threadId);
  }
}

// Mentions: the threads named with `@`, kept like the files beside them.

export function loadMentions(): Record<string, ThreadMention[]> {
  const all: Record<string, ThreadMention[]> = {};
  for (const [key, threadId] of keysUnder(MENTIONS_PREFIX)) {
    const raw = parse(read(key));
    if (!Array.isArray(raw)) continue;
    const list = raw.flatMap((v): ThreadMention[] =>
      isRecord(v) && typeof v.id === "string" && typeof v.title === "string" ? [{ id: v.id, title: v.title }] : [],
    );
    if (list.length) all[threadId] = list;
  }
  return all;
}

/** Writes the threads whose list changed, by reference. */
export function saveMentions(
  prev: Record<string, ThreadMention[]>,
  next: Record<string, ThreadMention[]>,
) {
  for (const [threadId, list] of Object.entries(next)) {
    if (prev[threadId] === list) continue;
    if (list.length) write(MENTIONS_PREFIX + threadId, JSON.stringify(list));
    else remove(MENTIONS_PREFIX + threadId);
  }
  for (const threadId of Object.keys(prev)) {
    if (!(threadId in next)) remove(MENTIONS_PREFIX + threadId);
  }
}

// Stashes

function reviveStash(threadId: string, v: unknown): StashEntry | undefined {
  if (!isRecord(v)) return undefined;
  const { id, text, at, attachments } = v;
  if (typeof id !== "string" || typeof text !== "string") return undefined;
  if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
  const files = reviveAll(threadId, attachments);
  // Nothing left to bring back: its files were all of it, and none survived.
  if (!text.trim() && files.length === 0) return undefined;
  return { id, text, attachments: files, at };
}

export function loadStashes(): Stashes {
  const all: Record<string, StashEntry[]> = {};
  for (const [key, threadId] of keysUnder(STASH_PREFIX)) {
    const raw = parse(read(key));
    if (!Array.isArray(raw)) continue;
    const list = raw
      .map((v) => reviveStash(threadId, v))
      .filter((e): e is StashEntry => !!e)
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_STASH);
    if (list.length) all[threadId] = list;
  }
  return all;
}

const storedStash = (list: readonly StashEntry[]) =>
  JSON.stringify(list.map((e) => ({ ...e, attachments: storedRefs(e.attachments) })));

/**
 * Mirrors the stashes to storage on every change, each thread's list under
 * its own key. Stashing is a tap, not a keystroke, so there is nothing to
 * debounce. Only threads whose stored form changed are written, measured
 * against what storage holds, so a list cleaned up on load is rewritten
 * clean.
 */
export function persistStashes(store: StashStore): () => void {
  const written = new Map<string, string>();
  for (const [key, threadId] of keysUnder(STASH_PREFIX)) {
    const raw = read(key);
    if (raw !== null) written.set(threadId, raw);
  }
  // Each list as last serialised, so a change to one thread does not
  // serialise all the others again.
  const seen = new Map<string, readonly StashEntry[]>();

  const sync = () => {
    const next = store.all();
    for (const [threadId, list] of Object.entries(next)) {
      if (seen.get(threadId) === list) continue;
      seen.set(threadId, list);
      const json = list.length ? storedStash(list) : undefined;
      if (written.get(threadId) === json) continue;
      if (json) {
        write(STASH_PREFIX + threadId, json);
        written.set(threadId, json);
      } else {
        remove(STASH_PREFIX + threadId);
        written.delete(threadId);
      }
    }
    for (const threadId of new Set([...written.keys(), ...seen.keys()])) {
      if (threadId in next) continue;
      if (written.delete(threadId)) remove(STASH_PREFIX + threadId);
      seen.delete(threadId);
    }
  };
  sync();
  return store.subscribe(sync);
}

// Outbox

/** Which tab wrote an entry. Kept in sessionStorage, which a tab keeps across
    its own reloads and shares with no other tab. */
function thisTab(): string {
  try {
    let id = sessionStorage.getItem(TAB_KEY);
    if (!id) {
      id = uuid();
      sessionStorage.setItem(TAB_KEY, id);
    }
    return id;
  } catch {
    return fallbackTab;
  }
}
const fallbackTab = uuid();

function isDelivery(v: unknown): v is Delivery {
  return v === "steer" || v === "queue";
}

function reviveEntry(v: unknown): { entry: OutboxEntry; tab: unknown } | undefined {
  if (!isRecord(v)) return undefined;
  const {
    commandId,
    threadId,
    text,
    status,
    reason,
    dismissed,
    cannotRetry,
    sentAt,
    attachments,
    delivery,
    tab,
  } = v;
  if (typeof commandId !== "string" || typeof threadId !== "string" || typeof text !== "string")
    return undefined;
  if (typeof sentAt !== "number") return undefined;
  const send = {
    commandId,
    threadId,
    text,
    sentAt,
    attachments: reviveAll(threadId, attachments),
    ...(isDelivery(delivery) ? { delivery } : {}),
  };
  if (status === "pending" || status === "waiting") return { entry: { ...send, status }, tab };
  if (status !== "failed" || typeof reason !== "string") return undefined;
  const entry: FailedSend = { ...send, status, reason };
  if (dismissed === true) entry.dismissed = true;
  if (cannotRetry === true) entry.cannotRetry = true;
  return { entry, tab };
}

/**
 * Entries left by earlier pages, oldest send first, and which of them lapsed.
 *
 * A pending one this tab sent never heard its ack before the page died: it
 * comes back pending, for the caller to send again under its id, and the
 * server's ledger replays the result if it did arrive. So does one from
 * another tab that has been pending too long for that tab to be alive. One
 * another tab sent moments ago is that tab's, still waiting on its ack, and
 * is left alone.
 *
 * A pending one sent longer ago than anyone would still expect it to arrive
 * lapses instead: it comes back failed, and listed as lapsed, for the caller
 * to put its text back in the composer.
 *
 * One that was waiting on its uploads is another tab's for longer: a big file
 * on a slow link keeps it waiting for minutes, and nothing about the wait
 * shows in storage. Only once it is old enough to have lapsed is that tab
 * taken to be gone. This tab's own lapses whatever its age: its unfinished files died with
 * the page, and only the ready ones were stored, so sending it as it stands
 * would send it without them. It comes back failed, as an upload failure, so
 * its note offers no Retry.
 *
 * A failed one already had its text restored, which the persisted draft kept,
 * so it only comes back as it was: from any tab, so a retry from this one is
 * still a retry.
 */
export function loadOutbox(): { entries: OutboxEntry[]; lapsed: FailedSend[] } {
  const tab = thisTab();
  const now = Date.now();
  const entries: OutboxEntry[] = [];
  const lapsed: FailedSend[] = [];
  for (const [key] of keysUnder(OUTBOX_PREFIX)) {
    const found = reviveEntry(parse(read(key)));
    if (!found) continue;
    const { entry } = found;
    const age = now - entry.sentAt;
    if (found.tab !== tab) {
      if (entry.status === "pending" && age < ABANDONED_AFTER_MS) continue;
      if (entry.status === "waiting" && age < LAPSED_AFTER_MS) continue;
    }
    const lapse =
      entry.status === "waiting"
        ? { reason: UPLOAD_LAPSED_REASON, cannotRetry: true as const }
        : entry.status === "pending" && age >= LAPSED_AFTER_MS
          ? { reason: LAPSED_REASON }
          : undefined;
    if (lapse) {
      const failed: FailedSend = { ...entry, status: "failed", ...lapse };
      entries.push(failed);
      lapsed.push(failed);
    } else entries.push(entry);
  }
  const bySent = (a: OutboxEntry, b: OutboxEntry) => a.sentAt - b.sentAt;
  return { entries: entries.sort(bySent), lapsed: lapsed.sort(bySent) };
}

/**
 * Mirrors the outbox to storage on every change. It changes once per send and
 * once per ack, so each change is written at once, one key per entry: a tab
 * writes and removes only the entries it holds, and an ack in one tab cannot
 * erase a send another tab is still waiting on.
 *
 * The first write claims what this tab loaded, so a pending send it took over
 * from a dead tab is this tab's from then on.
 */
export function persistOutbox(outbox: Outbox): () => void {
  let written: readonly OutboxEntry[] = [];
  const sync = () => {
    // An acked send is the server's now: its key goes as it turns acked, as
    // when an ack removed it, and it is never written.
    const next = outbox.get().filter((e) => e.status !== "acked");
    const before = new Set(written);
    const kept = new Set(next.map((e) => e.commandId));
    const tab = thisTab();
    for (const e of next) {
      if (before.has(e)) continue;
      const stored = { ...e, attachments: storedRefs(e.attachments), tab };
      write(OUTBOX_PREFIX + e.commandId, JSON.stringify(stored));
    }
    for (const e of written) if (!kept.has(e.commandId)) remove(OUTBOX_PREFIX + e.commandId);
    written = next;
  };
  sync();
  return outbox.subscribe(sync);
}
