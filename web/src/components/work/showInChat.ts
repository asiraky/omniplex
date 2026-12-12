import { chatJump } from "~/components/transcript/chatJump";
import { delegatedId } from "~/components/transcript/workLine";
import type { ThreadMatch } from "~/lib/threadFind";
import { toast } from "~/lib/toast";
import { jobPath, type WorkNode } from "~/lib/work";
import type { ThreadState } from "~/protocol";

// "Show in chat": the transcript row that started a piece of work. Loaded by
// ShowInChat.tsx once the page is idle.

/**
 * The row that started `node`, when the loaded window holds it. A subagent's
 * own jobs have no row but the subagent's, so the outermost call wins.
 */
export function originIn(state: ThreadState, node: Pick<WorkNode, "kind" | "id">): ThreadMatch | undefined {
  // Loaded, so its place in the whole timeline is not needed: anything at or
  // past the window's start.
  const at = (id: string): ThreadMatch => ({ id, index: state.itemsBefore ?? 0 });
  if (node.kind === "thread") {
    const call = state.items.find((i) => i.kind === "tool" && delegatedId(i) === node.id);
    const id = call?.parentId ?? call?.id;
    return id && state.items.some((i) => i.id === id && !i.parentId) ? at(id) : undefined;
  }
  for (const j of jobPath(state.jobs, node.id)) {
    const call = j.toolCallId && state.items.find((i) => i.id === j.toolCallId && !i.parentId);
    if (call) return at(call.id);
  }
  return undefined;
}

/** The row that started `node`, from the server: it is above the window.
    Undefined when the whole timeline holds no such row. */
async function fetchOrigin(threadId: string, node: Pick<WorkNode, "kind" | "id">): Promise<ThreadMatch | undefined> {
  const query = new URLSearchParams({ [node.kind === "thread" ? "thread" : "job"]: node.id });
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/work/origin?${query}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`The server said ${res.status}.`);
  return (await res.json()) as ThreadMatch;
}

/**
 * Scrolls `threadId`'s transcript to the row that started `node`, wherever it
 * is, and flashes it. Says so when it cannot.
 */
export async function showInChat(threadId: string, state: ThreadState | null, node: Pick<WorkNode, "kind" | "id">) {
  try {
    const local = state?.threadId === threadId ? originIn(state, node) : undefined;
    const to = local ?? (await fetchOrigin(threadId, node));
    if (!to) {
      toast.info("Nothing in this chat started it.");
      return;
    }
    const jump = chatJump(threadId);
    // Left for another thread while the server answered.
    if (!jump) return;
    if (!(await jump(to))) throw new Error("That part of the chat did not load. Try again.");
  } catch (e) {
    toast.error("Could not show it in chat", { description: e instanceof Error ? e.message : String(e) });
  }
}
