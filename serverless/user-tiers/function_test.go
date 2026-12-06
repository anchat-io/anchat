//go:build !wasip1

// user.tiers answers only for the ids the caller is related to: an id outside the relation is counted and left
// out — never answered FREE.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestTiers_bug1039_answersOnlyForTheRelatedAndCountsTheRest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"caller"}]`, // who the wallet is
		`[{"user_id":"friend"}]`, // the relation: friend only
		`{"rows":[{"user_id":"friend","preferences":"","sub_tier":"PREMIUM"}]}`, // the tiers, one read
	}
	out := oh.RunMain(t, main, `{"user_ids":["friend","stranger","stranger2"]}`)

	// MUTATION: answering every id (the old behaviour) puts "stranger" in tiers as FREE.
	if !strings.Contains(out, `"friend":"PREMIUM"`) || !strings.Contains(out, `"dropped":2`) {
		t.Fatalf("want friend PREMIUM and 2 dropped, got %s", out)
	}
	if strings.Contains(out, "stranger") {
		t.Fatalf("a dropped id is not answered at all, not even as FREE: %s", out)
	}
	// The tiers are read for the related id only.
	for _, q := range oh.Host.Queries[2:] {
		if strings.Contains(q.Args, "stranger") {
			t.Fatalf("the tier of a dropped id was read: %s", q.Args)
		}
	}
}

func TestTiers_bug1039_nothingRelatedReadsNoTier(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, `[]`}
	out := oh.RunMain(t, main, `{"user_ids":["stranger"]}`)
	if !strings.Contains(out, `"tiers":{}`) || !strings.Contains(out, `"dropped":1`) || len(oh.Host.Queries) != 2 {
		t.Fatalf("got %s after %d reads", out, len(oh.Host.Queries))
	}
}

func TestTiers_bug1039_anUnreadableRelationIsAStorageErrorNotEveryoneDropped(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, ``}
	out := oh.RunMain(t, main, `{"user_ids":["friend"]}`)
	// MUTATION: treating the failed read as no rows answers {tiers:{}, dropped:1}, a lie.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("got %s", out)
	}
}

func TestTiers_bug1039_aSessionIsStillRequired(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, `{"user_ids":["friend"]}`)
	if !strings.Contains(out, `"AUTH_REQUIRED"`) || len(oh.Host.Queries) != 0 {
		t.Fatalf("got %s", out)
	}
}

// A failed tier read is said, never every account FREE.
func TestTiers_U9_aFailedReadIsAnErrorNeverFree(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"caller"}]`,
		`[{"user_id":"friend"}]`,
		`{"error":"leader lost"}`,
	}
	out := oh.RunMain(t, main, `{"user_ids":["friend"]}`)
	// MUTATION: ResolveTiersForUsers — a paying contact drawn and gated as Free.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, "FREE") {
		t.Fatalf("an error, no tier; got %s", out)
	}
}
