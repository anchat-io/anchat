//go:build !wasip1

// A sender's `sent_at` is where readers' cursors stand; a date far ahead of
// now would pin every cursor that reads it.
package oramahost

import (
	"testing"
	"time"
)

var serverNow = time.Date(2026, 9, 24, 12, 0, 0, 0, time.UTC)

func TestSentAtProblem(t *testing.T) {
	cases := []struct {
		name, sentAt string
		ok           bool
	}{
		{"now", "2026-09-24T12:00:00.000Z", true},
		{"a clock a few minutes fast", "2026-09-24T12:09:59.999Z", true},
		{"written offline yesterday", "2026-09-23T08:00:00.000Z", true},
		{"missing", "", false},
		{"past the lead", "2026-09-24T12:10:00.001Z", false},
		{"the year 9999", "9999-12-31T23:59:59.999Z", false},
		{"sorts after any date", "~", false},
		{"no milliseconds", "2026-09-24T12:00:00Z", false},
		{"an offset instead of Z", "2026-09-24T12:00:00.000+00:00", false},
		{"not a date", "2026-13-45T99:00:00.000Z", false},
	}
	for _, c := range cases {
		got := SentAtProblem(c.sentAt, serverNow)
		if (got == "") != c.ok {
			t.Errorf("%s (%q): got %q, want ok=%v", c.name, c.sentAt, got, c.ok)
		}
	}
}
