import { ArrowDownToLineIcon, ArrowLeftIcon, CheckIcon, CopyIcon, CrosshairIcon, SquareIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { jobLabel } from "~/lib/jobs";
import { RETRY_MS } from "~/lib/useThreadWork";
import { cn } from "~/lib/utils";
import { failedUnacked } from "~/lib/work";
import type { Job, JobOutputResult } from "~/protocol";
import { formatDuration } from "~/rows";
import { useLatest } from "~/useLatest";

import { useNow, type NodeAction } from "./actions";
import { RowMenu } from "./WorkRow";

const TAIL_CAP = 200_000;
const POLL_MS = 1500;

/** Where the job stands: the snapshot's, overlaid with the latest read's,
    which is fresher while the tail is open. */
export type TailState = Pick<Job, "status" | "exitCode" | "finishedAt" | "lastActivityAt">;

/** What the tail's bar offers (decision 5): a running shell can be stopped
    (when its harness can stop one), copied, followed; an ended one copied,
    dismissed when it failed, and found in the transcript. */
export function tailBar(state: TailState, opts: { failedUnacked: boolean; canJump: boolean; canStop: boolean }) {
  const running = state.status === "running" || state.status === "paused";
  if (running) return [...(opts.canStop ? (["stop"] as const) : []), "copy" as const, "end" as const, "follow" as const];
  return [...(opts.failedUnacked ? (["dismiss"] as const) : []), "copy" as const, ...(opts.canJump ? (["jump"] as const) : [])];
}

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * A shell's or monitor's output, polled by offset while open (the read
 * resumes where the last left off, so a re-render never reads the file
 * twice), with a sticky bar of what can be done to it. Full screen on a
 * phone; the panel's body on a desktop.
 *
 * A failed read is retried with backoff rather than ending the tail: on a
 * phone's link a dropped request is routine, and what is already shown
 * stays while it reconnects.
 */
export function TailView({
  threadId,
  job,
  command,
  workAckSeq,
  phone,
  actions,
  onAction,
  onBack,
  onCopy,
  canJump,
}: {
  threadId: string;
  job: Job;
  command: (name: string, args: unknown) => Promise<any>;
  workAckSeq: number;
  phone: boolean;
  /** The ⋯ menu's actions. Stop is in the bar only when it is here too:
      nodeActions leaves it out for a harness that cannot stop a job. */
  actions: NodeAction[];
  onAction: (a: NodeAction["key"]) => void;
  onBack: () => void;
  onCopy: (text: string) => void;
  canJump: boolean;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const [text, setText] = useState("");
  const [done, setDone] = useState(false);
  // Why the last read failed, while the next is pending; cleared by a read
  // that lands.
  const [retrying, setRetrying] = useState("");
  const [read, setRead] = useState<Partial<TailState>>({});
  const [following, setFollowing] = useState(true);
  const now = useNow(5000);

  // The command is read through a ref so its identity cannot restart the
  // poll; the offset lives in a ref so a restarted poll continues from where
  // the last left off. A different job is a fresh view: the caller keys it.
  const commandRef = useLatest(command);
  const offsetRef = useRef(0);
  // A job with no output file (a Codex background terminal, a long Pi
  // shell) is read too: the server answers with its call's text, whole.
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    let fails = 0;
    const poll = async () => {
      try {
        const res = (await commandRef.current("thread_job_output", {
          threadId,
          jobId: job.id,
          offset: offsetRef.current,
        })) as JobOutputResult;
        if (stopped) return;
        fails = 0;
        setRetrying("");
        offsetRef.current = res.offset;
        if (res.replace) {
          setText(res.text.length > TAIL_CAP ? res.text.slice(res.text.length - TAIL_CAP) : res.text);
        } else if (res.text) {
          setText((t) => {
            const next = t + res.text;
            return next.length > TAIL_CAP ? next.slice(next.length - TAIL_CAP) : next;
          });
        }
        const fresh: Partial<TailState> = {};
        if (res.status) fresh.status = res.status;
        if (res.exitCode !== undefined) fresh.exitCode = res.exitCode;
        if (res.finishedAt !== undefined) fresh.finishedAt = res.finishedAt;
        if (res.lastActivityAt !== undefined) fresh.lastActivityAt = res.lastActivityAt;
        if (Object.keys(fresh).length) setRead((r) => ({ ...r, ...fresh }));
        if (res.done) {
          setDone(true);
          return;
        }
      } catch (e) {
        if (stopped) return;
        // The offset is unchanged, so the retry asks for the same bytes.
        setRetrying(e instanceof Error ? e.message : String(e));
        timer = window.setTimeout(() => void poll(), RETRY_MS[Math.min(fails++, RETRY_MS.length - 1)]);
        return;
      }
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [threadId, job.id, commandRef]);

  // Following keeps the end in view as output arrives; scrolling up lets go.
  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [text, following]);
  const onScroll = () => {
    const el = preRef.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atEnd !== following) setFollowing(atEnd);
  };

  // A job the server has since finished, though the snapshot still says it
  // runs, reads as finished.
  const state: TailState = {
    status: read.status ?? job.status,
    exitCode: read.exitCode ?? job.exitCode,
    finishedAt: read.finishedAt ?? job.finishedAt,
    lastActivityAt: read.lastActivityAt ?? job.lastActivityAt,
  };
  const running = state.status === "running" || state.status === "paused";
  const failed = state.status === "failed";
  const bar = tailBar(state, {
    failedUnacked: failedUnacked({ ...job, ...state }, workAckSeq),
    canJump,
    canStop: actions.some((a) => a.key === "stop"),
  });
  const big = phone ? "h-10 px-3.5 text-[13px]" : "h-8 px-2.5 text-[12px] md:h-8";
  const since = state.lastActivityAt ?? job.startedAt;

  return (
    <div className="bg-background flex h-full min-h-0 flex-col">
      <div className="flex min-h-12 items-center gap-1 pr-1.5">
        <button
          type="button"
          aria-label="Back to work"
          onClick={onBack}
          className="hover:bg-accent/50 flex size-11 shrink-0 items-center justify-center rounded-md outline-none"
        >
          <ArrowLeftIcon className="size-4" />
        </button>
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{jobLabel(job)}</span>
        <RowMenu title={jobLabel(job)} actions={actions} onAction={onAction} phone={phone} />
      </div>
      <div className="flex flex-wrap gap-1.5 px-3.5 pb-2 text-[11.5px]">
        {running ? (
          <Pill>{since ? `last output ${ago(now - since)} ago` : "running"}</Pill>
        ) : (
          <>
            {state.exitCode !== undefined && <Pill fail={failed || state.exitCode !== 0}>exit {state.exitCode}</Pill>}
            {state.exitCode === undefined && failed && <Pill fail>failed</Pill>}
            {job.startedAt && state.finishedAt ? <Pill>{formatDuration(state.finishedAt - job.startedAt)}</Pill> : null}
            {state.status === "stopped" || state.status === "interrupted" ? <Pill>{state.status}</Pill> : null}
          </>
        )}
        {retrying && (
          <span role="status" title={retrying}>
            <Pill warn>reconnecting…</Pill>
          </span>
        )}
      </div>
      <pre
        ref={preRef}
        onScroll={onScroll}
        data-testid="tail-output"
        className="scroll-thin text-foreground/85 bg-muted min-h-0 flex-1 overflow-auto px-3 py-2.5 font-mono text-[11.5px] leading-normal break-all whitespace-pre-wrap"
      >
        {text || (done ? "(no output)" : "waiting for output…")}
      </pre>
      <div
        role="toolbar"
        aria-label="Output"
        className="flex items-center gap-2 border-t px-3 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]"
      >
        {bar.map((b) => {
          switch (b) {
            case "stop":
              return (
                <Button key={b} variant="outline" className={cn(big, "text-destructive")} onClick={() => onAction("stop")}>
                  <SquareIcon className="size-3 fill-current" /> Stop
                </Button>
              );
            case "dismiss":
              return (
                <Button key={b} variant="outline" className={big} onClick={() => onAction("dismiss")}>
                  <CheckIcon /> Dismiss
                </Button>
              );
            case "copy":
              return (
                <Button key={b} variant="outline" className={big} onClick={() => onCopy(text)} disabled={!text}>
                  <CopyIcon /> Copy
                </Button>
              );
            case "end":
              return (
                <Button
                  key={b}
                  variant="outline"
                  className={cn(big, "ml-auto")}
                  onClick={() => {
                    setFollowing(true);
                    const el = preRef.current;
                    if (el) el.scrollTop = el.scrollHeight;
                  }}
                >
                  <ArrowDownToLineIcon /> {phone ? "End" : "Jump to end"}
                </Button>
              );
            case "follow":
              return (
                <Button
                  key={b}
                  variant={following ? "secondary" : "ghost"}
                  aria-pressed={following}
                  className={big}
                  onClick={() => setFollowing((f) => !f)}
                >
                  Following
                </Button>
              );
            case "jump":
              return (
                <Button key={b} variant="outline" className={cn(big, "ml-auto")} onClick={() => onAction("jump")}>
                  <CrosshairIcon /> Jump to call
                </Button>
              );
          }
        })}
      </div>
    </div>
  );
}

function Pill({ fail, warn, children }: { fail?: boolean; warn?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "bg-card inline-flex items-center rounded-full border px-2 py-0.5 whitespace-nowrap tabular-nums",
        fail && "border-destructive/55 text-destructive",
        warn && "border-attention/55 text-attention-foreground",
      )}
    >
      {children}
    </span>
  );
}
