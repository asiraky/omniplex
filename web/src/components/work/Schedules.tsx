import { ChevronRightIcon, ClockIcon, RepeatIcon } from "lucide-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { repeatLabel, shortTime } from "~/lib/scheduleTime";
import { missedOrFailed, needsAttention } from "~/lib/statusBar";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import type { ScheduledPrompt } from "~/protocol";
import { useNow } from "~/useNow";

import type { ScheduleAction } from "./actions";
import { plural } from "./line";

const OUTCOME: Record<NonNullable<ScheduledPrompt["lastOutcome"]>, string> = {
  sent: "sent",
  started: "run started",
  skipped: "skipped",
  missed: "missed",
  failed: "failed",
};

const FAILED: Record<ScheduleAction, string> = {
  send_schedule: "Could not send it",
  cancel_schedule: "Could not cancel it",
};

/** How long until a firing, coarse enough to read at a glance: a schedule can
    be a month out. */
function until(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** When it goes, in one line: "Weekdays · next 9:00am", "Mon 3:40pm · in 2 h",
    "Missed Mon 3:40pm". Times are on the schedule's own clock. */
export function scheduleLine(p: ScheduledPrompt, now: number): string {
  const at = shortTime(p.dueAt, now, { timeZone: p.timeZone });
  if (missedOrFailed(p.status)) return `${capital(p.status)} ${at}`;
  if (p.status === "ready") return "Due now, waiting for this thread to be free";
  if (p.cron) return `${capital(repeatLabel(p.cron))} · next ${at}`;
  return p.dueAt > now ? `${at} · ${until(p.dueAt - now)}` : at;
}

const firstLine = (s: string) => s.trim().split("\n")[0];

/**
 * The thread's schedules, a row each: what it sends and when. A row opens in
 * place, one at a time, for the whole message, how it runs, and what can be
 * done about it.
 */
export function Schedules({
  schedules,
  disabled,
  phone,
  onEdit,
  onRun,
  onOpenThread,
}: {
  /** visibleSchedules: soonest first, no limit continuations. */
  schedules: readonly ScheduledPrompt[];
  disabled?: boolean;
  phone: boolean;
  onEdit: (p: ScheduledPrompt) => void;
  onRun: (action: ScheduleAction, p: ScheduledPrompt) => Promise<void>;
  /** Opens a new-thread schedule's last run. */
  onOpenThread: (id: string) => void;
}) {
  const now = useNow();
  const id = useId();
  const [open, setOpen] = useState<string | null>(null);
  // Held here, not in the row: a second press must not get through while the
  // first is on its way, whichever row it lands on.
  const [busy, setBusy] = useState(false);
  const run = async (action: ScheduleAction, p: ScheduledPrompt) => {
    setBusy(true);
    try {
      await onRun(action, p);
    } catch (e) {
      toast.error(FAILED[action], { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <ul>
      {schedules.map((p) => {
        const expanded = open === p.id;
        const Icon = p.cron ? RepeatIcon : ClockIcon;
        return (
          <li key={p.id} data-schedule-id={p.id} className={cn("rounded-lg", expanded && "bg-muted/50")}>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={expanded ? `${id}-${p.id}` : undefined}
              onClick={() => setOpen(expanded ? null : p.id)}
              className={cn(
                "hover:bg-accent/60 focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2",
                phone ? "min-h-[52px]" : "min-h-11",
              )}
            >
              <Icon aria-hidden className={cn("mr-0.5 ml-[18px] size-3.5 shrink-0", needsAttention(p) ? "text-destructive" : "text-muted-foreground")} />
              <span className="min-w-0 flex-1">
                <span className={cn("block truncate font-medium", phone ? "text-[14px]" : "text-[13px]")}>
                  {p.title || firstLine(p.prompt)}
                </span>
                <span
                  className={cn(
                    "block truncate tabular-nums",
                    phone ? "text-[12.5px]" : "text-[11.5px]",
                    needsAttention(p) ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {scheduleLine(p, now)}
                </span>
              </span>
              <ChevronRightIcon
                aria-hidden
                className={cn("text-muted-foreground size-4 shrink-0 transition-transform", expanded && "rotate-90")}
              />
            </button>
            {expanded && (
              <div id={`${id}-${p.id}`} className={cn("space-y-2 pr-2 pb-2.5 pl-12", phone ? "text-[13px]" : "text-[12.5px]")}>
                <p className="scroll-thin max-h-40 overflow-y-auto break-words whitespace-pre-wrap">{p.prompt}</p>
                <Facts p={p} now={now} onOpenThread={onOpenThread} />
                {p.error && <p className="text-destructive break-words">{p.error}</p>}
                <div className="flex flex-wrap gap-1.5">
                  <Button size={phone ? "default" : "sm"} variant="outline" disabled={disabled || busy} onClick={() => onEdit(p)}>
                    {missedOrFailed(p.status) ? "Reschedule" : "Edit"}
                  </Button>
                  <Button
                    size={phone ? "default" : "sm"}
                    variant="outline"
                    disabled={disabled || busy}
                    onClick={() => void run("send_schedule", p)}
                  >
                    {p.status === "failed" ? "Retry now" : p.target === "new" ? "Run now" : "Send now"}
                  </Button>
                  <Button
                    size={phone ? "default" : "sm"}
                    variant="ghost"
                    className="text-destructive"
                    disabled={disabled || busy}
                    onClick={() => void run("cancel_schedule", p)}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** How a schedule runs and how it last went, in muted lines. */
function Facts({ p, now, onOpenThread }: { p: ScheduledPrompt; now: number; onOpenThread: (id: string) => void }) {
  const isNew = p.target === "new";
  const how = [
    isNew ? "Starts a new thread" : "Sends to this thread",
    isNew && p.run?.harness,
    (isNew ? p.run?.model : p.model) || "Default model",
    isNew ? p.run?.effort : p.effort,
    !isNew && p.serviceTier && "Fast",
    !!p.images?.length && plural(p.images.length, "attachment"),
    p.by === "agent" && "made by the agent",
  ].filter(Boolean);
  return (
    <div className="text-muted-foreground space-y-0.5 break-words">
      <p>{how.join(" · ")}</p>
      <p>
        {p.cron && (
          <>
            Repeats <span className="font-mono text-[.92em]">{p.cron}</span> ·{" "}
          </>
        )}
        {p.timeZone}
      </p>
      {!!p.lastFiredAt && p.lastOutcome && (
        <p>
          Last {shortTime(p.lastFiredAt, now, { timeZone: p.timeZone })}: {OUTCOME[p.lastOutcome] ?? p.lastOutcome}
          {isNew && p.lastThreadId && (
            <>
              {" · "}
              <button
                type="button"
                className="text-primary focus-visible:ring-ring hit-44 relative rounded-sm font-medium outline-none hover:underline focus-visible:ring-2"
                onClick={() => onOpenThread(p.lastThreadId!)}
              >
                Open last run
              </button>
            </>
          )}
        </p>
      )}
    </div>
  );
}
