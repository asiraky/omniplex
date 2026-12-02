import type { Item, Job } from "~/protocol";

/**
 * What the log says about a job that its own rows do not, filled in on the
 * client exactly as the projection does on the server. Mirrors
 * internal/projection/work.go (deriveJob, askingJob) and
 * proto.ExitCodeFromSummary.
 */

/**
 * Fills in, on `j` in place, what its spawn call says about it. Claude never
 * names a job's parent: the job's call sits inside the Task call of the
 * subagent that made it, and that call is a job. And Claude reports a
 * Monitor's task as local_bash: the call's title is what makes it a monitor.
 * Runs when a job row lands and again when its call does, whichever is
 * second.
 */
export function deriveJob(j: Job, jobs: readonly Job[], items: readonly Item[]): void {
  if (!j.toolCallId) return;
  const call = items.find((it) => it.id === j.toolCallId);
  if (!call) return;
  if (!j.parentJobId && call.parentId) {
    const parent = jobs.find((x) => x.toolCallId === call.parentId && x.id !== j.id);
    if (parent) {
      j.parentJobId = parent.id;
      j.depth = parent.depth + 1;
    }
  }
  if (j.kind === "shell" && j.taskType === "local_bash" && call.title === "Monitor") j.kind = "monitor";
}

/**
 * The jobs with the one spawned by tool call `call` derived again, now that
 * the call has landed or moved. The same array when that changes nothing.
 */
export function deriveOnCall(jobs: Job[], items: readonly Item[], call: string | undefined): Job[] {
  if (!call) return jobs;
  const i = jobs.findIndex((j) => j.toolCallId === call);
  if (i < 0) return jobs;
  const j = { ...jobs[i] };
  deriveJob(j, jobs, items);
  if (j.parentJobId === jobs[i].parentJobId && j.kind === jobs[i].kind) return jobs;
  const out = [...jobs];
  out[i] = j;
  return out;
}

/**
 * The subagent job a tool call runs under (the job its parent call spawned),
 * the one asking when that call wants permission. Undefined for the thread's
 * own tools, and for a call not held.
 */
export function askingJob(jobs: readonly Job[], items: readonly Item[], call: string | undefined): string | undefined {
  if (!call) return undefined;
  const parent = items.find((it) => it.id === call)?.parentId;
  if (!parent) return undefined;
  return jobs.find((j) => j.toolCallId === parent)?.id;
}

// Claude states a finished command's exit status three ways:
//   Background command "…" completed (exit code 0)
//   Background command "…" failed with exit code 144
//   Monitor "…" script failed (exit 144)
// Anchored at the end, so a quoted command that itself says "exit 1" is not
// read as the status.
const SUMMARY_EXIT_CODE = /\bexit(?: code)? (-?\d+)\)?\.?\s*$/;

/** The exit status a finished command's summary ends by stating, if any. */
export function exitCodeFromSummary(summary: string): number | undefined {
  const m = SUMMARY_EXIT_CODE.exec(summary);
  return m ? Number(m[1]) : undefined;
}
