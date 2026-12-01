import type { CSSProperties, ReactNode } from "react";

import { useSends, type Outbox } from "~/app/outbox";
import type { Artefact } from "~/lib/artefacts";
import { cn } from "~/lib/utils";
import { sendRow, type LocalSend } from "~/rows";

import { UserMessage } from "./UserMessage";

const NO_ARTEFACTS: Artefact[] = [];

// Where the composer sits once the thread is open: none is drawn while it
// attaches, so the bubbles keep the height it will take.
const ATTACHING_RESERVE = "calc(var(--composer-h, 9rem) + 1.5rem)";

/**
 * Prompts this client sent, for a view with no transcript to draw them yet: as
 * the user's bubbles, at the foot of the column, as the transcript would.
 */
export function SentPrompts({
  sends,
  threadId,
  className,
  style,
}: {
  sends: readonly LocalSend[];
  threadId: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div
      className={cn("mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-3.5 px-4 md:px-5", className)}
      style={style}
    >
      {sends.map((s) => (
        <UserMessage key={s.commandId} item={sendRow(s).item} threadId={threadId} artefacts={NO_ARTEFACTS} sent={s} />
      ))}
    </div>
  );
}

/**
 * While a thread attaches: what this client sent it and the server has not
 * shown back yet, else `fallback`. A new thread's first message is drawn by
 * the draft until the thread exists, then here until the thread's own view
 * takes it over, so there is no round trip without it. Its own component so
 * an outbox change rerenders this rather than the app.
 */
export function AttachingSends({
  outbox,
  threadId,
  fallback,
}: {
  outbox: Outbox;
  threadId: string | null;
  fallback: ReactNode;
}) {
  const sends = useSends(outbox, threadId);
  if (!threadId || sends.length === 0) return fallback;
  return (
    <div aria-busy="true" className="flex min-h-0 flex-1 flex-col">
      <SentPrompts sends={sends} threadId={threadId} style={{ paddingBottom: ATTACHING_RESERVE }} />
    </div>
  );
}
