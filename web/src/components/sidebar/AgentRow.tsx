import { BotIcon } from "lucide-react";
import { memo } from "react";

import { HarnessBadge } from "~/components/HarnessBadge";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "~/components/ui/context-menu";
import { fmtAgo } from "~/lib/format";
import type { AgentTab } from "~/lib/agentNav";
import { cn } from "~/lib/utils";
import type { Agent, ThreadMeta } from "~/protocol";
import { rowStatus, wantsYou } from "~/threadStatus";
import { useNow } from "~/useNow";

import { DragHandle, PinControl } from "./RowControls";
import type { RowDrag } from "./SortableRows";

/** What the row's menu asks App to do with an agent's thread. */
export type AgentAction = "restart" | "newThread";

/**
 * One agent in the sidebar. Tapping it goes to its live thread, the thing it
 * is for; with no thread, to its page. It pins and moves the way a thread row
 * does, so it can sit among the pinned threads, but it has no X: an agent is
 * archived from its page. The long-press menu has the rest.
 *
 * Memoised like ThreadRow, for the same reason: App re-renders on every frame.
 */
export const AgentRow = memo(function AgentRow({
  agent,
  thread,
  active,
  reading,
  childNeedsYou = false,
  childBusy = false,
  reordering,
  drag,
  accentOf,
  onOpen,
  onOpenAgent,
  onAction,
  onSetPinned,
}: {
  agent: Agent;
  /** The agent's live thread, as the list has it; absent with none. */
  thread: ThreadMeta | undefined;
  /** The agent is on screen: its page, its thread, or what that thread delegated. */
  active: boolean;
  /** Active and in front of the user, not behind a phone's drawer: nothing
      here is news. */
  reading: boolean;
  /** Something the agent's thread delegated is waiting on the user. */
  childNeedsYou?: boolean;
  /** Something the agent's thread delegated is still working. */
  childBusy?: boolean;
  /** Reorder mode: a grip instead of the pin, and a tap that opens nothing. */
  reordering: boolean;
  /** How the row is dragged; absent while the list is held still. */
  drag: RowDrag | undefined;
  accentOf: (harness: string) => string | undefined;
  onOpen: (agent: Agent) => void;
  onOpenAgent: (agentId: string, tab?: AgentTab) => void;
  onAction: (agent: Agent, action: AgentAction) => void;
  onSetPinned: (agentId: string, pinned: boolean) => void;
}) {
  const now = useNow();
  const live = !!agent.threadId;
  const status = thread ? rowStatus(thread) : "quiet";
  // An approval or question pending, a question asked in prose, or a failure
  // nobody has read: the agent waits on you, whatever its children do.
  const pending = (!!thread && wantsYou(thread)) || childNeedsYou;
  // A turn that ended with delegated work still out is not done: it spins
  // the same as one still running, unless it has something to say.
  const busy = status === "busy" || (childBusy && status !== "new" && status !== "failed");
  // Done, or something to read, since you last looked: the name steps up, as
  // a thread row's title does. Only waiting on you earns the badge.
  const fresh = !reading && !busy && (status === "new" || status === "unread");
  // Quiet unless it wants something, is working, or has news, like a read
  // thread's row.
  const recede = !active && !pending && !busy && !fresh;
  return (
    <div className="mb-0.5">
      <ContextMenu modal={false}>
        {/* In reorder mode the long-press belongs to the grip, as on a
            thread's row. */}
        <ContextMenuTrigger asChild disabled={reordering}>
          <div
            className={cn(
              "group relative min-w-0 rounded-lg transition-colors",
              active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
              recede && "opacity-60 hover:opacity-100 focus-within:opacity-100",
            )}
          >
            <button
              type="button"
              onClick={reordering ? undefined : () => onOpen(agent)}
              // A mouse or pen drags the row itself; a finger only by the grip.
              onPointerDown={drag && ((e) => drag.onRowPointerDown(e, agent.id))}
              aria-current={active ? "true" : undefined}
              aria-label={`Agent ${agent.name}${pending ? ", needs you" : ""}`}
              className={cn(
                "focus-visible:ring-ring block w-full min-w-0 cursor-pointer rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2",
                reordering && "cursor-default pl-11",
              )}
            >
              {/* The pin is the only corner control, in the X's slot, so the
                  line yields one control-width wherever it shows: always on
                  a wide touch screen, on hover with a mouse. */}
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  !reordering && "not-mouse:md:pr-8 md:mouse:group-hover:pr-8 md:mouse:group-focus-within:pr-8",
                )}
              >
                <BotIcon aria-hidden className="text-primary size-3.5 shrink-0" />
                <span className={cn("min-w-0 truncate text-[13px]", (pending || fresh) && !reading && "font-semibold")}>
                  {agent.name}
                </span>
                {thread && (
                  <span
                    className={cn(
                      "text-muted-foreground ml-auto shrink-0 font-mono text-[10px]",
                      !reordering &&
                        "transition-opacity not-mouse:md:opacity-0 md:mouse:group-hover:opacity-0 md:mouse:group-focus-within:opacity-0",
                    )}
                  >
                    {fmtAgo(thread.updatedAt, now)}
                  </span>
                )}
              </span>
              <span className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1 font-mono text-[10px]">
                <span className="min-w-0 truncate">
                  {live ? `r${agent.promptRev} · epoch ${agent.epoch}` : "no thread"}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1.5">
                  {pending && (
                    <span className="bg-attention rounded-full px-1.5 font-sans text-[10px] leading-[15px] font-semibold text-[#201400]">
                      needs you
                    </span>
                  )}
                  <span className="relative flex">
                    <HarnessBadge harness={agent.harness} accent={accentOf(agent.harness)} className="size-3.5" />
                    {busy && (
                      <span
                        role="status"
                        aria-label="Working"
                        className="border-muted-foreground/25 border-t-muted-foreground pointer-events-none absolute -inset-[3px] animate-spin rounded-full border-[1.5px] [animation-duration:1.6s] motion-reduce:animate-none"
                      />
                    )}
                  </span>
                </span>
              </span>
            </button>
            {reordering ? (
              <DragHandle label={`agent ${agent.name}`} id={agent.id} drag={drag} />
            ) : (
              // In the X's slot on a thread's row, over the logo's column.
              <PinControl
                label={`agent ${agent.name}`}
                pinned={!!agent.pinned}
                onToggle={() => onSetPinned(agent.id, !agent.pinned)}
                className="right-px"
              />
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-48">
          {live && (
            <>
              <ContextMenuItem onSelect={() => onOpen(agent)}>
                <BotIcon />
                Open thread
              </ContextMenuItem>
            </>
          )}
          <ContextMenuItem onSelect={() => onSetPinned(agent.id, !agent.pinned)}>
            {agent.pinned ? "Unpin" : "Pin"}
          </ContextMenuItem>
          <MenuSeparator />
          <div className="text-muted-foreground truncate px-2 py-1 text-[11px] font-medium">{agent.name}</div>
          <MenuLink label="Prompt" hint={`r${agent.promptRev}`} onSelect={() => onOpenAgent(agent.id, "prompt")} />
          <MenuLink label="Compaction" hint={`c${agent.compactRev}`} onSelect={() => onOpenAgent(agent.id, "compact")} />
          <MenuLink
            label="Log"
            hint={agent.epoch > 0 ? `${agent.epoch} compaction${agent.epoch === 1 ? "" : "s"}` : undefined}
            onSelect={() => onOpenAgent(agent.id, "log")}
          />
          <MenuLink label="Settings" onSelect={() => onOpenAgent(agent.id, "settings")} />
          <MenuSeparator />
          {live && (
            <MenuLink label="Restart thread" hint="Keeps the transcript" onSelect={() => onAction(agent, "restart")} />
          )}
          <MenuLink
            label={live ? "New thread…" : "Start thread…"}
            hint={live ? "Archives this one" : undefined}
            onSelect={() => onAction(agent, "newThread")}
          />
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
});

function MenuLink({ label, hint, onSelect }: { label: string; hint?: string; onSelect: () => void }) {
  return (
    <ContextMenuItem onSelect={onSelect}>
      <span className="flex-1">{label}</span>
      {hint && <span className="text-muted-foreground font-mono text-[11px]">{hint}</span>}
    </ContextMenuItem>
  );
}

// The context menu has no separator of its own; this is the dropdown's.
function MenuSeparator() {
  return <div role="separator" className="bg-border -mx-1 my-1 h-px" />;
}
