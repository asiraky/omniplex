package thread

import (
	"slices"
	"testing"
	"time"
)

// firings is the next n firings of expr in zone after the wall time from.
func firings(t *testing.T, expr, zone, from string, n int) []time.Time {
	t.Helper()
	loc, err := time.LoadLocation(zone)
	if err != nil {
		t.Fatal(err)
	}
	at, err := time.ParseInLocation("2006-01-02 15:04", from, loc)
	if err != nil {
		t.Fatal(err)
	}
	var out []time.Time
	for range n {
		next, err := NextCron(expr, zone, at)
		if err != nil {
			t.Fatal(err)
		}
		if !next.After(at) {
			t.Fatalf("next %v is not after %v", next, at)
		}
		out = append(out, next.In(loc))
		at = next
	}
	return out
}

func walls(ts []time.Time) []string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = t.Format("2006-01-02 15:04 MST")
	}
	return out
}

func sameWalls(t *testing.T, got []time.Time, want ...string) {
	t.Helper()
	g := walls(got)
	if len(g) != len(want) {
		t.Fatalf("firings = %v, want %v", g, want)
	}
	for i := range want {
		if g[i] != want[i] {
			t.Fatalf("firings = %v, want %v", g, want)
		}
	}
}

// A daily time fires once a day at that wall time in its zone, through both
// daylight-saving changes: on the night the clock skips it, it fires as the
// clock jumps; on the night the clock repeats it, it fires once.
func TestNextCronDailyAcrossDaylightSaving(t *testing.T) {
	// New York springs forward at 02:00 on 8 March 2026.
	sameWalls(t, firings(t, "30 2 * * *", "America/New_York", "2026-03-06 12:00", 4),
		"2026-03-07 02:30 EST", "2026-03-08 03:00 EDT", "2026-03-09 02:30 EDT", "2026-03-10 02:30 EDT")
	// ...and falls back at 02:00 on 1 November 2026, repeating 01:00-01:59.
	sameWalls(t, firings(t, "30 1 * * *", "America/New_York", "2026-10-30 12:00", 4),
		"2026-10-31 01:30 EDT", "2026-11-01 01:30 EDT", "2026-11-02 01:30 EST", "2026-11-03 01:30 EST")
	// Sydney's changes run the other way round the year.
	sameWalls(t, firings(t, "30 2 * * *", "Australia/Sydney", "2026-10-03 12:00", 3),
		"2026-10-04 03:00 AEDT", "2026-10-05 02:30 AEDT", "2026-10-06 02:30 AEDT")
	sameWalls(t, firings(t, "30 2 * * *", "Australia/Sydney", "2026-04-03 12:00", 3),
		"2026-04-04 02:30 AEDT", "2026-04-05 02:30 AEDT", "2026-04-06 02:30 AEST")
	// A time clear of the change keeps its wall time as the offset moves.
	sameWalls(t, firings(t, "0 9 * * 1-5", "Australia/Sydney", "2026-10-01 12:00", 3),
		"2026-10-02 09:00 AEST", "2026-10-05 09:00 AEDT", "2026-10-06 09:00 AEDT")
}

// An hourly cadence keeps its cadence through both changes: every firing an
// hour after the last, the repeated hour included.
func TestNextCronHourlyKeepsCadenceAcrossDaylightSaving(t *testing.T) {
	for _, from := range []string{"2026-03-08 00:30", "2026-11-01 00:30"} {
		got := firings(t, "0 * * * *", "America/New_York", from, 4)
		for i := 1; i < len(got); i++ {
			if d := got[i].Sub(got[i-1]); d != time.Hour {
				t.Fatalf("from %s: firings %v are not an hour apart", from, walls(got))
			}
		}
	}
}

func TestParseCron(t *testing.T) {
	for _, ok := range []string{"*/15 9-17 * * 1-5", "0 2 1 * *", " 0  9 * * * "} {
		if err := ParseCron(ok); err != nil {
			t.Errorf("ParseCron(%q) = %v", ok, err)
		}
	}
	for _, bad := range []string{"", "@daily", "* * * *", "0 0 * * * *", "CRON_TZ=UTC 0 * * *", "61 * * * *", "0 9 * * mon-xyz"} {
		if err := ParseCron(bad); err == nil {
			t.Errorf("ParseCron(%q) accepted", bad)
		}
	}
	if _, err := NextCron("0 0 30 2 *", "UTC", time.Now()); err == nil {
		t.Error("a cron that never fires was given a next firing")
	}
	if _, err := NextCron("0 9 * * *", "Mars/Olympus", time.Now()); err == nil {
		t.Error("an unknown zone was accepted")
	}
}

// An hour field that matches every hour, however it is written, keeps the
// hourly cadence through the repeated hour, as "*" does.
func TestNextCronEveryHourSpelledOutMatchesWildcardAcrossFallBack(t *testing.T) {
	want := walls(firings(t, "0 * * * *", "America/New_York", "2026-11-01 00:30", 4))
	for _, expr := range []string{"0 */1 * * *", "0 0-23 * * *"} {
		if got := walls(firings(t, expr, "America/New_York", "2026-11-01 00:30", 4)); !slices.Equal(got, want) {
			t.Fatalf("%s fires %v, want %v as 0 * * * *", expr, got, want)
		}
	}
}
