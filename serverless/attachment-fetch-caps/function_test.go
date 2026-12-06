//go:build !wasip1

// attachment.fetch-caps: a current member of a
// public group is minted two caps for a stored file of the group and two for
// its thumbnail, by the host, each living as long as its file; anyone else, any other file, and
// a caller over its budget are refused by name. The read is executed against a
// real SQLite by tests/specs/attachment-fetch-caps-sql.test.ts from the vector
// this file holds (attachment-fetch-caps-ops.json).
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	fileID  = "0123456789abcdef0123456789abcdef"
	thumbID = "fedcba9876543210fedcba9876543210"
	clock   = int64(1790000000000)
	ask     = `{"conversation_id":"conv-1","attachment_id":"att-1"}`
)

// asked scripts a finished caller `user-1`, its budget spent (TxAuto), and the
// read answering `row`.
func asked(row string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, row}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestFetchCaps_mintsTwoForTheFileAndTwoForItsThumbnail(t *testing.T) {
	asked(`{"rows":[{"member":1,"file_id":"` + fileID + `","thumb_file_id":"` + thumbID + `","claimed":0}]}`)
	out := oh.RunMain(t, main, ask)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("minted: %s", out)
	}
	mints := oh.Host.FileFetchCapMints
	// MUTATION: one cap, the file's only, or a lifetime other than the file's.
	if len(mints) != 2 || mints[0].FileID != fileID || mints[1].FileID != thumbID {
		t.Fatalf("the file, then its thumbnail: %+v", mints)
	}
	for _, m := range mints {
		if m.Count != 2 || m.Lifetime != "file" {
			t.Fatalf("two caps living as long as the file each: %+v", m)
		}
	}
	for _, want := range []string{`"caps":["fcap-0-0.` + fileID + `","fcap-0-1.` + fileID + `"]`,
		`"thumb_caps":["fcap-1-0.` + thumbID + `","fcap-1-1.` + thumbID + `"]`} {
		if !strings.Contains(out, want) {
			t.Fatalf("answer carries %s: %s", want, out)
		}
	}
	// MUTATION: the revoke key handed out — whoever holds it may revoke the cap.
	if strings.Contains(out, "rk-") || strings.Contains(out, "revoke") {
		t.Fatalf("only the tokens: %s", out)
	}
	// MUTATION: an expiry answered — the device would wait for a renewal no
	// cap needs (the file's lifetime).
	if strings.Contains(out, "expire") {
		t.Fatalf("no expiry: %s", out)
	}
	// The budget was charged under its own key, before the read.
	if !strings.Contains(strings.Join(oh.Host.TxOps, " "), "fetchcaps:user-1") {
		t.Fatal("the budget is charged to the caller")
	}
}

func TestFetchCaps_noThumbnailNoThumbCaps(t *testing.T) {
	asked(`{"rows":[{"member":1,"file_id":"` + fileID + `","thumb_file_id":"","claimed":0}]}`)
	out := oh.RunMain(t, main, ask)
	if !strings.Contains(out, `"thumb_caps":[]`) || len(oh.Host.FileFetchCapMints) != 1 {
		t.Fatalf("no thumbnail, nothing minted for one: %s", out)
	}
}

func TestFetchCaps_refusals(t *testing.T) {
	cases := []struct{ name, row, want string }{
		// MUTATION: membership unread — anyone with an id reads a group's file.
		{"not a member", `{"rows":[{"member":0,"file_id":"` + fileID + `","thumb_file_id":""}]}`, `"reason":"not_a_member"`},
		// MUTATION: a cap minted for a file the group no longer stores.
		{"no file", `{"rows":[{"member":1,"file_id":"","thumb_file_id":""}]}`, `"reason":"attachment_not_found"`},
		// MUTATION: the claim unread — caps minted for a file
		// another account's DM claim holds, to every member of the group.
		{"another's claimed file", `{"rows":[{"member":1,"file_id":"` + fileID + `","thumb_file_id":"","claimed":1}]}`, `"reason":"file_claimed"`},
	}
	for _, c := range cases {
		asked(c.row)
		out := oh.RunMain(t, main, ask)
		if !strings.Contains(out, c.want) || strings.Contains(out, `"retryable":true`) || len(oh.Host.FileFetchCapMints) != 0 {
			t.Fatalf("%s: refused final, nothing minted: %s", c.name, out)
		}
	}
	for b, reason := range map[string]string{
		`{"attachment_id":"att-1"}`: "conversation_id",
		`{"conversation_id":"c"}`:   "attachment_id",
		`{"conversation_id":"c","attachment_id":"` + strings.Repeat("a", 65) + `"}`: "attachment_id",
	} {
		oh.ResetHost()
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", reason, out)
		}
	}
}

func TestFetchCaps_overBudgetReadsNothing(t *testing.T) {
	asked(`{"rows":[{"looked_up_at":` + itoa(clock/60000*60000) + `}]}`)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`}
	out := oh.RunMain(t, main, ask)
	// MUTATION: the budget unchecked — a script mints for a group's history.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"fetch_caps_budget"`) ||
		!strings.Contains(out, `"retry_after"`) || len(oh.Host.FileFetchCapMints) != 0 {
		t.Fatalf("over budget: %s", out)
	}
}

func TestFetchCaps_aMintRefusedIsSaid(t *testing.T) {
	asked(`{"rows":[{"member":1,"file_id":"` + fileID + `","thumb_file_id":"` + thumbID + `","claimed":0}]}`)
	oh.Host.RejectFileFetchCapMints = map[string]bool{thumbID: true}
	out := oh.RunMain(t, main, ask)
	// MUTATION: the file's caps answered without the thumbnail's, or a refusal
	// read as an empty list.
	if !strings.Contains(out, `"reason":"fetch_cap_mint_failed"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("the host's refusal is named: %s", out)
	}
}

func TestFetchCaps_aRowWithoutTheClaimColumnIsNoAnswer(t *testing.T) {
	asked(`{"rows":[{"member":1,"file_id":"` + fileID + `","thumb_file_id":""}]}`)
	out := oh.RunMain(t, main, ask)
	// MUTATION: an absent column read as 0 — "could not tell" minted as "unclaimed".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || len(oh.Host.FileFetchCapMints) != 0 {
		t.Fatalf("absent is not unclaimed: %s", out)
	}
}

func TestFetchCaps_vector(t *testing.T) {
	oh.CheckOpsVector(t, "attachment-fetch-caps-ops.json", []oh.OpsVectorEntry{
		{Name: "file of", Kind: "query", SQL: fileOfSQL},
	})
}

func itoa(n int64) string {
	b := []byte{}
	if n == 0 {
		return "0"
	}
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
