package thread

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/robfig/cron/v3"
)

// cronParser reads the classic five fields and nothing else: no seconds, no
// @daily descriptors. A schedule's zone is its own TimeZone, never a
// CRON_TZ prefix, so the zone shown is the zone it fires in.
var cronParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)

// ParseCron checks a five-field cron expression: minute hour day-of-month
// month day-of-week.
func ParseCron(expr string) error {
	_, err := parseCron(expr)
	return err
}

func parseCron(expr string) (*cron.SpecSchedule, error) {
	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, errors.New("cron must have 5 fields: minute hour day-of-month month day-of-week")
	}
	for _, f := range fields {
		if strings.HasPrefix(f, "@") || strings.Contains(f, "=") {
			return nil, errors.New("cron must have 5 fields: minute hour day-of-month month day-of-week")
		}
	}
	// The spec carries no zone (time.Local), which robfig reads as "the
	// zone of the time passed in": NextCron passes times in the schedule's
	// zone, and the gap check passes them in a fixed offset.
	spec, err := cronParser.Parse(strings.Join(fields, " "))
	if err != nil {
		return nil, fmt.Errorf("cron %q: %v", expr, err)
	}
	// Five plain fields always parse to a SpecSchedule.
	return spec.(*cron.SpecSchedule), nil
}

// NextCron is the first firing of expr strictly after `after`, read in zone.
//
// Daylight saving, which robfig gets wrong both ways on its own:
//   - A wall time the clock skips (02:30 on a spring-forward night) fires
//     once, at the instant the clock jumps (03:00 new time). robfig skips it,
//     so a daily schedule would miss that day.
//   - A wall time the clock repeats (01:30 on a fall-back night) fires on its
//     first pass only. robfig fires both, so a daily schedule would run twice.
//     An expression that matches every hour (*, */1, 0-23) is about cadence
//     rather than a time of day, so it keeps firing through the repeated
//     hour, as Vixie cron does with wildcard jobs.
func NextCron(expr, zone string, after time.Time) (time.Time, error) {
	spec, err := parseCron(expr)
	if err != nil {
		return time.Time{}, err
	}
	loc, err := LoadZone(zone)
	if err != nil {
		return time.Time{}, err
	}
	const allHours = 1<<24 - 1
	everyHour := spec.Hour&allHours == allHours
	t := after.In(loc)
	// Each pass skips one repeated wall time; a fall-back hour holds at most
	// 60 of them.
	for range 200 {
		n := spec.Next(t)
		if n.IsZero() {
			return time.Time{}, fmt.Errorf("cron %q never fires", expr)
		}
		if g, ok := gapFiring(spec, t, n); ok {
			return g, nil
		}
		if !everyHour && repeatedWallTime(n) {
			t = n
			continue
		}
		return n, nil
	}
	return time.Time{}, fmt.Errorf("cron %q never fires", expr)
}

// LoadZone is a schedule's zone: an IANA name, never "" or Local, which
// would mean whatever zone the server happens to run in.
func LoadZone(zone string) (*time.Location, error) {
	if zone == "" || zone == "Local" {
		return nil, errors.New("choose a valid IANA timezone")
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return nil, errors.New("choose a valid IANA timezone")
	}
	return loc, nil
}

// gapFiring is the first spring-forward jump in (after, next] that skipped a
// wall time the spec matches: that firing happens at the jump.
func gapFiring(spec cron.Schedule, after, next time.Time) (time.Time, bool) {
	t := after
	for {
		_, end := t.ZoneBounds()
		if end.IsZero() || end.After(next) {
			return time.Time{}, false
		}
		_, before := end.Add(-time.Nanosecond).Zone()
		_, now := end.Zone()
		if now > before {
			// The skipped wall times are the old offset's [end, end+gap).
			old := time.FixedZone("", before)
			from := end.In(old)
			for m := time.Duration(0); m < time.Duration(now-before)*time.Second; m += time.Minute {
				w := from.Add(m)
				if spec.Next(w.Add(-time.Second)).Equal(w) {
					return end, true
				}
			}
		}
		t = end
	}
}

// repeatedWallTime reports whether t is in the second pass of a fall-back
// hour: the wall clock already showed this time under the earlier offset.
func repeatedWallTime(t time.Time) bool {
	start, _ := t.ZoneBounds()
	if start.IsZero() {
		return false
	}
	_, before := start.Add(-time.Nanosecond).Zone()
	_, now := t.Zone()
	return before > now && t.Sub(start) < time.Duration(before-now)*time.Second
}
