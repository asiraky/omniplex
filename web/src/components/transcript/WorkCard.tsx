import { useCallback, useContext, useMemo } from "react";

import { shallow, useThread, useThreadStore } from "~/app/threadStore";
import { jobDone } from "~/lib/jobs";
import { threadRollup, type WorkRollup } from "~/lib/work";
import { OpenThreadContext } from "~/lib/threadMentions";
import { cn } from "~/lib/utils";
import type { Item, Job, ThreadState } from "~/protocol";
import type { WorkKind } from "~/rows";

import { useRevealOpen } from "./findReveal";
import { jobByCall } from "./workCalls";
import { delegateLine, moreLabel, shellLine, ThreadTreeContext, worstFirst, type DelegateLine } from "./workLine";
import { ROW_LOOK, ROW_TAP, useLiveNow, usePendingJobs, WorkRowLine, WorkRows } from "./WorkRows";

// Work a turn started in the background, one line each where it was started: a
// shell, a monitor, or the threads it delegated. The transcript is where you
// see why something ran; the strip and the Work panel are where you see what
// is running, and tapping a line takes you there (or, for a thread, to the
// thread).

/** How many delegated threads show before the rest fold behind "+N more". */
const SHOWN = 3;

export function WorkCard({
  work,
  items,
  onOpenJobs,
}: {
  work: WorkKind;
  items: Item[];
  onOpenJobs?: (jobId?: string) => void;
}) {
  if (work === "delegate") return <DelegateRows items={items} />;
  return <ShellRows kind={work} items={items} onOpen={onOpenJobs} />;
}

/**
 * Background shells or monitors. Each selects its own job from the store, so
 * a job tick redraws the rows whose job it is and nothing else.
 */
function ShellRows({
  kind,
  items,
  onOpen,
}: {
  kind: "shell" | "monitor";
  items: Item[];
  onOpen?: (jobId?: string) => void;
}) {
  const jobsOf = useCallback(
    (s: ThreadState | null): (Job | undefined)[] => {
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
          line={shellLine(item, jobs[i], kind, now, pending)}
          kind={kind}
          onOpen={onOpen && (() => onOpen(jobs[i]?.id))}
        />
      ))}
    </WorkRows>
  );
}

/**
 * The threads a turn delegated, worst first: what needs you, what failed, what
 * still runs, then what is done. Past the first few the rest fold behind one
 * line that says what they are, and open in place.
 */
function DelegateRows({ items }: { items: Item[] }) {
  const tree = useContext(ThreadTreeContext);
  const open = useContext(OpenThreadContext);
  const lines = useMemo(
    () =>
      worstFirst(
        items.map((item): DelegateLine & { item: Item; rollup?: WorkRollup } => {
          const line = delegateLine(item, tree);
          const rollup = tree && line.threadId && tree.byId.has(line.threadId) ? threadRollup(tree, line.threadId) : undefined;
          return { ...line, item, rollup };
        }),
      ),
    [items, tree],
  );
  // Opens itself when a jump lands on a row it holds.
  const [expanded, setExpanded] = useRevealOpen((id) => lines.slice(SHOWN).some((l) => l.item.id === id));
  const shown = expanded ? lines : lines.slice(0, SHOWN);
  const hidden = lines.slice(shown.length);
  return (
    <WorkRows>
      {shown.map((l) => (
        <WorkRowLine
          key={l.item.id}
          item={l.item}
          line={l}
          kind="thread"
          rollup={l.rollup}
          onOpen={open && l.threadId ? () => open(l.threadId!) : undefined}
        />
      ))}
      {hidden.length > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className={cn(ROW_LOOK, ROW_TAP, "text-muted-foreground pl-[22px]")}
          >
            {moreLabel(hidden)}
          </button>
        </li>
      )}
    </WorkRows>
  );
}
