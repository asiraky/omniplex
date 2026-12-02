import { useCallback } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { jobDone } from "~/lib/jobs";
import type { Item, ThreadState } from "~/protocol";

import { jobByCall } from "./workCalls";
import { agentLine } from "./workLine";
import { useLiveNow, usePendingJobs, WorkRowLine, WorkRows } from "./WorkRows";

/**
 * A batch of subagents, one line each, as all work beside the conversation is.
 * A spawned agent can keep running after the turn that started it, so a line
 * reads from the live job rather than the tool item where it can, and opens
 * the Work panel on that agent.
 *
 * It selects its own agents' jobs from the store, one per item, rather than
 * being handed the thread's: jobs tick far more often than anything else in
 * the transcript, and this way a tick redraws the rows whose agent it is and
 * not the transcript, nor the others.
 */
export function JobsCard({ items, onOpen }: { items: Item[]; onOpen?: (jobId?: string) => void }) {
  const jobsOf = useCallback(
    (s: ThreadState | null) => {
      const by = s ? jobByCall(s.jobs) : undefined;
      return items.map((item) => by?.get(item.id));
    },
    [items],
  );
  const jobs = useThread(useThreadStore(), jobsOf, shallow);
  const pending = usePendingJobs();
  const now = useLiveNow(jobs.some((j) => j && !jobDone(j.status)));
  return (
    <WorkRows>
      {items.map((item, i) => (
        <WorkRowLine
          key={item.id}
          item={item}
          line={agentLine(item, jobs[i], now, pending)}
          kind="agent"
          onOpen={onOpen && (() => onOpen(jobs[i]?.id))}
        />
      ))}
    </WorkRows>
  );
}
