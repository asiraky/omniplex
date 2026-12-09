import { describe, expect, it } from "vitest";
import {
  absoluteCandidates,
  day,
  localDateTime,
  repeatLabel,
  shortTime,
  validateSchedule,
  zoneTag,
} from "./scheduleTime";

describe("scheduled local times", () => {
  it("resolves Brisbane independently of the host timezone", () => {
    expect(
      absoluteCandidates("2026-09-08T01:30", "Australia/Brisbane"),
    ).toEqual([Date.parse("2026-09-07T15:30:00Z")]);
  });
  it("rejects a spring DST gap and offers both autumn occurrences", () => {
    expect(absoluteCandidates("2026-03-08T02:30", "America/New_York")).toEqual(
      [],
    );
    expect(absoluteCandidates("2026-11-01T01:30", "America/New_York")).toEqual([
      Date.parse("2026-11-01T05:30:00Z"),
      Date.parse("2026-11-01T06:30:00Z"),
    ]);
  });
  it("handles half-hour DST changes", () => {
    expect(
      absoluteCandidates("2026-04-05T01:45", "Australia/Lord_Howe"),
    ).toHaveLength(2);
    expect(
      absoluteCandidates("2026-10-04T02:15", "Australia/Lord_Howe"),
    ).toEqual([]);
  });
  it("rejects invalid dates and keeps midnight on the right day", () => {
    expect(absoluteCandidates("2026-02-30T12:00", "UTC")).toEqual([]);
    expect(
      localDateTime(Date.parse("2026-09-07T14:00:00Z"), "Australia/Brisbane"),
    ).toBe("2026-09-08T00:00");
  });
  it("accepts only future instants within 30 elapsed days", () => {
    const now = 1000;
    expect(validateSchedule(now, now)).toBeTruthy();
    expect(validateSchedule(now + 1, now)).toBeUndefined();
    expect(validateSchedule(now + 29 * day, now)).toBeUndefined();
    expect(validateSchedule(now + 30 * day, now)).toBeUndefined();
    expect(validateSchedule(now + 30 * day + 1, now)).toBeTruthy();
    expect(validateSchedule(now + 31 * day, now)).toBeTruthy();
    expect(validateSchedule(NaN, now)).toBeTruthy();
  });
});

describe("short times", () => {
  const now = new Date(2026, 10, 11, 9, 0).getTime();
  it("gives today's time alone, with a lowercase day period", () => {
    expect(shortTime(new Date(2026, 10, 11, 15, 40).getTime(), now, { locale: "en-US" })).toBe("3:40pm");
    expect(shortTime(new Date(2026, 10, 11, 0, 5).getTime(), now, { locale: "en-US" })).toBe("12:05am");
  });
  it("names the weekday on any other day", () => {
    expect(shortTime(new Date(2026, 10, 12, 15, 40).getTime(), now, { locale: "en-US" })).toBe("Thu 3:40pm");
  });
  it("leaves a 24-hour clock alone", () => {
    expect(shortTime(new Date(2026, 10, 11, 15, 40).getTime(), now, { locale: "en-GB" })).toBe("15:40");
  });
  it("gives the date once a weekday would be ambiguous", () => {
    expect(shortTime(new Date(2026, 10, 24, 15, 40).getTime(), now, { locale: "en-US" })).toBe("Nov 24 3:40pm");
    expect(shortTime(new Date(2026, 9, 30, 15, 40).getTime(), now, { locale: "en-US" })).toBe("Oct 30 3:40pm");
  });
  it("reads the day and time in the given zone", () => {
    const at = Date.parse("2026-12-04T04:11:00Z");
    const brisbane = { locale: "en-US", timeZone: "Australia/Brisbane" };
    // 2:11pm in Brisbane; earlier the same Brisbane day, but the day before in UTC.
    expect(shortTime(at, Date.parse("2026-12-03T22:00:00Z"), brisbane)).toBe("2:11pm");
    expect(shortTime(at, Date.parse("2026-12-03T13:00:00Z"), brisbane)).toBe("Fri 2:11pm");
  });
});

describe("repeat labels", () => {
  it("reads the common cron shapes in words", () => {
    expect(repeatLabel("*/30 * * * *")).toBe("every 30 min");
    expect(repeatLabel("* * * * *")).toBe("every min");
    expect(repeatLabel("5 * * * *")).toBe("hourly");
    expect(repeatLabel("0 */4 * * *")).toBe("every 4 h");
    expect(repeatLabel("30 13 * * *")).toBe("daily");
    expect(repeatLabel("0 9 * * 1-5")).toBe("weekdays");
    expect(repeatLabel("0 9 * * 1")).toBe("weekly");
    expect(repeatLabel("0 9 1 * *")).toBe("monthly");
  });

  it("falls back to the expression when there is no plain reading", () => {
    expect(repeatLabel("0 9 * 6 *")).toBe("0 9 * 6 *");
    expect(repeatLabel("0,30 9-17 * * 1-5")).toBe("0,30 9-17 * * 1-5");
    expect(repeatLabel("*/0 * * * *")).toBe("*/0 * * * *");
    // Not a steady interval: */45 fires at :00 and :45.
    expect(repeatLabel("*/45 * * * *")).toBe("*/45 * * * *");
    expect(repeatLabel("0 */5 * * *")).toBe("0 */5 * * *");
    expect(repeatLabel("not cron")).toBe("not cron");
  });
});

describe("zone tags", () => {
  const at = Date.parse("2026-12-04T03:30:00Z");
  it("says nothing when the reader's clock agrees", () => {
    expect(zoneTag(at, "Australia/Brisbane", "Australia/Brisbane")).toBe("");
    // Same offset, different name: still the same clock.
    expect(zoneTag(at, "Australia/Brisbane", "Australia/Lindeman")).toBe("");
  });
  it("names the zone when the reader's clock differs", () => {
    expect(zoneTag(at, "UTC", "Australia/Brisbane")).toBe("UTC");
    expect(zoneTag(at, "Australia/Brisbane", "UTC")).toBe("GMT+10");
  });
});
