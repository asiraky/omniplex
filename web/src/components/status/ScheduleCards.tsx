import { useState } from "react";

import { Button } from "~/components/ui/button";
import { shortTime } from "~/lib/scheduleTime";
import { missedOrFailed } from "~/lib/statusBar";
import type { ScheduledPrompt } from "~/protocol";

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

/**
 * The status panel's schedules, a card each: when, how it repeats, where it
 * runs, how it last went, and what can be done about it. An action keeps the
 * panel open, so the cards do not vanish under the thumb that pressed one.
 */
export function ScheduleCards({
  schedules: visible,
  now,
  disabled,
  onEdit,
  onAction,
  onOpenThread,
}: {
  /** visibleSchedules: soonest first, no limit continuations. */
  schedules: ScheduledPrompt[];
  now: number;
  disabled?: boolean;
  onEdit: (p: ScheduledPrompt) => void;
  onAction: (action: string, p: ScheduledPrompt) => Promise<void>;
  /** Opens a new-thread schedule's last run. */
  onOpenThread?: (id: string) => void;
}) {
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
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
    <section aria-label="Scheduled messages" className="space-y-1.5 p-1.5">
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
            className="rounded-xl border bg-background p-2.5 text-sm shadow-sm sm:p-3"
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
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
