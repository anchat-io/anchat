//go:build !wasip1

// profile.fetch serves the two ciphertexts of the accounts the caller is related
// to and nothing to anyone else: four statuses for
// four facts, and "unrelated" and "unknown" in the same bytes.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"me","is_active":1}]`

func run(t *testing.T, related, stored string, body string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The last read: the signers the accounts revoked; none here.
	oh.Host.QueryResults = []string{finished, related, stored, `[]`}
	return oh.RunMain(t, main, body)
}

func entries(t *testing.T, ack string) []map[string]interface{} {
	t.Helper()
	var out struct {
		OK     bool `json:"ok"`
		Result struct {
			Profiles []map[string]interface{} `json:"profiles"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &out); err != nil || !out.OK {
		t.Fatalf("answered %s", ack)
	}
	return out.Result.Profiles
}

func TestFetch_fourStatusesForFourFacts(t *testing.T) {
	ack := run(t,
		`[{"user_id":"a"},{"user_id":"b"},{"user_id":"c"}]`,
		`[{"user_id":"a","epoch":2,"version":5,"full_blob":"FULL-A","card_blob":"CARD-A"},`+
			`{"user_id":"b","epoch":1,"version":3,"full_blob":"FULL-B","card_blob":"CARD-B"}]`,
		`{"user_ids":["a","b","c","stranger"],"have":{"b":3}}`)

	got := entries(t, ack)
	if len(got) != 4 {
		t.Fatalf("one entry per id, in order; got %v", got)
	}
	// ok: both ciphertexts, the epoch and the version.
	if got[0]["user_id"] != "a" || got[0]["status"] != "ok" || got[0]["full_blob"] != "FULL-A" ||
		got[0]["card_blob"] != "CARD-A" || got[0]["epoch"] != float64(2) || got[0]["version"] != float64(5) {
		t.Fatalf("a: %v", got[0])
	}
	// up_to_date: the caller holds the stored version — no bytes.
	// MUTATION: the have map ignored — every fetch re-sends every blob.
	if got[1]["status"] != "up_to_date" || got[1]["full_blob"] != nil || got[1]["card_blob"] != nil || got[1]["version"] != float64(3) {
		t.Fatalf("b: %v", got[1])
	}
	// not_published: related, and nothing stored.
	if got[2]["user_id"] != "c" || got[2]["status"] != "not_published" || len(got[2]) != 2 {
		t.Fatalf("c: %v", got[2])
	}
	// no_access: not related.
	if got[3]["user_id"] != "stranger" || got[3]["status"] != "no_access" || len(got[3]) != 2 {
		t.Fatalf("stranger: %v", got[3])
	}
}

// An unrelated account and a nonexistent one are one answer — no way to
// learn whether an id exists.
func TestFetch_anUnrelatedAndAnUnknownIdAreTheSameBytes(t *testing.T) {
	// "exists" has a stored profile the caller may not read; "ghost" has nothing.
	ack := run(t, `[]`,
		`[{"user_id":"exists","epoch":1,"version":1,"full_blob":"F","card_blob":"C"}]`,
		`{"user_ids":["exists","ghost"]}`)
	got := entries(t, ack)
	a, _ := json.Marshal(map[string]interface{}{"status": got[0]["status"]})
	b, _ := json.Marshal(map[string]interface{}{"status": got[1]["status"]})
	// MUTATION: not_found for an unknown id — the answer tells an id exists.
	if string(a) != string(b) || got[0]["status"] != "no_access" || len(got[0]) != 2 || len(got[1]) != 2 {
		t.Fatalf("one answer for both: %v %v", got[0], got[1])
	}
	// And the profiles of unrelated ids are not even read.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM profiles") {
			t.Fatalf("no related id, no profile read: %s", q.Query)
		}
	}
}

func TestFetch_readsOnlyTheRelatedIdsProfiles(t *testing.T) {
	run(t, `[{"user_id":"a"}]`, `[]`, `{"user_ids":["a","stranger"]}`)
	var read string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM profiles") {
			read = q.Args
		}
	}
	// MUTATION: the profiles of every asked id read — a blob of a stranger in memory.
	if !strings.Contains(read, `a`) || strings.Contains(read, "stranger") {
		t.Fatalf("only the related id is read; args %q", read)
	}
}

func TestFetch_theBatchIsBoundedAndRefusesAnEmptyId(t *testing.T) {
	var ids []string
	for i := 0; i < 51; i++ {
		ids = append(ids, "u"+strconv.Itoa(i))
	}
	raw, _ := json.Marshal(map[string]interface{}{"user_ids": ids})
	for name, body := range map[string]string{"too many": string(raw), "none": `{"user_ids":[]}`, "an empty id": `{"user_ids":["a",""]}`} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		out := oh.RunMain(t, main, body)
		// MUTATION: no bound — a caller asks for the whole directory in one call.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%s: refused before anything is read; got %s", name, out)
		}
	}
}

func TestFetch_aRepeatedIdIsAskedOnceAndAnsweredOnce(t *testing.T) {
	ack := run(t, `[{"user_id":"a"}]`, `[]`, `{"user_ids":["a","a"]}`)
	if got := entries(t, ack); len(got) != 1 {
		t.Fatalf("once; got %v", got)
	}
}

func TestFetch_aRelationThatCouldNotBeReadIsNotNoAccess(t *testing.T) {
	ack := run(t, ``, `[]`, `{"user_ids":["a"]}`)
	// MUTATION: a failed relation read answered no_access for every id.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed read is a retryable error; got %s", ack)
	}
}

func TestFetch_aFailedProfileReadIsNotNotPublished(t *testing.T) {
	ack := run(t, `[{"user_id":"a"}]`, ``, `{"user_ids":["a"]}`)
	if !strings.Contains(ack, `"STORAGE_ERROR"`) {
		t.Fatalf("a failed read is an error, never 'not published'; got %s", ack)
	}
}

func TestFetch_anUnfinishedOrUnsignedCallerGetsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"me","is_active":0}]`}
	if out := oh.RunMain(t, main, `{"user_ids":["a"]}`); !strings.Contains(out, "ACCOUNT_UNFINISHED") || len(oh.Host.Queries) != 1 {
		t.Fatalf("unfinished: %s", out)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"user_ids":["a"]}`); !strings.Contains(out, "AUTH_REQUIRED") {
		t.Fatalf("unsigned: %s", out)
	}
}

// The statement, for tests/specs/profile-fetch-sql to EXECUTE on a real SQLite.
func TestFetch_readsNoColumnButTheCiphertextsAndTheirPosition(t *testing.T) {
	for _, bad := range []string{"updated_at", "created_at", "username", "display_name", "preferences", "SELECT *"} {
		if strings.Contains(readSQL, bad) {
			t.Fatalf("the read has %q: %s", bad, readSQL)
		}
	}
}

// A profile whose signer is listed but LAPSED carries `signer_evidence` (its kept
// keys and the links from the blob's roster version up), as a revoked signer's does: a lapsed
// credential is served to nobody, and without this the account's siblings cannot verify the
// profile their removal of it must commit to.
func TestFetch_aLapsedSignersProfileCarriesItsEvidence(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	blob := oh.FakeProfileBlob("drawer-phone", 3)
	oh.Host.QueryResults = []string{finished,
		`[{"user_id":"me"}]`,
		`[{"user_id":"me","epoch":1,"version":4,"full_blob":"` + blob + `","card_blob":"CARD"}]`,
		`[{"user_id":"me","device_id":"drawer-phone","suite":1,"ed25519_pub":"ED","x25519_pub":"X","mlkem_pub":"M"}]`,
		`[{"roster_version":3,"roster_blob":"b3","account_sig":"s3","cosig":"c3"}]`,
	}
	got := entries(t, oh.RunMain(t, main, `{"user_ids":["me"],"have":{}}`))
	ev, _ := got[0]["signer_evidence"].(map[string]interface{})
	if ev == nil || ev["device_id"] != "drawer-phone" || ev["ed25519_pub"] != "ED" {
		t.Fatalf("the lapsed signer's evidence rides with the profile; got %v", got[0])
	}
	// MUTATION: the signers read as revoked only — the read names no lapsed credential.
	if q := oh.Host.Queries[3].Query; !strings.Contains(q, "revoked_devices") || !strings.Contains(q, "c.expires_at >") {
		t.Fatalf("the read answers a revoked OR a lapsed signer; got %s", q)
	}
}
