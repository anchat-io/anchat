package oramahost

// The one spelling of a time that anything signed may carry — the Go side of `src/data/crypto/v2/strictTime.ts`.
//
// Every time in a roster link and a device credential is ISO-8601 UTC with
// milliseconds, exactly `YYYY-MM-DDTHH:MM:SS.sssZ`, the form JavaScript's
// `toISOString` writes. With one spelling, text order is time order (fixed
// width, most significant field first), so stored times compare in SQL — and
// a time no reader can misread two ways.

import (
	"errors"
	"time"
)

const strictTimeLayout = "2006-01-02T15:04:05.000Z"

// The protocol's bounds (rosterPolicy.ts). Verifiers hold every link to them
// with `≤`, never `=`, so a build that mints shorter lifetimes still verifies.
const (
	CredentialTTLMs        int64 = 90 * 24 * 60 * 60 * 1000
	RosterTTLMs            int64 = 30 * 24 * 60 * 60 * 1000
	CredentialWindowSkewMs int64 = 5 * 60 * 1000
	// How far after the database clock a link's `issued_at` may be.
	IssuedAtFutureSkewMs int64 = 5 * 60 * 1000
)

var errNotStrictTime = errors.New("not YYYY-MM-DDTHH:MM:SS.sssZ")

// ParseStrictTime returns milliseconds since the epoch, or an error for any
// other spelling — including an impossible date, which the round trip catches.
func ParseStrictTime(v string) (int64, error) {
	if len(v) != len(strictTimeLayout) {
		return 0, errNotStrictTime
	}
	for i := 0; i < len(v); i++ {
		c, want := v[i], strictTimeLayout[i]
		isDigitSlot := want >= '0' && want <= '9'
		if isDigitSlot {
			if c < '0' || c > '9' {
				return 0, errNotStrictTime
			}
		} else if c != want {
			return 0, errNotStrictTime
		}
	}
	t, err := time.Parse(strictTimeLayout, v)
	if err != nil {
		return 0, errNotStrictTime
	}
	if t.UTC().Format(strictTimeLayout) != v {
		return 0, errNotStrictTime
	}
	return t.UnixMilli(), nil
}

// FormatStrictTime is the one spelling of an instant.
func FormatStrictTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format(strictTimeLayout)
}
