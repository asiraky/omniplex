import {
  AlarmClockIcon,
  BotIcon,
  ChevronDownIcon,
  ClockIcon,
  CornerDownLeftIcon,
  CornerLeftUpIcon,
  MessagesSquareIcon,
  RotateCwIcon,
  type LucideIcon,
} from "lucide-react";
import { useContext, useMemo, useRef, type ReactNode } from "react";

import { SPEAK_ROOT_ATTR } from "~/lib/speechAttrs";
import { OpenThreadContext, splitMentions } from "~/lib/threadMentions";
import { cn } from "~/lib/utils";
import type { Item, Origin, PromptThread, TurnRecovery } from "~/protocol";

import { PromptImages } from "./Attachments";
import { FIND_TEXT_ATTR, useRevealOpen } from "./findReveal";
import { MessageMeta } from "./MessageMeta";
import { ThreadPill } from "./ThreadPill";
import { ThreadTreeContext } from "./workLine";

// A prompt Omniplex sent into the thread, rather than one the reader typed: a
// delegated thread reporting back, a turn picked back up, a schedule firing.
// Drawing it as the reader's own bubble would put words in their mouth, and a
// delegated thread's report can run to 16 KB, so it is one quiet line saying
// what started the turn, with the text a tap away. The harness got all of it;
// only the drawing is short.

/** Why the server wrote a turn's prompt to pick work back up. */
export type Recovered = NonNullable<TurnRecovery["cause"]> | "limit";

// Only "restart" may say the server restarted: the same prompt goes out when
// a human continues a turn that simply failed.
const RECOVERED_NOTE: Record<Recovered, string> = {
  restart: "Server restarted — the agent was asked to pick the work back up",
  thread_restart: "Thread restarted — the agent was asked to pick the work back up",
  limit: "Usage limit reset — the agent was asked to pick the work back up",
  continue: "Asked the agent to pick the work back up",
};

/** What the row says started the turn, and its icon. */
function describe(origin: Origin | undefined, recovered: Recovered | undefined, threads: number) {
  if (recovered) return { label: RECOVERED_NOTE[recovered], Icon: RotateCwIcon };
  switch (origin) {
    case "child_result":
      return {
        label: threads === 1 ? "Delegated thread reported back" : "Delegated threads reported back",
        Icon: MessagesSquareIcon,
      };
    case "scheduled":
      return { label: "Scheduled prompt", Icon: ClockIcon };
    case "task":
      return { label: "Background task reported back", Icon: CornerDownLeftIcon };
    case "wakeup":
      return { label: "The agent started a turn on its own", Icon: AlarmClockIcon };
    case "recovery":
      return { label: "The agent was asked to pick the work back up", Icon: RotateCwIcon };
    // Only a queued one: in the transcript a kickoff reads in full.
    case "kickoff":
      return { label: "From the thread that delegated this one", Icon: CornerLeftUpIcon };
    default:
      return { label: "Sent by Omniplex", Icon: BotIcon };
  }
}

/** A delegated thread's status, in the words the transcript uses. */
function threadStatusWord(status: string): string {
  return status === "completed" ? "finished" : status;
}

const statusTone = (status: string) =>
  status === "failed"
    ? "text-destructive"
    : status === "needs approval" || status === "needs answer"
      ? "text-attention-foreground"
      : undefined;

/** A system prompt's whole text, as the user bubble draws one: as written,
    thread links as pills that open them. */
function PromptText({ text, className }: { text: string; className?: string }) {
  const { parts, mentions } = useMemo(() => splitMentions(text), [text]);
  return (
    <div {...{ [FIND_TEXT_ATTR]: "" }} className={cn("min-w-0 break-words whitespace-pre-wrap", className)}>
      {parts.map((p, i) => (p.kind === "text" ? p.text : <ThreadPill key={i} mention={p} className="mx-0.5" />))}
      {mentions.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 whitespace-normal">
          {mentions.map((m, i) => (
            <ThreadPill key={`${m.id}:${i}`} mention={m} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The row for a prompt Omniplex sent: a child_result, a recovery, a schedule,
 * a background task, or a turn the agent started itself. `recovered` is set
 * for a turn that picks interrupted work back up, which a human's "continue"
 * is too, and names the cause.
 */
export function SystemPrompt({
  item,
  threadId,
  recovered,
}: {
  item: Item;
  threadId: string;
  recovered?: Recovered;
}) {
  // Opens itself when find in thread jumps to a match in the hidden text.
  const [open, setOpen] = useRevealOpen((id) => id === item.id);
  const threads = item.origin === "child_result" && !recovered ? (item.threads ?? []) : [];
  const { label, Icon } = describe(item.origin, recovered, threads.length);
  const text = item.text ?? "";

  return (
    <div data-item-id={item.id} className="fade-in flex justify-center">
      <div
        className={cn(
          "text-muted-foreground flex max-w-full min-w-0 flex-col rounded-lg border px-3 py-1 text-[12px]",
          open && "w-full",
        )}
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="hover:text-foreground focus-visible:ring-ring flex min-h-6 items-start gap-1.5 rounded-sm py-0.5 text-left transition-colors outline-none focus-visible:ring-2 pointer-coarse:min-h-9 pointer-coarse:items-center"
        >
          <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{label}</span>
          <ChevronDownIcon
            aria-hidden
            className={cn("mt-px size-3.5 shrink-0 transition-transform", !open && "-rotate-90")}
          />
        </button>
        {threads.length > 0 && (
          <ul className="flex min-w-0 flex-col pb-0.5">
            {threads.map((t) => (
              <ThreadLine key={t.id} thread={t} />
            ))}
          </ul>
        )}
        {open && (
          <div className="my-1.5 flex flex-col gap-2 border-t pt-2">
            {/* A schedule's pictures went to the harness with its words. */}
            {item.images && item.images.length > 0 && <PromptImages threadId={threadId} images={item.images} />}
            {text && <PromptText text={text} className="text-foreground text-[13px] leading-relaxed" />}
          </div>
        )}
      </div>
    </div>
  );
}

// One delegated thread a wake reports on: its title, opening it, and how it
// stands. On a phone the title gives way first, never the status. A delegated
// thread is always in its parent's project, so naming the project would only
// repeat the one the reader is in.
function ThreadLine({ thread: t }: { thread: PromptThread }) {
  const open = useContext(OpenThreadContext);
  const tree = useContext(ThreadTreeContext);
  const title = t.title || tree?.byId.get(t.id)?.title || "Untitled";
  const name = <span className="text-foreground">{title}</span>;
  return (
    <li className="flex min-h-6 min-w-0 items-center gap-1 pl-5 pointer-coarse:min-h-9">
      {open ? (
        <button
          type="button"
          onClick={() => open(t.id)}
          aria-label={`Open thread ${title}`}
          className="focus-visible:ring-ring min-w-0 truncate rounded-sm text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2 pointer-coarse:min-h-9"
        >
          {name}
        </button>
      ) : (
        <span className="min-w-0 truncate">{name}</span>
      )}
      <span className={cn("shrink-0", statusTone(t.status))}>· {threadStatusWord(t.status)}</span>
    </li>
  );
}

/**
 * A delegated thread's opening message, the brief its parent wrote: read in
 * full, as the thread's task, but marked as the parent's rather than drawn as
 * the reader's bubble, with the way back to the parent. An agent's automatic
 * first message is a kickoff too, with no parent to name.
 */
export function KickoffMessage({ item, threadId }: { item: Item; threadId: string }) {
  const tree = useContext(ThreadTreeContext);
  const openThread = useContext(OpenThreadContext);
  const parentId = tree?.byId.get(threadId)?.parentId;
  const parent = parentId && parentId !== threadId ? tree?.byId.get(parentId) : undefined;
  const bodyRef = useRef<HTMLDivElement>(null);
  const parentTitle = parent?.title || "Untitled";

  const Icon = parentId ? CornerLeftUpIcon : BotIcon;
  const words = parent ? (
    <>
      From <span className="font-medium">{parentTitle}</span>
    </>
  ) : parentId ? (
    "From the thread that delegated this one"
  ) : (
    "Sent automatically"
  );
  const from: ReactNode =
    parent && openThread ? (
      <button
        type="button"
        onClick={() => openThread(parent.id)}
        aria-label={`Open thread ${parentTitle}`}
        className="hover:text-foreground focus-visible:ring-ring flex min-h-6 max-w-full min-w-0 items-center gap-1 rounded-sm text-left outline-none focus-visible:ring-2 pointer-coarse:min-h-9"
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{words}</span>
      </button>
    ) : (
      <span className="flex min-h-6 min-w-0 items-center gap-1">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{words}</span>
      </span>
    );

  return (
    <div data-item-id={item.id} className="group fade-in flex flex-col gap-1">
      <div className="flex min-w-0 flex-col gap-1 rounded-lg border px-3.5 py-2">
        <div className="text-muted-foreground flex min-w-0 text-[12px]">{from}</div>
        <div ref={bodyRef} {...{ [SPEAK_ROOT_ATTR]: "" }}>
          <PromptText text={item.text ?? ""} className="text-[14px] leading-relaxed" />
        </div>
      </div>
      <MessageMeta item={item} speakRef={bodyRef} rawMarkdown />
    </div>
  );
}
