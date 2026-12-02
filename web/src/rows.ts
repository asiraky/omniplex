// Folding transcript items into rows. The shape a transcript should read as:
// what was asked, what came back, and one quiet line standing in for the work
// between them — expandable for anyone who wants the detail. This module is
// pure so the folding rules can be tested without rendering anything.
//
// Two regimes, split by whether the item's turn is over:
//
// A finished turn folds completely. Everything between the prompt and the
// final answer — commentary, tool calls, even the failed ones — collapses
// behind one "Worked for 34s" row. A failure inside a finished turn is
// history, not an alarm: it is reachable behind the fold, not shouting from
// the transcript.
//
// A running turn stays visible, but never as a stack. Its text renders in
// full as it streams, and each unbroken run of tool calls is one row: the
// trailing run is live — a single line naming the call happening right now,
// updating in place — and a run the narration has moved past becomes a
// one-line summary. Nothing the reader is looking at is ever reclassified
// out from under them: rows accrete and morph in place, they do not vanish.

import type { ShownSend } from "./app/outbox";
import { drawsInline, type Artefact } from "./lib/artefacts";
import { isPdf, type Attachment } from "./lib/attachments";
import type { Item, Turn } from "./protocol";

// A harness can open a message block it never fills — a thought whose text the
// model kept to itself. There is nothing to render and nothing to hide, so it
// is dropped rather than left to print a blank line.
export function isEmptyMessage(item: Item) {
  // A prompt that is nothing but pictures has no text and is not empty: the
  // images are the message.
  return item.kind === "message" && (item.text ?? "").trim() === "" && !item.images?.length;
}

function isAgentText(item: Item) {
  return item.kind === "message" && item.role === "agent" && !isEmptyMessage(item);
}

export type Row =
  // A message, or a prompt: rendered as itself.
  | { kind: "item"; item: Item }
  // An unbroken run of tool calls in a turn still running. `live` marks the
  // trailing run — the one whose last call is the work happening now.
  | { kind: "run"; id: string; items: Item[]; live: boolean }
  // A finished turn's hidden middle: everything but its prompt and answer.
  // `continued` marks a piece after the first, when a plan or a spawn batch
  // split the middle: the turn's duration belongs to the first piece alone.
  | { kind: "fold"; id: string; turn: Turn; items: Item[]; continued?: boolean }
  // A batch of subagent spawns, pinned where the first one happened. Never
  // folded: the work is still running beside the conversation after the turn
  // that started it is over, so the card has to stay where it can be seen.
  // `recap` marks the copy a finished turn shows again under its answer: every
  // spawn from the turn, across all its batches, so the agents it started are
  // in view without scrolling back up to where they were started.
  | { kind: "jobs"; id: string; items: Item[]; recap?: true }
  // Artefacts the agent showed. Never folded: they are what the turn was
  // for. A finished turn shows one per artefact however many times it was
  // shown: pages shown inline sit above its answer, as the visual reply the
  // answer goes with, and the cards sit under it. A running turn shows them
  // where they were shown, which is before the text that follows.
  | { kind: "artefacts"; id: string; items: Item[] }
  // A prompt this client sent whose server copy has not landed yet, drawn as
  // the prompt it will become. `item` is that prompt as far as it is known.
  | { kind: "send"; id: string; item: Item; send: LocalSend };

/**
 * A prompt this client sent, as the outbox holds it until the thread state
 * has the server's copy: the item or queued prompt carrying its commandId.
 */
export interface LocalSend {
  commandId: string;
  text: string;
  attachments: readonly Attachment[];
  /** "acked" once the server answered: its copy is on the way, if not here. */
  status: ShownSend["status"];
}

/** What a send, and the server's copy of it, draw under: its commandId. */
export const sendKey = (commandId: string) => `cmd:${commandId}`;

/**
 * A prompt's identity on screen. A prompt sent from a client is known by its
 * send, which the client draws before the server's copy exists: keyed alike,
 * the server's copy takes over the very node the client drew, rather than
 * one leaving and another arriving in its place.
 */
export const promptKey = (item: Pick<Item, "id" | "commandId">) =>
  item.commandId ? sendKey(item.commandId) : item.id;

/** A row's identity: its React key, and the id the scroll memory finds it by. */
export const rowKey = (row: Row) => (row.kind === "item" ? promptKey(row.item) : row.id);

/** Whether an attachment goes to the attachment store, as a picture or a PDF
    on the prompt, rather than up as a file the agent is told the path of. One
    still uploading is judged by what it is; an image too heavy to send as one
    is only found out once it has gone up as a file. */
export const toStore = (a: Attachment) =>
  a.artefactId ? false : a.id ? true : a.kind !== "file" || isPdf(a.mediaType);

const sendRowOf = new WeakMap<LocalSend, Row & { kind: "send" }>();

/** The row a send draws as, the same object for the same entry, so the rows
    around a send that has not changed are reused (reuseRows). */
export function sendRow(send: LocalSend): Row & { kind: "send" } {
  let row = sendRowOf.get(send);
  if (!row) {
    const images = send.attachments
      .filter(toStore)
      .map((a) => ({ id: a.id ?? a.key, mediaType: a.mediaType ?? "" }));
    const item: Item = {
      id: sendKey(send.commandId),
      kind: "message",
      role: "user",
      contentKind: "text",
      text: send.text,
      commandId: send.commandId,
      ...(images.length ? { images } : {}),
    };
    row = { kind: "send", id: promptKey(item), item, send };
    sendRowOf.set(send, row);
  }
  return row;
}

function latestPerArtefact(items: Item[]): Item[] {
  const last = new Map<string, Item>();
  for (const it of items) last.set(it.artefactId ?? it.id, it);
  return [...last.values()];
}

export function isSpawn(item: Item) {
  return item.kind === "tool" && item.toolKind === "agent";
}

// Consecutive spawns starting at `i` become one card, anchored to the first.
function spawnBatch(items: Item[], i: number): Item[] {
  let j = i;
  while (j < items.length && isSpawn(items[j])) j++;
  return items.slice(i, j);
}

export function buildRows(items: Item[], turns: Turn[], phase: string, artefacts: readonly Artefact[] = []): Row[] {
  const turnById = new Map(turns.map((t) => [t.id, t]));
  const artefactById = new Map(artefacts.map((a) => [a.id, a]));
  // A turn this projection has never heard of cannot be shown to be over, so
  // it is treated as still running rather than folded away mid-flight.
  const doneTurn = (turnId?: string) =>
    turnId !== undefined ? (turnById.get(turnId)?.done ?? false) : false;

  const visible = items.filter((it) => !isEmptyMessage(it));

  const rows: Row[] = [];
  let i = 0;
  while (i < visible.length) {
    const turnId = visible[i].turnId;

    if (turnId !== undefined && doneTurn(turnId)) {
      // The whole contiguous stretch of this finished turn, folded at once.
      let j = i;
      while (j < visible.length && visible[j].turnId === turnId) j++;
      const segment = visible.slice(i, j);

      // The answer is the turn's last piece of agent text. Tool calls that
      // trail it — work a steer cut short — fold with everything else.
      let answer: Item | undefined;
      let answerAt = segment.length;
      for (let k = segment.length - 1; k >= 0; k--) {
        if (isAgentText(segment[k])) {
          answer = segment[k];
          answerAt = k;
          break;
        }
      }

      // Anchored to its first hidden item, not the turn id: a turn whose
      // items are somehow split by another's folds twice, and two rows must
      // not share a key.
      let hidden: Item[] = [];
      let folds = 0;
      const produced: Item[] = [];
      const decidedAfter: Item[] = [];
      const spawns = segment.filter(isSpawn);
      const flush = () => {
        if (hidden.length > 0)
          rows.push({
            kind: "fold",
            id: `fold:${hidden[0].id}`,
            turn: turnById.get(turnId)!,
            items: hidden,
            continued: folds++ > 0 || undefined,
          });
        hidden = [];
      };
      for (let k = 0; k < segment.length; k++) {
        const it = segment[k];
        if (it === answer) continue;
        if (it.kind === "artefact") {
          produced.push(it);
          continue;
        }
        // A change the agent proposed was the user's decision: what they
        // decided stays in view where the agent asked, splitting the fold,
        // so the reply that follows it reads after it. One raised after the
        // answer stays under it.
        if (it.kind === "card") {
          if (k > answerAt) {
            decidedAfter.push(it);
            continue;
          }
          flush();
          rows.push({ kind: "item", item: it });
          continue;
        }
        // The prompt stays where the reader can see what was asked.
        if (it.kind === "message" && it.role === "user") {
          rows.push({ kind: "item", item: it });
          continue;
        }
        // The agent's task list stays where it wrote it, splitting the fold:
        // it is the turn's outline, not part of the work it outlines.
        if (it.kind === "plan") {
          flush();
          rows.push({ kind: "item", item: it });
          continue;
        }
        // A spawn batch stays out of the fold, splitting it in two if it must.
        if (isSpawn(it)) {
          flush();
          const batch = spawnBatch(segment, k);
          rows.push({ kind: "jobs", id: `jobs:${batch[0].id}`, items: batch });
          k += batch.length - 1;
          continue;
        }
        hidden.push(it);
      }
      flush();
      const shown = latestPerArtefact(produced);
      const inline: Item[] = [];
      const cards: Item[] = [];
      for (const it of shown) (drawsInline(it, artefactById.get(it.artefactId ?? "")) ? inline : cards).push(it);
      if (inline.length > 0) rows.push({ kind: "artefacts", id: `artefacts:${inline[0].id}`, items: inline });
      if (answer) rows.push({ kind: "item", item: answer });
      if (answer && spawns.length > 0)
        rows.push({ kind: "jobs", id: `jobs-recap:${spawns[0].id}`, items: spawns, recap: true });
      for (const it of decidedAfter) rows.push({ kind: "item", item: it });
      if (cards.length > 0) rows.push({ kind: "artefacts", id: `artefacts:${cards[0].id}`, items: cards });
      i = j;
      continue;
    }

    // A turn still running, or items outside any known turn.
    const item = visible[i];
    if (isSpawn(item)) {
      const batch = spawnBatch(visible, i);
      rows.push({ kind: "jobs", id: `jobs:${batch[0].id}`, items: batch });
      i += batch.length;
      continue;
    }
    if (item.kind === "artefact") {
      let j = i;
      while (j < visible.length && visible[j].kind === "artefact" && !doneTurn(visible[j].turnId)) j++;
      rows.push({ kind: "artefacts", id: `artefacts:${item.id}`, items: visible.slice(i, j) });
      i = j;
      continue;
    }
    if (item.kind === "tool") {
      let j = i;
      while (
        j < visible.length &&
        visible[j].kind === "tool" &&
        !isSpawn(visible[j]) &&
        !doneTurn(visible[j].turnId)
      )
        j++;
      const run = visible.slice(i, j);
      // The run is live when nothing follows it and a turn is running: its
      // last call is the work happening now. The row's id is its first call,
      // so the row keeps its identity while the run grows.
      const live = j === visible.length && phase === "turn";
      rows.push({ kind: "run", id: `run:${run[0].id}`, items: run, live });
      i = j;
      continue;
    }
    rows.push({ kind: "item", item });
    i++;
  }
  return rows;
}

function sameItems(a: Item[], b: Item[]) {
  return a.length === b.length && a.every((it, i) => it === b[i]);
}

// Whether two rows under one key would draw the same thing. Items are compared
// by reference: apply.ts copies only the item an event touched, so an item
// that is still the same object is one nothing has happened to.
function sameRow(a: Row, b: Row): boolean {
  switch (a.kind) {
    case "item":
      return b.kind === "item" && a.item === b.item;
    case "run":
      return b.kind === "run" && a.live === b.live && sameItems(a.items, b.items);
    case "fold":
      return (
        b.kind === "fold" &&
        a.turn === b.turn &&
        a.continued === b.continued &&
        sameItems(a.items, b.items)
      );
    case "jobs":
      return b.kind === "jobs" && a.recap === b.recap && sameItems(a.items, b.items);
    case "artefacts":
      return b.kind === a.kind && sameItems(a.items, b.items);
    case "send":
      return b.kind === "send" && a.send === b.send;
  }
}

// buildRows makes every row afresh, so on its own every frame off the wire
// hands the transcript a whole new set of rows and every one of them redraws —
// a streamed token repainting the whole conversation above it. This keeps the
// previous row object wherever the new one would draw the same thing, so only
// the rows that actually changed are new; and when none did, the previous
// array itself comes back.
export function reuseRows(prev: Row[], next: Row[]): Row[] {
  if (prev.length === 0) return next;
  const byKey = new Map(prev.map((r) => [rowKey(r), r]));
  let unchanged = prev.length === next.length;
  const rows = next.map((row, i) => {
    const old = byKey.get(rowKey(row));
    if (old && sameRow(old, row)) {
      if (old !== prev[i]) unchanged = false;
      return old;
    }
    unchanged = false;
    return row;
  });
  return unchanged ? prev : rows;
}

// A row belongs to the turn its last item came from: that is the turn whose
// changed-files card, if it has one, comes next.
export function rowTurnID(row: Row): string | undefined {
  if (row.kind === "item") return row.item.turnId;
  if (row.kind === "fold") return row.turn.id;
  if (row.kind === "send") return undefined;
  return row.items[row.items.length - 1]?.turnId;
}

// A settled run reads as a sentence: "Ran 2 commands and made 3 edits". Kinds
// group under the verb that fits them, clauses and kinds in the order below.
// These count calls, not files: one call can touch several paths and five calls
// can touch one, so "Edited 3 files" would be a claim this cannot make — hence
// "made 3 edits". The Changes panel is where the honest per-file count lives.
const count = (one: string, many: string) => (n: number) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

const SUMMARY: { verb: string; kinds: { kind: string; phrase: (n: number) => string }[] }[] = [
  {
    verb: "ran",
    kinds: [
      { kind: "execute", phrase: count("command", "commands") },
      { kind: "search", phrase: count("search", "searches") },
    ],
  },
  {
    verb: "made",
    kinds: [
      { kind: "read", phrase: count("read", "reads") },
      { kind: "edit", phrase: count("edit", "edits") },
      { kind: "delete", phrase: count("delete", "deletes") },
      { kind: "move", phrase: count("move", "moves") },
      { kind: "fetch", phrase: count("fetch", "fetches") },
      { kind: "other", phrase: count("other call", "other calls") },
    ],
  },
  { verb: "thought", kinds: [{ kind: "think", phrase: times }] },
  { verb: "started", kinds: [{ kind: "agent", phrase: count("agent", "agents") }] },
];
const KNOWN = new Set(SUMMARY.flatMap((c) => c.kinds.map((k) => k.kind)));

// "a", "a and b", "a, b and c".
function list(parts: string[]): string {
  return parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

export function summarise(items: Item[]): string {
  const counts = new Map<string, number>();
  for (const it of items) {
    if (it.kind !== "tool") continue;
    const kind = it.toolKind && KNOWN.has(it.toolKind) ? it.toolKind : "other";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const clauses = SUMMARY.flatMap(({ verb, kinds }) => {
    const parts = kinds.filter((k) => counts.has(k.kind)).map((k) => k.phrase(counts.get(k.kind)!));
    if (parts.length === 0) return [];
    return [`${verb} ${list(parts)}`];
  });
  const sentence = list(clauses);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

// "Worked for 34s", measured by the event log's own clock. A turn without
// timestamps — recorded before they existed — is still a fold, just unmeasured.
export function foldLabel(turn: Turn): string {
  const verb =
    turn.stopReason === "cancelled" ? "Stopped" : turn.stopReason === "error" ? "Failed" : "Worked";
  if (turn.startedAt === undefined || turn.finishedAt === undefined || turn.finishedAt < turn.startedAt)
    return verb;
  return `${verb} ${verb === "Worked" ? "for" : "after"} ${formatDuration(turn.finishedAt - turn.startedAt)}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
