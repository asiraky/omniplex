import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { parseAttachedFiles, type Artefact } from "~/lib/artefacts";
import { SPEAK_ROOT_ATTR } from "~/lib/speechAttrs";
import { splitMentions } from "~/lib/threadMentions";
import { cn } from "~/lib/utils";
import type { Item } from "~/protocol";
import { promptKey, type LocalSend } from "~/rows";

import { PromptFiles, PromptImages, type OpenArtefact } from "./Attachments";
import { sentAttachments } from "./sentAttachments";
import { FIND_TEXT_ATTR, useRevealOpen } from "./findReveal";
import { MessageMeta } from "./MessageMeta";
import { ThreadPill } from "./ThreadPill";

// A user message longer than this many lines collapses behind a fade until the
// reader opens it. The clamp is a real height, not a character count: a single
// long wrapped paste collapses just as a hundred hard breaks would, and a short
// message is judged by how tall it actually renders — so nothing that already
// fits ever grows a button.
const MAX_COLLAPSED_USER_MESSAGE_LINES = 12;
// The fade eats the last line or so, enough to read as "there's more" without
// swallowing a whole line of text.
const COLLAPSED_USER_MESSAGE_FADE = "1.75rem";
const COLLAPSED_USER_MESSAGE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE}), transparent)`;

// Sends some view has drawn while only this client had them. A new thread's
// first message is drawn by the draft, then the attaching view, then the
// thread's transcript: three trees, so three nodes. Each one after the first
// takes the bubble over where it already is, so it skips the fade-in that
// would blink it out and slide it up again. Within one transcript the server's
// copy takes the send's node over and never mounts, and the entry is dropped
// once it does.
const drawnSends = new Set<string>();

// The user's own prompt, which — unlike everything else in the transcript — can
// be an arbitrarily large paste. Left alone it renders at full height forever
// and buries the conversation under the reader's own text, so past the clamp we
// hide the overflow behind a soft fade and a toggle. The fade is a CSS mask, not
// an overlay: it needs no knowledge of the bubble's colour, so it works in both
// themes for free. Expanded state is per-message and never persisted —
// reopening the thread starts collapsed again.
//
// `sent` is the send this prompt is while it is only this client's: drawn
// from the outbox until the server's copy, keyed the same, takes the node
// over. Until then it is nothing to act on, so its footer only says it is on
// its way.
export function UserMessage({
  item,
  threadId,
  artefacts,
  onOpenArtefact,
  sent,
}: {
  item: Item;
  threadId: string;
  artefacts: Artefact[];
  onOpenArtefact?: OpenArtefact;
  sent?: LocalSend;
}) {
  // The threads it names come back out of the text as pills: the ones the
  // composer appended under the bubble, any among the words in place.
  const { text, files: written, parts, mentions } = useMemo(() => {
    const attached = parseAttachedFiles(item.text ?? "");
    return { ...attached, ...splitMentions(attached.text) };
  }, [item.text]);
  const local = useMemo(() => (sent ? sentAttachments(sent.attachments) : undefined), [sent]);
  const files = local?.files ?? written;
  const shown = parts.length > 0;
  // Unclamped when find in thread jumps here, or the match could sit under
  // the fade.
  const [expanded, setExpanded] = useRevealOpen((id) => id === item.id);
  const [overflowing, setOverflowing] = useState(false);
  const key = promptKey(item);
  // Read once, at mount: whether this bubble was on screen before this node was.
  const [takenOver] = useState(() => drawnSends.has(key));
  useEffect(() => {
    if (sent) drawnSends.add(key);
    else drawnSends.delete(key);
  }, [key, sent]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Measure the overflow rather than counting characters: the same text is a
  // very different height depending on how it wraps. The clamp is applied
  // whenever the bubble isn't expanded (see `clamped` below), so while
  // collapsed a scrollHeight past the clamp is the real signal there's more.
  // Measuring against the clamped element is what makes this work — measure an
  // unconstrained element and its scrollHeight and clientHeight always agree,
  // so nothing would ever look overflowing. Skip the measure while expanded:
  // the clamp is off, the two heights agree, and re-measuring would only
  // wrongly clear the toggle.
  useLayoutEffect(() => {
    if (expanded) return;
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollHeight - el.clientHeight > 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);

  // Clamp whenever not expanded — including before the first measurement — so
  // the measurement above runs against a constrained element. A short message
  // is shorter than the clamp, so the cap does nothing visible to it; only a
  // message that actually overflows gets the fade and the toggle.
  const clamped = !expanded;

  const toggle = () => {
    // Collapsing can leave the bubble's top scrolled off above the viewport;
    // bring it back so the transcript doesn't land somewhere random.
    if (expanded)
      requestAnimationFrame(() => wrapRef.current?.scrollIntoView({ block: "nearest" }));
    setExpanded((v) => !v);
  };

  return (
    <div
      ref={wrapRef}
      data-msg-id={key}
      data-item-id={item.id}
      className={cn("group flex flex-col items-end", !takenOver && "fade-in")}
    >
      {item.images && item.images.length > 0 && (
        <PromptImages threadId={threadId} images={item.images} previews={local?.previews} />
      )}
      {files.length > 0 && (
        <PromptFiles files={files} artefacts={artefacts} onOpen={local ? undefined : onOpenArtefact} />
      )}
      {/* An attachment-only message has no bubble to draw: an empty one reads
          as a message that failed to arrive. */}
      {(shown || (!item.images?.length && files.length === 0 && mentions.length === 0)) && (
        <div
          ref={bodyRef}
          {...{ [SPEAK_ROOT_ATTR]: "", [FIND_TEXT_ATTR]: "" }}
          style={
            clamped
              ? {
                  maxHeight: `${MAX_COLLAPSED_USER_MESSAGE_LINES}lh`,
                  ...(overflowing && {
                    WebkitMaskImage: COLLAPSED_USER_MESSAGE_MASK,
                    maskImage: COLLAPSED_USER_MESSAGE_MASK,
                  }),
                }
              : undefined
          }
          className={cn(
            "bg-user-bubble text-user-bubble-foreground max-w-[85%] rounded-2xl rounded-br-md px-3.5 py-2 text-[14px] leading-relaxed break-words whitespace-pre-wrap",
            clamped && "overflow-hidden",
          )}
        >
          {parts.map((p, i) =>
            p.kind === "text" ? p.text : <ThreadPill key={i} mention={p} className="mx-0.5 border-current/25" />,
          )}
        </div>
      )}
      {mentions.length > 0 && (
        <div className="mt-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {mentions.map((m, i) => (
            <ThreadPill key={`${m.id}:${i}`} mention={m} className="bg-card text-foreground" />
          ))}
        </div>
      )}
      {overflowing && (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mt-1 rounded-sm px-1 text-[12px] transition-colors outline-none focus-visible:ring-2"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
      {/* Read-aloud reads the bubble; an attachment-only message has none. */}
      {sent ? <Sending acked={sent.status === "acked"} shown={takenOver} /> : <MessageMeta item={item} speakRef={shown ? bodyRef : undefined} rawMarkdown editable />}
    </div>
  );
}

// In the footer's place, at its height, so the server's copy swapping the
// real footer in moves nothing. Only shows once a send is slow enough to
// wonder about: on a quick link the footer is in before it would. Once the
// server has said it has the send, it is sent, though its copy is not in yet.
// `shown`: another view already drew it, so it is up at once.
export function Sending({ acked = false, shown = false }: { acked?: boolean; shown?: boolean }) {
  return (
    <div className="text-muted-foreground flex items-center gap-1.5 text-[13px]">
      <span className={cn("px-1 py-0.5", !shown && "[animation:fadeIn_0.18s_ease-out_0.8s_both]")}>
        {acked ? "Sent" : "Sending…"}
      </span>
    </div>
  );
}
