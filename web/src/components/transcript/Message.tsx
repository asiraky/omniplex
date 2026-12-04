import { useRef } from "react";

import { Markdown } from "~/components/Markdown";
import type { Artefact } from "~/lib/artefacts";
import { SPEAK_ROOT_ATTR } from "~/lib/speechAttrs";
import { cn } from "~/lib/utils";
import type { Item, TurnRecovery } from "~/protocol";
import type { LocalSend } from "~/rows";
import { useSmoothText } from "~/useSmoothText";

import type { OpenArtefact } from "./Attachments";
import { FIND_TEXT_ATTR } from "./findReveal";
import { MessageMeta } from "./MessageMeta";
import { UserMessage } from "./UserMessage";

/** Why the server wrote a turn's prompt: what the note in its place says. */
export type Recovered = NonNullable<TurnRecovery["cause"]> | "limit";

// What the note standing in for a server-written prompt says. Only "restart"
// may say the server restarted.
const RECOVERED_NOTE: Record<Recovered, string> = {
  restart: "Server restarted — the agent was asked to pick the work back up",
  thread_restart: "Thread restarted — the agent was asked to pick the work back up",
  limit: "Usage limit reset — the agent was asked to pick the work back up",
  continue: "Asked the agent to pick the work back up",
};

export function Message({
  item,
  threadId,
  streaming,
  recovered,
  artefacts,
  onOpenArtefact,
  sent,
}: {
  item: Item;
  threadId: string;
  streaming: boolean;
  recovered?: Recovered;
  artefacts: Artefact[];
  onOpenArtefact?: OpenArtefact;
  /** A prompt this client sent, drawn before the server's copy exists. */
  sent?: LocalSend;
}) {
  // Paced reveal, so a harness that delivers a line at a time still reads as
  // continuous output. Inactive messages render whole.
  const text = useSmoothText(item.text ?? "", streaming);
  // What the play button reads, and what a selection has to reach into to
  // become "play selection" or "reply to selection".
  const speakRef = useRef<HTMLDivElement>(null);

  // The prompt that picks interrupted work back up was written by the server,
  // not by the person reading this. Showing it as their own message would be a
  // lie; so would saying the server restarted when it did not — the same
  // prompt goes out when a human continues a turn that simply failed.
  if (recovered && item.role === "user") {
    return (
      <div data-item-id={item.id} className="fade-in flex justify-center">
        <div className="text-muted-foreground rounded-full border px-3 py-1 text-[12px]">
          {RECOVERED_NOTE[recovered]}
        </div>
      </div>
    );
  }

  if (item.role === "user") {
    return (
      <UserMessage
        item={item}
        threadId={threadId}
        artefacts={artefacts}
        onOpenArtefact={onOpenArtefact}
        sent={sent}
      />
    );
  }

  if (item.contentKind === "thought") {
    return (
      <Markdown
        text={text}
        className="fade-in text-thought border-l-2 pl-3 text-[13px] leading-relaxed break-words italic"
      />
    );
  }

  return (
    <div data-item-id={item.id} className="group flex flex-col gap-2">
      <div ref={speakRef} {...{ [SPEAK_ROOT_ATTR]: "", [FIND_TEXT_ATTR]: "" }} className="min-w-0">
        <Markdown
          text={text}
          className={cn(
            "fade-in text-[14px] leading-relaxed break-words",
            // The caret belongs at the end of the prose, not below it, so it
            // hangs off the last block rather than the message container.
            streaming && "caret-block",
          )}
        />
      </div>
      {/* The footer arrives with the message's end: while streaming, the time
          would claim an arrival that has not happened yet. */}
      {!streaming && <MessageMeta item={item} speakRef={speakRef} replyable />}
    </div>
  );
}
