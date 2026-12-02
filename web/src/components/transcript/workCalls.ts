// The thread's jobs as the transcript needs them: which calls started a shell
// or a monitor, and the job a call started. Jobs tick far more often than the
// conversation, so both are worked out once per jobs array and shared by every
// row that asks, and the call list is handed out as a string so a tick that
// starts nothing new leaves it equal and the transcript does not rebuild.

import type { Job, ThreadState } from "~/protocol";
import type { BackgroundCalls } from "~/rows";

const byCall = new WeakMap<Job[], Map<string, Job>>();

/** Each job by the call that started it. */
export function jobByCall(jobs: Job[]): Map<string, Job> {
  let m = byCall.get(jobs);
  if (!m) {
    m = new Map();
    for (const j of jobs) if (j.toolCallId) m.set(j.toolCallId, j);
    byCall.set(jobs, m);
  }
  return m;
}

const keys = new WeakMap<Job[], string>();

/** A selector: every call that started a shell or a monitor, as `id kind`
    lines. Equal from frame to frame until a new one starts. */
export function backgroundCallsKey(s: ThreadState | null): string {
  const jobs = s?.jobs;
  if (!jobs?.length) return "";
  let k = keys.get(jobs);
  if (k === undefined) {
    k = jobs
      .filter((j) => j.toolCallId && (j.kind === "shell" || j.kind === "monitor"))
      .map((j) => `${j.toolCallId} ${j.kind}`)
      .join("\n");
    keys.set(jobs, k);
  }
  return k;
}

export function parseBackgroundCalls(key: string): BackgroundCalls {
  const m = new Map<string, "shell" | "monitor">();
  if (!key) return m;
  for (const line of key.split("\n")) {
    const at = line.lastIndexOf(" ");
    m.set(line.slice(0, at), line.slice(at + 1) as "shell" | "monitor");
  }
  return m;
}
