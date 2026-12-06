//go:build !wasip1

// users.reconcile tells the vanish of an account only to an account related to
// it. The relation surviving a vanish is
// proved against a real SQLite in tests/specs/related-users-sql.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestReconcile_bug1039_tellsTheVanishOfARelatedPeerAndDropsTheRest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"caller"}]`,                  // who the wallet is
		`[{"user_id":"peer"},{"user_id":"live"}]`, // the relation
		`[{"user_id":"peer"}]`,                    // the tombstoned among them
	}
	out := oh.RunMain(t, main, `{"user_ids":["peer","live","stranger","vanished-stranger"]}`)

	// MUTATION: no relation gate answers "vanished-stranger" if it is tombstoned.
	if !strings.Contains(out, `"purged":["peer"]`) || !strings.Contains(out, `"dropped":2`) {
		t.Fatalf("want peer purged and 2 dropped, got %s", out)
	}
	last := oh.Host.Queries[len(oh.Host.Queries)-1]
	if strings.Contains(last.Args, "stranger") {
		t.Fatalf("the tombstone read asked about a dropped id: %s", last.Args)
	}
}

func TestReconcile_bug1039_noRelatedIdReadsNoTombstone(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, `[]`}
	out := oh.RunMain(t, main, `{"user_ids":["stranger"]}`)
	if !strings.Contains(out, `"purged":[]`) || !strings.Contains(out, `"dropped":1`) || len(oh.Host.Queries) != 2 {
		t.Fatalf("got %s after %d reads", out, len(oh.Host.Queries))
	}
}

func TestReconcile_bug1039_anUnreadableRelationOrTombstoneIsAStorageError(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, ``}
	out := oh.RunMain(t, main, `{"user_ids":["peer"]}`)
	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("relation: got %s", out)
	}

	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, `[{"user_id":"peer"}]`, ``}
	out = oh.RunMain(t, main, `{"user_ids":["peer"]}`)
	// MUTATION: ignoring the read's result answers purged:[] for a peer that vanished.
	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("tombstones: got %s", out)
	}
}
