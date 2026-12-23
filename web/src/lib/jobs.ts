// Jobs: work running beside the conversation. Mirrors internal/proto's job
// vocabulary and the derived helpers the UI needs from a ThreadState.

import type { Job, JobKind, JobStatus } from "../protocol";

/** Denylist classifier: the SDK's task_type names are an open set, so
    everything not explicitly a shell, monitor, or housekeeping is an agent.
    Mirrors proto.ClassifyJob. */
export function classifyJob(taskType: string | undefined): JobKind {
  switch (taskType) {
    case "local_bash":
    case "shell":
      return "shell";
    case "monitor":
    case "monitor_mcp":
      return "monitor";
    case "plan":
    case "dream":
      return "inert";
    default:
      return "agent";
  }
}

export function jobDone(status: JobStatus): boolean {
  return status !== "running" && status !== "paused";
}

export function isLive(j: Job): boolean {
  return !jobDone(j.status) && j.kind !== "inert";
}

/** A job whose start never came has no name, only what it last said. */
export function jobLabel(j: Job): string {
  return j.name || j.workflowName || j.role || j.taskType || j.activity || j.id;
}
