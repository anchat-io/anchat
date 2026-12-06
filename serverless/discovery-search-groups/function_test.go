//go:build !wasip1

// discovery-search-groups leaves out the groups the caller blocked and — since
// The groups that ban the caller: to a banned person such a
// group does not exist, so it is not in the list, with no refusal in its place.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSearch_feat1190_aGroupThatBansTheCallerIsLeftOutForThatCaller(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""}]}`}

	out := oh.RunMain(t, main, `{"query":"whales","limit":5}`)

	if !strings.Contains(out, `"groups"`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("one search, answered with a list; got %s tx=%v", out, oh.Host.TxOps)
	}
	batch := oh.Host.TxOps[0]
	// MUTATION: the ban predicate dropped, or keyed on someone else than the
	// caller: the group is listed for the person it bans.
	if !strings.Contains(batch, "FROM group_bans gb") ||
		!strings.Contains(batch, "gb.user_id = ? AND gb.conversation_id = c.conversation_id") {
		t.Fatalf("the search leaves out the groups that ban the caller; batch %s", batch)
	}
	if !strings.Contains(batch, `"args":["%whales%","%whales%","%whales%","user-viewer","user-viewer",5]`) {
		t.Fatalf("the caller is the one asked about, for the block and for the ban; batch %s", batch)
	}
	// The personal-block exclusion of a group stays.
	if !strings.Contains(batch, "FROM group_blocks bg") {
		t.Fatalf("a group the caller blocked is still left out; batch %s", batch)
	}
}

// A failed read is said, never answered as "no groups".
func TestSearch_b11_aReadThatFailedIsRetryableNeverAnEmptyList(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{``}

	out := oh.RunMain(t, main, `{"query":"whales"}`)

	// MUTATION: the error dropped (`_ =`) — a gateway hiccup reads as no groups.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-read is not an empty list; got %s", out)
	}
}

// The person's text is matched as text, and a non-member is
// shown a public group's public columns by name, never `c.*` — its avatar key,
// settings and background are members' (executed in
// tests/specs/discovery-search-groups-sql.test.ts).
func TestSearch_b11_theQueryIsTextAndTheColumnsAreNamed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""}]}`}

	oh.RunMain(t, main, `{"query":"100%_off\\","limit":5}`)

	batch := oh.Host.TxOps[0]
	// MUTATION: the wildcards passed through — "_" lists every group.
	if !strings.Contains(batch, `"%100\\%\\_off\\\\%"`) || !strings.Contains(batch, `ESCAPE '\\'`) {
		t.Fatalf("the query's own %% and _ match themselves; batch %s", batch)
	}
	// MUTATION: SELECT c.* back.
	if strings.Contains(batch, "c.*") || strings.Contains(batch, "avatar_encryption_key") || strings.Contains(batch, "settings") {
		t.Fatalf("only the public columns are served; batch %s", batch)
	}
}
