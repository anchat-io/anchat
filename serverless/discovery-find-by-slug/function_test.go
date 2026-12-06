//go:build !wasip1

// The group preview behind a link must carry the group's join policy.
//
// The Public Groups list and the preview are two doors into the same group. The
// list is fed by discovery-search-groups (SELECT c.*), so it knew which tiers a
// group admits and locked the button. This function had its own hand-written
// projection without join_allowed_tiers, so the preview offered "Request to
// Join" to every tier. The server still refused the request — but only after the
// app had told the user it was pending.
//
// The fix is additive, and the second test is why that matters: a non-member who
// opens a link must keep seeing exactly what they see today.
//
// RULE FOR THIS FILE: every assertion traces to that shipped bug or to a
// contract the source states.
package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const vipOnlyGroupRow = `{"results":[{"rows":[{
	"conversation_id":"group-1","conversation_type":"GROUP",
	"name":"Whales","description":"private text","public_description":"For VIPs",
	"avatar_url":"cid-private","public_avatar_cid":"cid-public","is_public":1,
	"screenshot_block_enabled":1,"slug":"whales","status":"ACTIVE",
	"join_allowed_tiers":"VIP",
	"created_by":"user-owner","created_at":"2026-09-01T00:00:00.000Z"
}],"error":""},{"rows":[{"c":7}],"error":""}]}`

// scriptGroupLookup scripts the reads the function makes, in order: the
// caller's wallet → user_id (v1), then the group by slug and its member count
// (one batch).
func scriptGroupLookup() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{vipOnlyGroupRow}
}

// runFindBySlug feeds a request to main() and returns the acked result. main()
// reads stdin and acks on stdout, so both are swapped for pipes around the call.
func runFindBySlug(t *testing.T, slug string) map[string]interface{} {
	t.Helper()
	inR, inW, err := os.Pipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	defer inR.Close()
	defer outR.Close()
	origIn, origOut := os.Stdin, os.Stdout
	os.Stdin, os.Stdout = inR, outW
	defer func() { os.Stdin, os.Stdout = origIn, origOut }()

	if _, err := io.WriteString(inW, `{"slug":"`+slug+`"}`); err != nil {
		t.Fatalf("write request: %v", err)
	}
	inW.Close()
	main()
	outW.Close()

	raw, err := io.ReadAll(outR)
	if err != nil {
		t.Fatalf("read ack: %v", err)
	}
	var ack struct {
		Ok     bool                   `json:"ok"`
		Result map[string]interface{} `json:"result"`
	}
	if err := json.Unmarshal(raw, &ack); err != nil || !ack.Ok {
		t.Fatalf("expected an ok ack, got %q", raw)
	}
	return ack.Result
}

func TestFindBySlug_carriesTheJoinPolicy(t *testing.T) {
	scriptGroupLookup()

	result := runFindBySlug(t, "whales")

	conv, _ := result["conversation"].(map[string]interface{})
	if got := conv["join_allowed_tiers"]; got != "VIP" {
		t.Fatalf("the preview must receive the join policy the list already has; got %v", got)
	}
	// The scripted host returns whatever rows it is given, so the response alone
	// cannot prove the column is actually read. The SQL must select it.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "join_allowed_tiers") {
		t.Fatalf("the slug lookup must select join_allowed_tiers; batch was %v", oh.Host.TxOps)
	}
}

func TestFindBySlug_keepsEverythingTheLinkPreviewShows(t *testing.T) {
	scriptGroupLookup()

	result := runFindBySlug(t, "whales")

	conv, _ := result["conversation"].(map[string]interface{})
	// The fields src/app/g/[slug].tsx renders for a non-member today.
	want := map[string]interface{}{
		"conversation_id":          "group-1",
		"name":                     "Whales",
		"slug":                     "whales",
		"description":              "private text",
		"public_description":       "For VIPs",
		"avatar_url":               "cid-private",
		"public_avatar_cid":        "cid-public",
		"is_public":                float64(1),
		"screenshot_block_enabled": float64(1),
	}
	for field, value := range want {
		if conv[field] != value {
			t.Errorf("link preview field %q: got %v, want %v", field, conv[field], value)
		}
	}
	if result["member_count"] != float64(7) {
		t.Errorf("member_count: got %v, want 7", result["member_count"])
	}
}

// "The read failed" and "no such group" are two facts: the preview turned a failed lookup into "This group doesn't
// exist", and a failed member count into a group of nobody.
func TestFindBySlug_aFailedLookupIsAnErrorNotAMissingGroup(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":"disk I/O error"}]}`}

	out := oh.RunMain(t, main, `{"slug":"whales"}`)

	// MUTATION: discarding the batch error answers {"conversation": null}.
	// Its retryability is AckDBError's to decide, in one place.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("a failed lookup is an error, never a missing group; got %s", out)
	}
}

func TestFindBySlug_aFailedMemberCountIsAnErrorNotZero(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	// The group read answered; the count's own statement failed.
	oh.Host.BatchResults = []string{strings.Replace(vipOnlyGroupRow,
		`{"rows":[{"c":7}],"error":""}`, `{"rows":[],"error":"disk I/O error"}`, 1)}

	out := oh.RunMain(t, main, `{"slug":"whales"}`)

	// MUTATION: defaulting the count reports a group of nobody.
	if strings.Contains(out, `"member_count":0`) || !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("a count that could not be read is not zero; got %s", out)
	}
}

func TestFindBySlug_aCountWithNoRowIsAnErrorNotZero(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{strings.Replace(vipOnlyGroupRow,
		`{"rows":[{"c":7}],"error":""}`, `{"rows":[],"error":""}`, 1)}

	out := oh.RunMain(t, main, `{"slug":"whales"}`)

	// MUTATION: reading cnt[0] without the check panics; defaulting it reports nobody.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"SERVER_ERROR"`) {
		t.Fatalf("COUNT answering no row is a broken read; got %s", out)
	}
}

// A group that bans the caller is a group that does not exist for
// them. The lookup leaves it out for THIS caller, so a banned person gets the
// very answer an unknown slug gets — no conversation, and no member count.
func TestFindBySlug_feat1190_aGroupThatBansTheCallerIsLeftOutOfTheLookup(t *testing.T) {
	scriptGroupLookup()

	runFindBySlug(t, "whales")

	// MUTATION: the predicate dropped, or asked of the group's creator rather
	// than the caller — a banned person still sees the preview.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "FROM group_bans gb") ||
		!strings.Contains(oh.Host.TxOps[0], `"args":["whales","user-viewer"]`) {
		t.Fatalf("the lookup asks the ban list about the caller; batch was %v", oh.Host.TxOps)
	}
}

func TestFindBySlug_feat1190_aBannedCallerReadsWhatAnUnknownSlugReads(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	// The server leaves the group out: the lookup finds no row.
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""},{"rows":[{"c":0}],"error":""}]}`}
	banned := oh.RunMain(t, main, `{"slug":"whales"}`)

	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-viewer"}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""},{"rows":[{"c":0}],"error":""}]}`}
	unknown := oh.RunMain(t, main, `{"slug":"no-such-group"}`)

	// MUTATION: a refusal or a member count for the banned — the group is shown
	// to exist.
	if banned != unknown || !strings.Contains(banned, `"conversation":null`) {
		t.Fatalf("a banned caller reads what an unknown slug reads;\n banned  %s\n unknown %s", banned, unknown)
	}
}
