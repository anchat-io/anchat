//go:build !wasip1

// events-footprint answers counts of the events log and nothing of its content.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1790000000000)

func reads(results string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.BatchResults = []string{results}
}

const answered = `{"results":[` +
	`{"rows":[{"type":"message.new","kind":"conversation","rows":3,"bytes":6600,"avg_bytes":2200},` +
	`{"type":"message.notice","kind":"feed","rows":30,"bytes":9000,"avg_bytes":300}]},` +
	`{"rows":[{"messages":3,"copies_per_message":11,"bytes_per_message":5200}]},` +
	`{"rows":[{"rows":120,"bytes":40000}]}]}`

func TestFootprint_readsTheWindowAndTheWholeLog_inOneBatch(t *testing.T) {
	reads(answered)

	out := oh.RunMain(t, main, `{"hours":24}`)

	for _, want := range []string{`"ok":true`, `"hours":24`, `"since_ms":1789913600000`,
		`"kind":"feed"`, `"copies_per_message":11`, `"bytes_per_message":5200`, `"bytes":40000`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("one batch: the three reads see the same log; got %d", len(oh.Host.TxOps))
	}
	batch := oh.Host.TxOps[0]
	// MUTATION: a read that hands out what the log holds — a payload or a topic.
	for _, banned := range []string{"SELECT data", "SELECT topic", "SELECT *", "INSERT", "UPDATE", "DELETE"} {
		if strings.Contains(batch, banned) {
			t.Fatalf("the reads count; they never select %q: %s", banned, batch)
		}
	}
	// The window is the request's, ending now.
	if !strings.Contains(batch, "1789913600000") {
		t.Fatalf("the window starts %d hours before now: %s", 24, batch)
	}
}

func TestFootprint_refusesAWindowPastTheLog(t *testing.T) {
	for _, body := range []string{`{"hours":0}`, `{"hours":169}`, `{}`} {
		reads(answered)
		// MUTATION: a window of 0 or past the 7-day log answered as if it held data.
		if out := oh.RunMain(t, main, body); !strings.Contains(out, "VALIDATION_FAILED") {
			t.Fatalf("%s is refused: %s", body, out)
		}
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s reads nothing", body)
		}
	}
}

func TestFootprint_aFailedReadIsSaid(t *testing.T) {
	reads(`{"results":[{"rows":[]},{"rows":[]},{"rows":[]}]}`)
	// MUTATION: totals missing answered as zeros — an absent measurement is not 0.
	if out := oh.RunMain(t, main, `{"hours":1}`); !strings.Contains(out, "STORAGE_ERROR") {
		t.Fatalf("a read with no totals is an error: %s", out)
	}
}
