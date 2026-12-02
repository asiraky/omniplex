import { ChevronRightIcon, CircleAlertIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import type { ChildPrompt } from "~/lib/childPrompts";
import { jobLabel } from "~/lib/jobs";
import { cn } from "~/lib/utils";
import type { NeedsYouEntry } from "~/lib/work";
import type { Job, JobOutputResult, PendingPermission } from "~/protocol";
import { formatDuration } from "~/rows";
import { childStatus } from "~/threadTree";
import { useLatest } from "~/useLatest";

/** Where a request or a failure came from: `#441 › agent: e2e › Bash`. */
function Crumb({ parts }: { parts: string[] }) {
  if (parts.length === 0) return null;
  return (
    <p className="text-muted-foreground flex min-w-0 items-center gap-[3px] text-[10.5px]">
      {parts.map((p, i) => (
        <span key={i} className="flex min-w-0 items-center gap-[3px]">
          {i > 0 && <ChevronRightIcon aria-hidden className="size-3 shrink-0" />}
          <span className="truncate">{p}</span>
        </span>
      ))}
    </p>
  );
}

const agentWord = (j: Job) => (j.kind === "agent" ? `agent: ${jobLabel(j)}` : jobLabel(j));

/** A card's buttons: 28px and right-aligned on a desktop, a phone's two
    equal 44px halves (decision 2). */
function Buttons({ phone, children }: { phone: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex gap-1.5", !phone && "flex-wrap justify-end")}>
      {children}
    </div>
  );
}

export const btnClass = (phone: boolean) => (phone ? "h-11 flex-1 text-[13px]" : "h-7 px-2.5 text-[12px] md:h-7");

/** The first option of each kind a permission offers: what Approve and Deny
    send. Anything else it offers is on the full prompt. */
export function approveDeny(request: PendingPermission) {
  return {
    approve: request.options.find((o) => o.kind.startsWith("allow")),
    deny: request.options.find((o) => !o.kind.startsWith("allow")),
  };
}

/**
 * One thing waiting on the user (design 2.3): an approval or a question of
 * this thread's, or a delegated thread that asks or failed. An approval is
 * answered here; a child's too, when it is a direct child whose request has
 * been read. Everything else opens where it is answered.
 */
export function NeedsYouCard({
  entry,
  phone,
  childPrompt,
  onResolve,
  onResolveChild,
  onAnswer,
  onOpenThread,
}: {
  entry: NeedsYouEntry;
  phone: boolean;
  /** The request a waiting direct child holds, once read. */
  childPrompt?: ChildPrompt;
  onResolve: (request: PendingPermission, outcome: string, optionId: string) => void;
  onResolveChild: (prompt: ChildPrompt, outcome: string, optionId: string) => void;
  onAnswer: () => void;
  onOpenThread: (id: string) => void;
}) {
  const b = btnClass(phone);
  const failed = entry.kind === "thread" && childStatus(entry.thread) === "Failed";
  let crumb: string[];
  let what: ReactNode;
  let buttons: ReactNode;
  if (entry.kind === "permission") {
    const r = entry.request;
    const { approve, deny } = approveDeny(r);
    crumb = [...entry.crumb.map(agentWord), r.toolName].filter(Boolean);
    what = <Code>{r.title}</Code>;
    buttons = (
      <>
        {deny && (
          <Button className={b} variant="outline" onClick={() => onResolve(r, deny.kind, deny.optionId)}>
            Deny
          </Button>
        )}
        {approve && <Button className={b} onClick={() => onResolve(r, approve.kind, approve.optionId)}>Approve</Button>}
      </>
    );
  } else if (entry.kind === "question") {
    crumb = [];
    what = <span className="truncate">{entry.request.prompt}</span>;
    buttons = <Button className={b} onClick={onAnswer}>Answer</Button>;
  } else {
    const t = entry.thread;
    crumb = entry.crumb.slice(0, -1).map((c) => c.title || "Untitled");
    const p = childPrompt?.kind === "permission" ? childPrompt : undefined;
    const { approve, deny } = p ? approveDeny(p.request) : {};
    what = (
      <span className="truncate">
        {t.title || "Untitled"}
        <span className={cn("ml-1.5 font-normal", failed ? "text-destructive" : "text-attention-foreground")}>
          {failed ? "failed" : p ? <Code>{p.request.title}</Code> : childStatus(t).toLowerCase()}
        </span>
      </span>
    );
    buttons = (
      <>
        {p && deny && (
          <Button className={b} variant="outline" onClick={() => onResolveChild(p, deny.kind, deny.optionId)}>
            Deny
          </Button>
        )}
        {!(phone && p) && (
          <Button className={b} variant={p ? "ghost" : "default"} onClick={() => onOpenThread(t.id)}>
            Open
          </Button>
        )}
        {p && approve && <Button className={b} onClick={() => onResolveChild(p, approve.kind, approve.optionId)}>Approve</Button>}
      </>
    );
  }
  return (
    <div
      role="group"
      aria-label={failed ? "Failed thread" : "Needs you"}
      className={cn(
        "my-0.5 flex flex-col gap-1.5 rounded-[10px] border px-2.5 py-2",
        failed
          ? "border-destructive/45 bg-card"
          : "border-attention/50 bg-[color-mix(in_oklch,var(--attention-surface)_70%,var(--card))]",
      )}
    >
      <Crumb parts={crumb} />
      <div className={cn("flex min-w-0 items-center gap-2 font-semibold", phone ? "text-[13.5px]" : "text-[12.5px]")}>
        {failed ? (
          <TriangleAlertIcon aria-hidden className="text-destructive size-3.5 shrink-0" />
        ) : (
          <CircleAlertIcon aria-hidden className="text-attention size-3.5 shrink-0" />
        )}
        <span className="flex min-w-0 flex-1 items-center">{what}</span>
      </div>
      <Buttons phone={phone}>{buttons}</Buttons>
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="bg-muted truncate rounded-[4px] px-1 font-mono text-[.92em] font-normal">{children}</code>;
}

/** The last few lines of what a failure said. */
export function tailLines(s: string | undefined, n: number): string {
  if (!s) return "";
  return s.trimEnd().split("\n").slice(-n).join("\n");
}

/** How much of a failed shell's output its card reads: the end of the file,
    enough for its last few lines, small enough for a phone's link. */
export const FAILED_TAIL_BYTES = 2048;

/**
 * The end of a failed shell's output, read once when its card mounts: what
 * the snapshot holds is the harness's summary of the call (Claude) or
 * nothing (Codex, Pi), not what the shell printed. A negative offset asks
 * the server for the last that many bytes; a job with no output file
 * answers with its call's text, whole. Empty until it lands, and on a
 * failed read, which leaves the card to what the snapshot says.
 */
function useFailedOutput(
  threadId: string | undefined,
  job: Job,
  command: ((name: string, args: unknown) => Promise<any>) | undefined,
  want: boolean,
): string {
  const [read, setRead] = useState<{ jobId: string; text: string } | null>(null);
  // Through a ref, so a new command function never asks again.
  const commandRef = useLatest(command);
  const can = want && !!threadId && !!command;
  useEffect(() => {
    const run = commandRef.current;
    if (!can || !threadId || !run) return;
    let live = true;
    run("thread_job_output", { threadId, jobId: job.id, offset: -FAILED_TAIL_BYTES })
      .then((res: JobOutputResult) => {
        if (live) setRead({ jobId: job.id, text: res.replace ? res.text : fromLineStart(res) });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [can, threadId, job.id, commandRef]);
  return read?.jobId === job.id ? read.text : "";
}

/** A read from the middle of a file starts mid-line: that fragment is
    dropped, when there is a whole line after it. */
function fromLineStart(res: JobOutputResult): string {
  const whole = new TextEncoder().encode(res.text).length >= res.offset;
  if (whole) return res.text;
  const nl = res.text.indexOf("\n");
  return nl >= 0 && nl < res.text.trimEnd().length ? res.text.slice(nl + 1) : res.text;
}

/**
 * A failed job, kept until dismissed (design 2.4). A shell shows the end
 * of its output (useFailedOutput), what the snapshot says until that lands;
 * an agent shows its error.
 */
export function FailedCard({
  job,
  phone,
  crumb,
  threadId,
  command,
  onDismiss,
  onOpen,
  onCopy,
}: {
  job: Job;
  phone: boolean;
  crumb: string[];
  /** The thread the job is of, and the ws command to read its output with;
      without both, the card shows what the snapshot says. */
  threadId?: string;
  command?: (name: string, args: unknown) => Promise<any>;
  onDismiss: () => void;
  onOpen: () => void;
  onCopy?: () => void;
}) {
  const b = btnClass(phone);
  const shell = job.kind === "shell" || job.kind === "monitor";
  const output = useFailedOutput(threadId, job, command, shell);
  const out = tailLines(output.trim() ? output : job.error || job.activity, phone ? 2 : 3);
  const ran = job.startedAt && job.finishedAt ? formatDuration(job.finishedAt - job.startedAt) : "";
  return (
    <div
      role="group"
      aria-label={`Failed: ${jobLabel(job)}`}
      className="border-destructive/45 bg-card my-0.5 flex flex-col gap-1.5 rounded-[10px] border px-2.5 py-2"
    >
      <Crumb parts={crumb.length ? crumb : [job.kind]} />
      <div className={cn("flex min-w-0 items-center gap-2 font-semibold", phone ? "text-[13.5px]" : "text-[12.5px]")}>
        <TriangleAlertIcon aria-hidden className="text-destructive size-3.5 shrink-0" />
        <span className={cn("min-w-0 truncate", shell && "font-mono font-medium")}>{jobLabel(job)}</span>
        <span className="text-muted-foreground shrink-0 font-normal tabular-nums">
          {[job.exitCode !== undefined ? `exit ${job.exitCode}` : "", ran].filter(Boolean).join(" · ")}
        </span>
      </div>
      {out && (!phone || shell) && (
        <pre className="text-foreground/80 bg-muted rounded-md px-2 py-1.5 font-mono text-[10.5px] leading-[1.45] break-all whitespace-pre-wrap">
          {out}
        </pre>
      )}
      <Buttons phone={phone}>
        {!phone && onCopy && (
          <Button className={b} variant="ghost" onClick={onCopy}>
            Copy
          </Button>
        )}
        <Button className={b} variant="ghost" onClick={onDismiss}>
          Dismiss
        </Button>
        <Button className={b} variant="outline" onClick={onOpen}>
          {shell ? "Tail" : "Open"}
        </Button>
      </Buttons>
    </div>
  );
}
