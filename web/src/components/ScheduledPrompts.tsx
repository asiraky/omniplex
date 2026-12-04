import { useState } from "react";
import type { ScheduledPrompt } from "~/protocol";
import { Button } from "~/components/ui/button";
import { shortTime } from "~/lib/scheduleTime";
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

export function ScheduledPrompts({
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
}) {
  const now = useNow();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  // A limit continuation is the usage-limit card's to show and cancel.
  const visible = schedules
    .filter(
      (p) =>
        p.kind !== "limit" && p.status !== "sent" && p.status !== "cancelled",
    )
    .sort((a, b) => a.dueAt - b.dueAt);
  if (!visible.length) return null;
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
      className="mx-auto max-h-[28dvh] w-full max-w-3xl overflow-y-auto px-3 pt-2"
      aria-label="Scheduled messages"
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
        // Times read in the schedule's own zone, named on the line below.
        const at = (t: number) => shortTime(t, now, { timeZone: p.timeZone });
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
                  Repeats · <span className="font-mono">{p.cron}</span> ·{" "}
                </>
              ) : null}
              {p.timeZone}
              {p.status === "pending" && p.dueAt > now
                ? ` · ${untilLabel(p.dueAt - now)}`
                : ""}
              {newThread ? " · new thread" : " · this thread"}
              {newThread && p.run?.harness ? ` · ${p.run.harness}` : ""} ·{" "}
              {model || "Default model"}
              {effort ? ` · ${effort}` : ""}
              {!newThread && p.serviceTier ? " · Fast" : ""}
            </div>
            {!!p.lastFiredAt && p.lastOutcome && (
              <div className="text-xs text-muted-foreground">
                Last {at(p.lastFiredAt)} ·{" "}
                <span
                  className={
                    p.lastOutcome === "failed" || p.lastOutcome === "missed"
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
                {p.status === "missed" || p.status === "failed"
                  ? "Reschedule"
                  : "Edit"}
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
    </div>
  );
}
