//go:build !wasip1

// storage.usage tells the client how much of the caller's network storage is
// in use and how much of that a "Free up space" is still releasing — so the
// card says "freeing up space" for exactly as long as it is true, instead of
// guessing with a timer.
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

func TestUsage_answersWhatIsUsedAndWhatIsBeingReleased(t *testing.T) {
	asCaller(`{"rows":[{"s":0}]}`, `{"rows":[{"released":0,"releasing":0}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":120}]}`)

	ack := oh.RunMain(t, main, ``)

	// MUTATION: the releasing bytes dropped from the answer — the client
	// cannot tell a clearing in progress from one that never ran, and falls
	// back to a timer.
	if !strings.Contains(ack, `"used_bytes":300`) || !strings.Contains(ack, `"releasing_bytes":120`) {
		t.Fatalf("used and releasing, each as the server read it; got %s", ack)
	}
}

// A DM's or a private group's file released by its claim is
// still pinned until its unpin deletes the claim: used, and being released
// while a "Free up space" job that names it is owed.
func TestUsage_releasedClaimsCountAsUsedAndBeingReleasedUntilReclaimed(t *testing.T) {
	asCaller(`{"rows":[{"s":40}]}`, `{"rows":[{"released":9,"releasing":7}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":120}]}`)

	ack := oh.RunMain(t, main, ``)

	// MUTATION: the released claims left out — the card shows a DM file freed
	// while the storage network still holds it, and "X left" never counts it.
	// MUTATION: a claim no owed clearing names counted as being released — a
	// given-up job leaves the card "freeing" for ever.
	if !strings.Contains(ack, `"used_bytes":349`) || !strings.Contains(ack, `"releasing_bytes":127`) {
		t.Fatalf("every released claim used, those an owed clearing names being released; got %s", ack)
	}
	var q oh.SQLCall
	for _, c := range oh.Host.Queries {
		if strings.Contains(c.Query, "fc.released_min IS NOT NULL") {
			q = c
		}
	}
	// MUTATION: the user filter dropped — a caller counts others' files.
	// MUTATION: the owed-job condition dropped — see above.
	if !strings.Contains(q.Query, "fc.user_id = ?") || !strings.Contains(q.Query, "FROM fanout_owed o") ||
		q.Args != `["user-1"]` {
		t.Fatalf("the caller's own released claims; got %q %s", q.Query, q.Args)
	}
}

func TestUsage_releasedClaimsThatCannotBeReadAreRetryableNeverZero(t *testing.T) {
	asCaller(`{"rows":[{"s":40}]}`)

	ack := oh.RunMain(t, main, ``)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("an absent measurement is an error; got %s", ack)
	}
}

func TestUsage_nothingBeingReleasedIsAnAnsweredZero(t *testing.T) {
	asCaller(`{"rows":[{"s":0}]}`, `{"rows":[{"released":0,"releasing":0}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":0}]}`)

	ack := oh.RunMain(t, main, ``)

	if !strings.Contains(ack, `"releasing_bytes":0`) {
		t.Fatalf("zero is an answer the server gave; got %s", ack)
	}
}

func TestUsage_releasingIsTheCallersOwnMarkedBytesOfAClearingStillOwed(t *testing.T) {
	asCaller(`{"rows":[{"s":0}]}`, `{"rows":[{"released":0,"releasing":0}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":120}]}`)

	oh.RunMain(t, main, ``)

	var q oh.SQLCall
	for _, c := range oh.Host.Queries {
		if strings.Contains(c.Query, "ma.clearing_key IS NOT NULL") {
			q = c
		}
	}
	// MUTATION: the sender filter dropped — a caller reads others' media.
	// MUTATION: `unpinned_at IS NULL` dropped — released rows still count, and
	// the card never finishes. MUTATION: the owed-job condition dropped — a
	// clearing whose job was given up leaves the card waiting for ever.
	for _, want := range []string{"m.sender_id = ?", "ma.unpinned_at IS NULL", "FROM fanout_owed", "o.kind = 'job'"} {
		if !strings.Contains(q.Query, want) {
			t.Fatalf("the releasing read lacks %q; got %q", want, q.Query)
		}
	}
	if q.Args != `["user-1"]` {
		t.Fatalf("the caller's own; got %s", q.Args)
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
	asCaller(`{"rows":[{"s":50}]}`, `{"rows":[{"released":0,"releasing":0}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":0}]}`)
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
