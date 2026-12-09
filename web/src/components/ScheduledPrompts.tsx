import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { ScheduledPrompt } from "~/protocol";
import { Button } from "~/components/ui/button";
import { repeatLabel, shortTime, zoneTag } from "~/lib/scheduleTime";
import { loadSchedulesOpen, saveSchedulesOpen } from "~/lib/schedulesOpen";
import { cn } from "~/lib/utils";
import { useNow } from "~/useNow";

const outcomes: Record<NonNullable<ScheduledPrompt["lastOutcome"]>, string> = {
  sent: "sent",
  started: "run started",
  skipped: "skipped",
  missed: "missed",
  failed: "failed",
};

// How long until a firing, coarse enough to read at a glance: a schedule can
// be a month out.
function untilLabel(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

const missedOrFailed = (s?: string) => s === "missed" || s === "failed";

// What the line says after the name: the time, then the rule or a warning.
type LineParts = { when: string; more?: string };

// Whether a schedule needs looking at: it missed or failed, or a repeating
// one's last firing did. A rescheduled one-off keeps its old outcome as
// history, not as a problem. Such a line is red and opens by itself.
function needsAttention(p: ScheduledPrompt): boolean {
  return (
    missedOrFailed(p.status) || (!!p.cron && missedOrFailed(p.lastOutcome))
  );
}

function scheduleName(p: ScheduledPrompt): string {
  return p.title || p.prompt.split("\n", 1)[0] || "Scheduled message";
}

// Times read in the schedule's own zone, as on its card; named when the
// reader's clock would say otherwise.
function timeOf(p: ScheduledPrompt, now: number): string {
  const zone = zoneTag(p.dueAt, p.timeZone);
  return (
    shortTime(p.dueAt, now, { timeZone: p.timeZone }) + (zone && ` ${zone}`)
  );
}

// The collapsed line after the name: when, which never truncates, then how it
// repeats or what went wrong, which may.
function lineDetail(p: ScheduledPrompt, now: number): LineParts {
  const at = timeOf(p, now);
  if (missedOrFailed(p.status)) return { when: `${p.status} ${at}` };
  const when = p.status === "ready" ? `due ${at}` : p.cron ? `next ${at}` : at;
  if (!p.cron) return { when };
  const last = missedOrFailed(p.lastOutcome) ? ` · last ${p.lastOutcome}` : "";
  return { when, more: repeatLabel(p.cron) + last };
}

// Several schedules: when the soonest still to fire goes, and how many need
// looking at.
function summary(
  visible: ScheduledPrompt[],
  attention: number,
  now: number,
): LineParts {
  const soonest = visible.find(
    (p) => p.status === "pending" || p.status === "ready",
  );
  const more = attention ? `${attention} need attention` : undefined;
  return soonest
    ? {
        when: `${soonest.status === "ready" ? "due" : "next"} ${timeOf(soonest, now)}`,
        more,
      }
    : { when: more ?? "" };
}

export function ScheduledPrompts({
  threadId,
  schedules,
  disabled,
  onEdit,
  onAction,
  onOpenThread,
}: {
  schedules: ScheduledPrompt[];
  disabled?: boolean;
  onEdit: (p: ScheduledPrompt) => void;
  onAction: (action: string, p: ScheduledPrompt) => Promise<void>;
  /** Opens a new-thread schedule's last run. */
  onOpenThread?: (id: string) => void;
  /** Keys the remembered expanded state; the caller remounts per thread. */
  threadId: string;
}) {
  const now = useNow();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState(() => loadSchedulesOpen(threadId));
  // The problems the line has opened for: a new one opens it again, even
  // after the user collapsed it; one clearing up does not.
  const [shownProblems, setShownProblems] = useState<string[]>([]);
  // A limit continuation is the usage-limit card's to show and cancel.
  const visible = schedules
    .filter(
      (p) =>
        p.kind !== "limit" && p.status !== "sent" && p.status !== "cancelled",
    )
    .sort((a, b) => a.dueAt - b.dueAt);
  const problems = visible.filter(needsAttention);
  // Keyed by what went wrong and when, not the status, which moves on to
  // "ready" at a repeating schedule's next firing without anything new wrong.
  const problemKeys = problems.map(
    (p) =>
      `${p.id}:${missedOrFailed(p.status) ? p.status : p.lastOutcome}:${p.lastFiredAt ?? ""}`,
  );
  // Opened for a problem, it stays open once the problem is dealt with, so
  // the cards do not vanish under the thumb that just pressed Retry. Not
  // saved: the next visit opens for whatever is still wrong.
  if (problemKeys.join() !== shownProblems.join()) {
    const shown = new Set(shownProblems);
    setShownProblems(problemKeys);
    if (problemKeys.some((k) => !shown.has(k))) setOpen(true);
  }
  if (!visible.length) return null;
  function toggle() {
    setOpen(!open);
    saveSchedulesOpen(threadId, !open);
  }
  const name =
    visible.length === 1
      ? scheduleName(visible[0])
      : `${visible.length} schedules`;
  const { when, more } =
    visible.length === 1
      ? lineDetail(visible[0], now)
      : summary(visible, problems.length, now);
  async function action(name: string, p: ScheduledPrompt) {
    setPending(p.id);
    setError("");
    try {
      await onAction(name, p);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending("");
    }
  }
  return (
    <div
      className="mx-auto w-full max-w-3xl px-3 pt-2"
      aria-label="Scheduled messages"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? `schedules-${threadId}` : undefined}
        onClick={toggle}
        className={cn(
          "flex min-h-9 w-full items-center gap-1 overflow-hidden rounded-xl border bg-background px-2.5 py-1.5 text-left text-xs shadow-sm hover:bg-muted sm:text-sm",
          problems.length
            ? "border-destructive/50 text-destructive"
            : "text-muted-foreground",
        )}
      >
        <span aria-hidden className="shrink-0">
          ◷
        </span>
        {/* The name gives way; the repeat rule only past its share of the
            row; the time never does. */}
        <span className="min-w-0 truncate font-medium">{name}</span>
        {when && <span className="shrink-0 whitespace-nowrap">· {when}</span>}
        {more && (
          <span className="max-w-[45%] shrink-0 truncate">· {more}</span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "ml-auto size-3.5 shrink-0 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div
          id={`schedules-${threadId}`}
          className="mt-2 max-h-[28dvh] overflow-y-auto"
        >
          {visible.map((p) => {
            const newThread = p.target === "new";
            const model = newThread ? p.run?.model : p.model;
            const effort = newThread ? p.run?.effort : p.effort;
            const status =
              p.status === "missed"
                ? "Missed"
                : p.status === "failed"
                  ? "Failed"
                  : p.status === "ready"
                    ? "Due — waiting for thread"
                    : p.cron
                      ? "Next"
                      : "Scheduled";
            // Times read in the schedule's own zone, named on the card's line below.
            const at = (t: number) =>
              shortTime(t, now, { timeZone: p.timeZone });
            return (
              <div
                key={p.id}
                data-schedule-id={p.id}
                className="mb-2 rounded-xl border bg-background p-2.5 text-sm shadow-sm sm:p-3"
              >
                {p.title && (
                  <div className="font-medium break-words">{p.title}</div>
                )}
                <div className={p.title ? "text-xs" : "font-medium"}>
                  ◷ {status} · {at(p.dueAt)}
                  {p.by === "agent" && (
                    <span className="ml-1.5 inline-block rounded-full border px-1.5 align-middle text-[11px] font-normal text-muted-foreground">
                      by agent
                    </span>
                  )}
                </div>
                <div className="text-xs break-words text-muted-foreground">
                  {p.cron ? (
                    <>
                      Repeats · <span className="font-mono">{p.cron}</span>{" "}
                      ·{" "}
                    </>
                  ) : null}
                  {p.timeZone}
                  {p.status === "pending" && p.dueAt > now
                    ? ` · ${untilLabel(p.dueAt - now)}`
                    : ""}
                  {newThread ? " · new thread" : " · this thread"}
                  {newThread && p.run?.harness
                    ? ` · ${p.run.harness}`
                    : ""} · {model || "Default model"}
                  {effort ? ` · ${effort}` : ""}
                  {!newThread && p.serviceTier ? " · Fast" : ""}
                </div>
                {!!p.lastFiredAt && p.lastOutcome && (
                  <div className="text-xs text-muted-foreground">
                    Last {at(p.lastFiredAt)} ·{" "}
                    <span
                      className={
                        missedOrFailed(p.lastOutcome)
                          ? "text-destructive"
                          : undefined
                      }
                    >
                      {outcomes[p.lastOutcome] ?? p.lastOutcome}
                    </span>
                    {newThread && p.lastThreadId && onOpenThread && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="hit-44 relative font-medium text-primary hover:underline"
                          onClick={() => onOpenThread(p.lastThreadId!)}
                        >
                          Open last run
                        </button>
                      </>
                    )}
                  </div>
                )}
                <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words sm:mt-2 sm:line-clamp-3">
                  {p.prompt}
                </p>
                {!!p.images?.length && (
                  <p className="text-xs">{p.images.length} attachment(s)</p>
                )}
                {p.error && (
                  <p className="mt-1 text-xs text-destructive">{p.error}</p>
                )}
                <div className="mt-0.5 flex flex-wrap gap-1 sm:mt-1">
                  <Button
                    variant="ghost"
                    disabled={disabled || !!pending}
                    onClick={() => onEdit(p)}
                  >
                    {missedOrFailed(p.status) ? "Reschedule" : "Edit"}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={disabled || !!pending}
                    onClick={() => void action("send_schedule", p)}
                  >
                    {p.status === "failed"
                      ? "Retry now"
                      : newThread
                        ? "Run now"
                        : "Send now"}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={disabled || !!pending}
                    onClick={() => void action("cancel_schedule", p)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
