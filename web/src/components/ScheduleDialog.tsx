import { useEffect, useState } from "react";
import type { ScheduledPrompt } from "~/protocol";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import {
  absoluteCandidates,
  localDateTime,
  scheduleLabel,
  validateSchedule,
} from "~/lib/scheduleTime";

export type ScheduleInput = {
  text: string;
  dueAt: number;
  timeZone: string;
  title: string;
  /** Only on a repeating schedule, which stays repeating. */
  cron?: string;
};

const field = "h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm";

function zoneError(zone: string): string {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return "";
  } catch {
    return "Choose a valid IANA timezone, such as Australia/Brisbane.";
  }
}

/** When a schedule fires, as the dialog needs it: the problem with the
 * current input, if any, and the due time (or the reason there is none) at
 * the moment of saving. */
type Timing = {
  error: string;
  resolve: () => Pick<ScheduleInput, "dueAt" | "cron"> | string;
};

// The server parses the expression; this only catches the shape.
function repeatingTiming(cron: string, dueAt: number): Timing {
  return {
    error:
      cron.trim().split(/\s+/).length === 5
        ? ""
        : "A cron expression has 5 fields: minute hour day month weekday.",
    resolve: () => ({ dueAt, cron: cron.trim().split(/\s+/).join(" ") }),
  };
}

function RepeatingScheduleFields({
  cron,
  onChange,
}: {
  cron: string;
  onChange: (cron: string) => void;
}) {
  return (
    <label className="grid min-w-0 gap-1 text-sm">
      Repeats on (cron)
      <input
        className={`${field} font-mono`}
        value={cron}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0 9 * * 1-5"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      <span className="text-xs text-muted-foreground">
        minute hour day month weekday, in the timezone below.{" "}
        <code className="whitespace-nowrap">0 9 * * 1-5</code> is 9am on
        weekdays.
      </span>
    </label>
  );
}

type OneOff = ReturnType<typeof useOneOffDue>;

// A one-off's time: in a duration, or at a wall-clock time in the zone. The
// clock ticks only while active, so a relative time stays current.
function useOneOffDue(initial: number | undefined, zone: string, active: boolean) {
  const [kind, setKind] = useState<"relative" | "absolute">(
    initial === undefined ? "relative" : "absolute",
  );
  const [hours, setHours] = useState("1");
  const [minutes, setMinutes] = useState("0");
  const [wall, setWall] = useState(() =>
    localDateTime(initial ?? Date.now() + 3_600_000, zone),
  );
  const [fold, setFold] = useState("");
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  let candidates: number[] = [];
  try {
    candidates = absoluteCandidates(wall, zone);
  } catch {
    // An invalid zone; the dialog reports it.
  }
  const duration = (Number(hours) * 60 + Number(minutes)) * 60_000;
  const relative = kind === "relative";
  const dueAt = relative
    ? now + duration
    : candidates.length === 1
      ? candidates[0]
      : Number(fold) || NaN;
  const error =
    (relative && (Number(hours) < 0 || Number(minutes) < 0)
      ? "Enter a positive duration."
      : "") ||
    (!relative && candidates.length === 0
      ? "This local time does not exist. Choose another time."
      : "") ||
    (!relative && candidates.length > 1 && !fold
      ? "This time occurs twice. Choose which one."
      : "") ||
    validateSchedule(dueAt, now) ||
    "";
  return {
    kind,
    setKind,
    hours,
    setHours,
    minutes,
    setMinutes,
    wall,
    setWall: (value: string) => {
      setWall(value);
      setFold("");
    },
    fold,
    setFold,
    candidates,
    dueAt,
    error,
    resolve: () => {
      const at = relative ? Date.now() + duration : dueAt;
      return validateSchedule(at, Date.now()) ?? { dueAt: at };
    },
  };
}

function OneOffFields({ due }: { due: OneOff }) {
  return (
    <>
      <div className="flex gap-2">
        <Button
          variant={due.kind === "relative" ? "default" : "outline"}
          onClick={() => due.setKind("relative")}
        >
          In…
        </Button>
        <Button
          variant={due.kind === "absolute" ? "default" : "outline"}
          onClick={() => due.setKind("absolute")}
        >
          At a time
        </Button>
      </div>
      {due.kind === "relative" ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1 text-sm">
              Hours
              <input
                className={field}
                type="number"
                min="0"
                max="720"
                value={due.hours}
                onChange={(e) => due.setHours(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Minutes
              <input
                className={field}
                type="number"
                min="0"
                max="43200"
                value={due.minutes}
                onChange={(e) => due.setMinutes(e.target.value)}
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            {[30, 60, 120].map((n) => (
              <Button
                key={n}
                variant="outline"
                onClick={() => {
                  due.setHours(String(Math.floor(n / 60)));
                  due.setMinutes(String(n % 60));
                }}
              >
                {n < 60 ? `${n} minutes` : `${n / 60} hour${n > 60 ? "s" : ""}`}
              </Button>
            ))}
          </div>
        </>
      ) : (
        <label className="grid min-w-0 gap-1 text-sm">
          Date and time
          <input
            aria-label="Date and time"
            className={field}
            type="datetime-local"
            value={due.wall}
            onChange={(e) => due.setWall(e.target.value)}
          />
        </label>
      )}
    </>
  );
}

// Below the timezone: which of a repeated wall-clock time, and when it sends.
function OneOffSummary({
  due,
  zone,
  error,
}: {
  due: OneOff;
  zone: string;
  error: string;
}) {
  return (
    <>
      {due.kind === "absolute" && due.candidates.length > 1 && (
        <label className="grid gap-1 text-sm">
          Which occurrence?
          <select
            className={field}
            value={due.fold}
            onChange={(e) => due.setFold(e.target.value)}
          >
            <option value="">Choose an occurrence</option>
            {due.candidates.map((at) => (
              <option key={at} value={at}>
                {scheduleLabel(at, zone)}
              </option>
            ))}
          </select>
        </label>
      )}
      {!error && (
        <p className="text-sm">
          Sends {scheduleLabel(due.dueAt, zone)}
          <br />
          <span className="text-muted-foreground">{zone}</span>
        </p>
      )}
    </>
  );
}

export function ScheduleDialog({
  initialText,
  imageCount = 0,
  schedule,
  onClose,
  onSave,
}: {
  initialText: string;
  imageCount?: number;
  schedule?: ScheduledPrompt;
  onClose: () => void;
  onSave: (input: ScheduleInput) => Promise<void>;
}) {
  const [text, setText] = useState(initialText);
  const [title, setTitle] = useState(schedule?.title ?? "");
  // A repeating schedule is edited as its cron expression; it cannot become
  // a one-off here, nor a one-off a repeating one.
  const repeating = !!schedule?.cron;
  const [cron, setCron] = useState(schedule?.cron ?? "");
  const [zone, setZone] = useState(
    schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const oneOff = useOneOffDue(schedule?.dueAt, zone, !repeating);
  const timing = repeating
    ? repeatingTiming(cron, schedule?.dueAt ?? NaN)
    : oneOff;
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const error = zoneError(zone) || timing.error;
  async function save() {
    if (error || saving) return;
    const due = timing.resolve();
    if (typeof due === "string") {
      setFailure(due);
      return;
    }
    setSaving(true);
    setFailure("");
    try {
      await onSave({ text, timeZone: zone, title: title.trim(), ...due });
      onClose();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <SheetContent
        side="bottom"
        className="mx-auto max-h-[90dvh] max-w-lg overflow-y-auto rounded-t-xl p-4 pb-6"
        aria-describedby={undefined}
      >
        <SheetHeader className="p-0">
          <SheetTitle>
            {repeating
              ? "Edit repeating schedule"
              : schedule
                ? "Edit scheduled message"
                : "Schedule message"}
          </SheetTitle>
        </SheetHeader>
        <fieldset disabled={saving} className="contents">
          <label className="grid gap-1 text-sm">
            Title
            <input
              className={field}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Optional"
            />
          </label>
          <label className="grid gap-1 text-sm">
            Message
            <textarea
              aria-label="Scheduled message"
              className="min-h-24 w-full rounded-md border bg-background p-3"
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={saving}
            />
          </label>
          {!!imageCount && (
            <p className="text-xs text-muted-foreground">
              {imageCount} attached image(s) included
            </p>
          )}
          {repeating ? (
            <RepeatingScheduleFields cron={cron} onChange={setCron} />
          ) : (
            <OneOffFields due={oneOff} />
          )}
          <label className="grid gap-1 text-sm">
            Timezone
            <input
              className={field}
              value={zone}
              onChange={(e) => {
                setZone(e.target.value);
                oneOff.setFold("");
              }}
              placeholder="Australia/Brisbane"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
          {!repeating && <OneOffSummary due={oneOff} zone={zone} error={error} />}
          {(error || failure) && (
            <p role="alert" className="text-sm text-destructive">
              {failure || error}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {repeating
              ? "Your phone can be closed. The host must be awake. A firing missed by over an hour is skipped and the thread is told. A firing while the last one still waits is skipped."
              : "Up to 30 days ahead. Your phone can be closed. The host must be awake. If offline, it catches up within one hour; later messages are marked missed. Busy threads wait until free."}
          </p>
          <Button
            disabled={saving || !!error || (!text.trim() && !imageCount)}
            onClick={() => void save()}
          >
            {saving
              ? "Saving…"
              : schedule
                ? "Save changes"
                : "Schedule message"}
          </Button>
        </fieldset>
      </SheetContent>
    </Sheet>
  );
}
