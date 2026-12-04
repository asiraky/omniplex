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

// The server parses the expression; this only catches the shape.
function cronError(cron: string): string {
  return cron.trim().split(/\s+/).length === 5
    ? ""
    : "A cron expression has 5 fields: minute hour day month weekday.";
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
  const [kind, setKind] = useState<"relative" | "absolute">(
    schedule ? "absolute" : "relative",
  );
  const [zone, setZone] = useState(
    schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [hours, setHours] = useState("1");
  const [minutes, setMinutes] = useState("0");
  const [wall, setWall] = useState(() =>
    localDateTime(schedule?.dueAt ?? Date.now() + 3_600_000, zone),
  );
  const [fold, setFold] = useState("");
  const [now, setNow] = useState(Date.now());
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  let candidates: number[] = [];
  let zoneError = "";
  try {
    candidates = absoluteCandidates(wall, zone);
  } catch {
    zoneError = "Choose a valid IANA timezone, such as Australia/Brisbane.";
  }
  const duration = (Number(hours) * 60 + Number(minutes)) * 60_000;
  const dueAt = repeating
    ? (schedule?.dueAt ?? NaN)
    : kind === "relative"
      ? now + duration
      : candidates.length === 1
        ? candidates[0]
        : Number(fold) || NaN;
  const oneOffError =
    (kind === "relative" && (Number(hours) < 0 || Number(minutes) < 0)
      ? "Enter a positive duration."
      : "") ||
    (kind === "absolute" && candidates.length === 0
      ? "This local time does not exist. Choose another time."
      : "") ||
    (kind === "absolute" && candidates.length > 1 && !fold
      ? "This time occurs twice. Choose which one."
      : "") ||
    validateSchedule(dueAt, now);
  const error =
    zoneError || (repeating ? cronError(cron) : oneOffError);
  const field =
    "h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm";
  async function save() {
    if (error || saving) return;
    const at = kind === "relative" && !repeating ? Date.now() + duration : dueAt;
    const invalid = repeating ? "" : validateSchedule(at, Date.now());
    if (invalid) {
      setFailure(invalid);
      return;
    }
    setSaving(true);
    setFailure("");
    try {
      await onSave({
        text,
        dueAt: at,
        timeZone: zone,
        title: title.trim(),
        ...(repeating ? { cron: cron.trim().split(/\s+/).join(" ") } : {}),
      });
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
            <label className="grid min-w-0 gap-1 text-sm">
              Repeats on (cron)
              <input
                className={`${field} font-mono`}
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                placeholder="0 9 * * 1-5"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="text-xs text-muted-foreground">
                minute hour day month weekday, in the timezone below. 0 9 * *
                1-5 is 9am on weekdays.
              </span>
            </label>
          ) : (
            <>
            <div className="flex gap-2">
              <Button
                variant={kind === "relative" ? "default" : "outline"}
                onClick={() => setKind("relative")}
              >
                In…
              </Button>
              <Button
                variant={kind === "absolute" ? "default" : "outline"}
                onClick={() => setKind("absolute")}
              >
                At a time
              </Button>
            </div>
            {kind === "relative" ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className="grid gap-1 text-sm">
                    Hours
                    <input
                      className={field}
                      type="number"
                      min="0"
                      max="720"
                      value={hours}
                      onChange={(e) => setHours(e.target.value)}
                    />
                  </label>
                  <label className="grid gap-1 text-sm">
                    Minutes
                    <input
                      className={field}
                      type="number"
                      min="0"
                      max="43200"
                      value={minutes}
                      onChange={(e) => setMinutes(e.target.value)}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap gap-2">
                  {[30, 60, 120].map((n) => (
                    <Button
                      key={n}
                      variant="outline"
                      onClick={() => {
                        setHours(String(Math.floor(n / 60)));
                        setMinutes(String(n % 60));
                      }}
                    >
                      {n < 60
                        ? `${n} minutes`
                        : `${n / 60} hour${n > 60 ? "s" : ""}`}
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
                  value={wall}
                  onChange={(e) => {
                    setWall(e.target.value);
                    setFold("");
                  }}
                />
              </label>
            )}
            </>
          )}
          <label className="grid gap-1 text-sm">
            Timezone
            <input
              className={field}
              value={zone}
              onChange={(e) => {
                setZone(e.target.value);
                setFold("");
              }}
              placeholder="Australia/Brisbane"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
          {!repeating && kind === "absolute" && candidates.length > 1 && (
            <label className="grid gap-1 text-sm">
              Which occurrence?
              <select
                className={field}
                value={fold}
                onChange={(e) => setFold(e.target.value)}
              >
                <option value="">Choose an occurrence</option>
                {candidates.map((at) => (
                  <option key={at} value={at}>
                    {scheduleLabel(at, zone)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!error && !repeating && (
            <p className="text-sm">
              Sends {scheduleLabel(dueAt, zone)}
              <br />
              <span className="text-muted-foreground">{zone}</span>
            </p>
          )}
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
