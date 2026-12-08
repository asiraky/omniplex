package publicshare

import "time"

// NoBackoff makes retries instant for the test and puts the delay back
// after.
func NoBackoff(cleanup func(func())) {
	old := retryBackoff
	retryBackoff = time.Duration(0)
	cleanup(func() { retryBackoff = old })
}
