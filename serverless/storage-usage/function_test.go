//go:build !wasip1

// storage.usage tells the client how much of the caller's network storage is
// in use — exactly what the quota judges — and how much it released is still
// being removed from the network, and since when — so the card says so for
// exactly as long as it is true, instead of guessing with a timer.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The two reads
// are executed against a real SQLite in tests/specs/storage-usage-sql.test.ts
// (vectors_test.go).
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func asCaller(reads ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = append([]string{`[{"user_id":"user-1"}]`}, reads...)
}

// The reads in order: claimed, released-and-queued, marked, used.
func reads(claimed, queued, since, marked, used string) []string {
	return []string{`{"rows":[{"s":` + claimed + `}]}`, `{"rows":[{"s":` + queued + `,"since":` + since + `}]}`,
		`{"rows":[{"s":` + marked + `}]}`, `{"rows":[{"s":` + used + `}]}`}
}

func TestUsage_answersWhatIsUsedWhatIsBeingReleasedAndSinceWhen(t *testing.T) {
	asCaller(reads("40", "120", "29879165", "5", "300")...)

	ack := oh.RunMain(t, main, ``)

	// MUTATION: the releasing bytes dropped from the answer — the client
	// cannot tell a removal in progress from none, and falls back to a timer.
	// MUTATION: released bytes added to used — the bar says full while the
	// quota lets the user send.
	if !strings.Contains(ack, `"used_bytes":340`) || !strings.Contains(ack, `"releasing_bytes":125`) {
		t.Fatalf("used as the quota judges it, releasing as queued and marked; got %s", ack)
	}
	// MUTATION: the minute answered as is — the client reads 1970.
	if !strings.Contains(ack, `"releasing_since_ms":1792749900000`) {
		t.Fatalf("since, in unix ms; got %s", ack)
	}
}

func TestUsage_nothingBeingReleasedIsAnAnsweredZero(t *testing.T) {
	asCaller(reads("0", "0", "null", "0", "300")...)

	ack := oh.RunMain(t, main, ``)

	if !strings.Contains(ack, `"releasing_bytes":0`) || !strings.Contains(ack, `"releasing_since_ms":0`) {
		t.Fatalf("zero is an answer the server gave; got %s", ack)
	}
}

func TestUsage_releasingThatCannotBeReadIsRetryableNeverZero(t *testing.T) {
	asCaller(`{"rows":[{"s":40}]}`)

	ack := oh.RunMain(t, main, ``)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("an absent measurement is an error; got %s", ack)
	}
}

func TestUsage_theReadsAreTheCallersOwn(t *testing.T) {
	asCaller(reads("0", "0", "null", "0", "300")...)

	oh.RunMain(t, main, ``)

	for _, c := range oh.Host.Queries {
		// MUTATION: a user filter dropped — a caller reads others' bytes.
		if strings.Contains(c.Query, "file_erasures") && c.Args != `["user-1","user-1","user-1"]` {
			t.Fatalf("the caller's own queued bytes; got %s", c.Args)
		}
		if strings.Contains(c.Query, "ma.clearing_key IS NOT NULL") && c.Args != `["user-1"]` {
			t.Fatalf("the caller's own marked bytes; got %s", c.Args)
		}
	}
}

func TestUsage_aCallerWithNoAccountIsRefused(t *testing.T) {
	oh.ResetHost()
	ack := oh.RunMain(t, main, ``)
	if !strings.Contains(ack, `"AUTH_REQUIRED"`) {
		t.Fatalf("refused; got %s", ack)
	}
}

// A DM's files are claimed by their uploader and count in
// what it uses, as attachment-reserve's quota counts them.
func TestUsage_countsTheDMFilesTheCallerClaimed(t *testing.T) {
	asCaller(reads("50", "0", "null", "0", "300")...)
	ack := oh.RunMain(t, main, ``)
	// MUTATION: the claimed bytes left out — the card shows room the quota
	// will refuse.
	if !strings.Contains(ack, `"used_bytes":350`) {
		t.Fatalf("pinned and claimed together; got %s", ack)
	}
	asCaller(`not json`)
	if ack := oh.RunMain(t, main, ``); !strings.Contains(ack, `"STORAGE_ERROR"`) {
		t.Fatalf("a claimed sum not read is said, never zero; got %s", ack)
	}
}
