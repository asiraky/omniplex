const minute = 60_000;
export const day = 24 * 60 * minute;
/** How far ahead a one-off can be set. Mirrors internal/thread/schedules.go. */
export const scheduleLimit = 30 * day;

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
  if (!Number.isFinite(at) || at <= now || at - now > scheduleLimit)
    return "Choose a time in the next 30 days.";
}
// Whether two instants fall on the same calendar day on the reader's clock.
export function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}
// A time on the reader's own clock, the way people say it: "3:40pm" today,
// "Thu 3:40pm" on any other day. The locale is for tests; the app passes none
// and gets the browser's.
export function shortTime(at: number, now = Date.now(), locale?: string): string {
  const parts = new Intl.DateTimeFormat(locale, {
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
  if (sameDay(at, now)) return time;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" }).format(at);
  return `${weekday} ${time}`;
}
