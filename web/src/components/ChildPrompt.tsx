import { ChevronRightIcon, MessagesSquareIcon } from "lucide-react";
import type { Ref } from "react";

import type { PromptHandle } from "~/components/transcript/promptFocus";
import type { ChildPrompt as Prompt } from "~/lib/childPrompts";

import { ElicitationPrompt } from "./ElicitationPrompt";
import { PermissionPrompt } from "./PermissionPrompt";

/**
 * A delegated thread's approval or question, answered from the parent. The
 * same card the child shows for it, headed by which child asks and a way into
 * it, for when the request needs the child's context to answer.
 *
 * Its own chunk: it shows only while a child waits on the user, which most
 * threads never see.
 */
export default function ChildPrompt({
  prompt,
  position,
  onOpen,
  onResolvePermission,
  onResolveElicitation,
  ref,
}: {
  prompt: Prompt;
  /** "1 of 2" while more than one child waits. */
  position?: string;
  onOpen: (id: string) => void;
  onResolvePermission: (prompt: Prompt, outcome: string, optionId: string) => void;
  onResolveElicitation: (prompt: Prompt, action: string, value: unknown) => void;
  /** Focuses the card, for the jobs strip going to the child that asks. */
  ref?: Ref<PromptHandle>;
}) {
  const source = <Source prompt={prompt} position={position} onOpen={onOpen} />;
  if (prompt.kind === "permission") {
    return (
      <PermissionPrompt
        ref={ref}
        request={prompt.request}
        source={source}
        onResolve={(outcome, optionId) => onResolvePermission(prompt, outcome, optionId)}
      />
    );
  }
  return (
    <ElicitationPrompt
      ref={ref}
      threadId={prompt.child.id}
      request={prompt.request}
      source={source}
      onResolve={(action, value) => onResolveElicitation(prompt, action, value)}
    />
  );
}

function Source({ prompt, position, onOpen }: { prompt: Prompt; position?: string; onOpen: (id: string) => void }) {
  const title = prompt.child.title || "Untitled";
  return (
    <div className="text-muted-foreground mb-2.5 flex min-w-0 items-center gap-2 border-b pb-2.5 text-[12px]">
      <span className="shrink-0">Delegated thread</span>
      <button
        type="button"
        onClick={() => onOpen(prompt.child.id)}
        aria-label={`Open thread ${title}`}
        className="text-foreground hover:bg-accent/60 focus-visible:ring-ring inline-flex min-h-8 min-w-0 cursor-pointer items-center gap-1 rounded-full border px-2 outline-none focus-visible:ring-2"
      >
        <MessagesSquareIcon aria-hidden className="size-3 shrink-0 opacity-70" />
        <span className="min-w-0 truncate">{title}</span>
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 opacity-70" />
      </button>
      {position && <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums">{position}</span>}
    </div>
  );
}
