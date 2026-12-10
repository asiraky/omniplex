const minute = 60_000;
export const day = 24 * 60 * minute;
/** How far ahead a one-off can be set. Mirrors internal/thread/schedules.go. */
export const scheduleHorizon = 30 * day;

export function localDateTime(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  // Intl always emits these parts for the options above. If an engine ever
  // left one out, the result fails the wall-clock format check downstream and
  // reads as "no such time" rather than crashing the dialog.
  const value = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}`;
}

// Find actual instants for a wall-clock minute. A DST gap has none; a fold
// has two. Never let Date silently normalize a nonexistent or repeated time.
export function absoluteCandidates(value: string, timeZone: string): number[] {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return [];
  const wall = Date.parse(`${value}:00Z`);
  if (!Number.isFinite(wall)) return [];
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const instant = wall + hours * 60 * minute;
    offsets.add(
      Date.parse(`${localDateTime(instant, timeZone)}:00Z`) - instant,
    );
  }
  return [...offsets]
    .map((offset) => wall - offset)
    .filter((at) => localDateTime(at, timeZone) === value)
    .sort((a, b) => a - b);
}
export function scheduleLabel(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  }).format(at);
}
export function validateSchedule(at: number, now: number): string | undefined {
  if (!Number.isFinite(at) || at <= now || at - now > scheduleHorizon)
    return "Choose a time in the next 30 days.";
}
// Whether two instants fall on the same calendar day: on the reader's clock,
// or in timeZone when given.
export function sameDay(a: number, b: number, timeZone?: string): boolean {
  if (timeZone)
    return localDateTime(a, timeZone).slice(0, 10) === localDateTime(b, timeZone).slice(0, 10);
  return new Date(a).toDateString() === new Date(b).toDateString();
}
// A time the way people say it: "3:40pm" today, "Thu 3:40pm" within the
// week either side, "Dec 24 3:40pm" further out, where a weekday alone would
// be ambiguous. On the reader's clock unless timeZone is given; no zone
// suffix, so a caller showing another zone names it alongside. The locale is
// for tests; the app passes none and gets the browser's.
export function shortTime(
  at: number,
  now = Date.now(),
  { locale, timeZone }: { locale?: string; timeZone?: string } = {},
): string {
  const parts = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).formatToParts(at);
  const time = parts
    .filter(
      (p, i) =>
        !(p.type === "literal" && !p.value.trim() && parts[i + 1]?.type === "dayPeriod"),
    )
    .map((p) => (p.type === "dayPeriod" ? p.value.toLowerCase() : p.value))
    .join("");
  if (sameDay(at, now, timeZone)) return time;
  const date = new Intl.DateTimeFormat(
    locale,
    Math.abs(at - now) < 6 * day
      ? { timeZone, weekday: "short" }
      : { timeZone, month: "short", day: "numeric" },
  ).format(at);
  return `${date} ${time}`;
}
// A cron rule the way people say it, for the one-line schedule summary:
// "every 30 min", "daily", "weekdays". The time of day is shown beside it as
// the next firing, so it is left out here. Anything without a plain reading
// comes back as the expression itself.
export function repeatLabel(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return cron;
  const [min, hour, dom, mon, dow] = fields;
  const num = (f: string) => /^\d+$/.test(f);
  const step = (f: string) => (/^\*\/\d+$/.test(f) ? Number(f.slice(2)) : 0);
  if (dom !== "*" || mon !== "*") {
    return num(min) && num(hour) && num(dom) && mon === "*" && dow === "*"
      ? "monthly"
      : cron;
  }
  if (hour === "*" && dow === "*") {
    if (min === "*") return "every min";
    // */45 fires at :00 and :45, so only a step that divides the hour is
    // a steady interval; likewise for hours and the day.
    if (step(min) && 60 % step(min) === 0) return `every ${step(min)} min`;
    if (num(min)) return "hourly";
  }
  if (num(min) && step(hour) && 24 % step(hour) === 0 && dow === "*")
    return `every ${step(hour)} h`;
  if (num(min) && num(hour)) {
    if (dow === "*") return "daily";
    if (dow === "1-5") return "weekdays";
    if (num(dow)) return "weekly";
  }
  return cron;
}
// The zone to name beside a time shown in timeZone, or "" when the reader's
// clock reads the same there. reader is for tests; the app passes none and
// gets the browser's.
export function zoneTag(
  at: number,
  timeZone: string,
  reader = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (localDateTime(at, timeZone) === localDateTime(at, reader)) return "";
  return (
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value ?? timeZone
  );
}
// A schedule's time, in its own zone, named when the reader's clock differs.
export function scheduleAt(
  p: { dueAt: number; timeZone: string },
  now: number,
): string {
  const zone = zoneTag(p.dueAt, p.timeZone);
  return shortTime(p.dueAt, now, { timeZone: p.timeZone }) + (zone && ` ${zone}`);
}
