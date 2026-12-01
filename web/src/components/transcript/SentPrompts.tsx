import type { ReactNode } from "react";

import { useSends, type Outbox } from "~/app/outbox";
import type { Artefact } from "~/lib/artefacts";
import { cn } from "~/lib/utils";
import { sendRow, type LocalSend } from "~/rows";

import { UserMessage } from "./UserMessage";

const NO_ARTEFACTS: Artefact[] = [];

/**
 * Prompts this client sent, for a view with no transcript to draw them yet: as
 * the user's bubbles, in the transcript's column. Where in it is the caller's.
 */
export function SentPrompts({
  sends,
  threadId,
  className,
}: {
  sends: readonly LocalSend[];
  threadId: string;
  className?: string;
}) {
  return (
    <div className={cn("mx-auto flex w-full max-w-3xl flex-1 flex-col gap-3.5 px-4 md:px-5", className)}>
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
 * takes it over, so there is no round trip without it. At the top, where the
 * thread's transcript will draw it, so that hand-over moves nothing. Its own
 * component so an outbox change rerenders this rather than the app.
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
      <SentPrompts sends={sends} threadId={threadId} className="pt-6" />
    </div>
  );
}
