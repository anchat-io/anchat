//go:build !wasip1

// profile.escrow-fetch serves the account's profile-root escrow to the account's own ACTIVE
// devices and to nobody else, a pending (recovering) session included (protocol P6). Every rule below traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished       = `[{"user_id":"user-1","is_active":1}]`
	sessionDevice  = `{"results":[{"rows":[{"device_id":"pixel-b"}]}]}`
	registeredDev  = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	pendingDev     = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"status":"pending"}]},{"rows":[]},{"rows":[{"device_id":"pixel-b"}]}]}`
	revokedDev     = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[{"device_id":"pixel-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	noSessionBound = `{"results":[{"rows":[]}]}`
	budgetSpent    = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`
	budgetRefused  = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
	stored         = `[{"profile_epoch":3,"profile_version":9,"full_blob":"RlVMTA==","card_blob":"Q0FSRA==","epoch":3,"suite":1,"sealed":"c2VhbGVk"}]`
	noEscrow       = `[{"profile_epoch":2,"profile_version":4,"full_blob":"RlVMTA==","card_blob":"Q0FSRA==","epoch":null,"suite":null,"sealed":null}]`
)

func script(standing, row string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The last read: the profile signer's evidence (a revoked signer); none here.
	oh.Host.QueryResults = []string{finished, row, `[]`}
	oh.Host.BatchResults = []string{sessionDevice, standing}
	oh.Host.TxResults = []string{budgetSpent}
}

func ask(t *testing.T, over map[string]interface{}) string {
	t.Helper()
	m := map[string]interface{}{"user_id": "user-1"}
	for k, v := range over {
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return oh.RunMain(t, main, string(raw))
}

func TestEscrowFetch_servesTheSealedRootWithBothPositionsOfOneRead(t *testing.T) {
	script(registeredDev, stored)
	out := ask(t, nil)
	// MUTATION: the blob read apart from the escrow — the proof races a rotation.
	for _, want := range []string{`"status":"ok"`, `"epoch":3`, `"suite":1`, `"sealed":"c2VhbGVk"`,
		`"profile_epoch":3`, `"profile_version":9`, `"full_blob":"RlVMTA=="`, `"card_blob":"Q0FSRA=="`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the profile's position read in a second statement — the two numbers the device
	// compares are of two moments.
	if len(oh.Host.Queries) != 3 || !strings.Contains(oh.Host.Queries[1].Query, "full_blob") ||
		!strings.Contains(oh.Host.Queries[1].Query, "card_blob") ||
		!strings.Contains(oh.Host.Queries[1].Query, "profile_escrows") {
		t.Fatalf("the caller's row, ONE read of escrow, position and blob, the signer's evidence; got %d queries", len(oh.Host.Queries))
	}
}

func TestEscrowFetch_noEscrowIsItsOwnAnswerWithTheProfilesPosition(t *testing.T) {
	script(registeredDev, noEscrow)
	out := ask(t, nil)
	if !strings.Contains(out, `"status":"none"`) || !strings.Contains(out, `"profile_epoch":2`) ||
		!strings.Contains(out, `"profile_version":4`) || strings.Contains(out, "sealed") {
		t.Fatalf("none with the position; got %s", out)
	}
}

func TestEscrowFetch_onlyTheAccountItselfFromAnActiveDevice(t *testing.T) {
	// Another account's escrow: refused, never "none".
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"user_id": "user-2"}); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("not the caller's account: %s", out)
	}
	script(registeredDev, stored)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := ask(t, nil); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) {
		t.Fatalf("an unfinished account reads nothing: %s", out)
	}
	// MUTATION: RequireActiveDevice dropped — a recovering device reads the profile and every
	// contact's name during the 24 hours its owner may still cancel.
	script(pendingDev, stored)
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_PENDING"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("a pending device reads nothing: %s", out)
	}
	script(revokedDev, stored)
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_REVOKED"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("a removed device reads nothing: %s", out)
	}
	script(registeredDev, stored)
	oh.Host.BatchResults = []string{noSessionBound}
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_SESSION_REQUIRED"`) {
		t.Fatalf("a sessionless caller reads nothing: %s", out)
	}
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"user_id": ""}); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("user_id required: %s", out)
	}
}

func TestEscrowFetch_aSpentBudgetIsRefusedByNameBeforeAnyRead(t *testing.T) {
	script(registeredDev, stored)
	oh.Host.TxResults = []string{budgetRefused}
	oh.Host.QueryResults = append(oh.Host.QueryResults[:1], `{"rows":[]}`, stored)
	out := ask(t, nil)
	// MUTATION: no budget — a loop reads the escrow without bound.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonEscrowFetchBudget) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("refused by name; got %s", out)
	}
}

func TestEscrowFetch_aFailedReadIsAnErrorNeverNone(t *testing.T) {
	script(registeredDev, stored)
	oh.Host.QueryResults = []string{finished, `{"error":"database is locked"}`}
	out := ask(t, nil)
	// MUTATION: a failed read answered "none" — a recovering device gives up a restorable profile.
	if strings.Contains(out, `"status":"none"`) || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a failed read is not 'no escrow'; got %s", out)
	}
}

// The restore's blob, last signed by a listed but LAPSED sibling, carries that
// signer's evidence: the recovered device judges it at the blob's roster version.
func TestEscrowFetch_aLapsedSignersBlobCarriesItsEvidence(t *testing.T) {
	blob := oh.FakeProfileBlob("drawer-phone", 3)
	script(registeredDev, `[{"profile_epoch":3,"profile_version":9,"full_blob":"`+blob+`","card_blob":"Q0FSRA==","epoch":3,"suite":1,"sealed":"c2VhbGVk"}]`)
	oh.Host.QueryResults = []string{oh.Host.QueryResults[0], oh.Host.QueryResults[1],
		`[{"user_id":"user-1","device_id":"drawer-phone","suite":1,"ed25519_pub":"ED","x25519_pub":"X","mlkem_pub":"M"}]`,
		`[{"roster_version":3,"roster_blob":"b3","account_sig":"s3","cosig":"c3"}]`,
	}
	out := ask(t, nil)
	// MUTATION: the evidence left off the escrow's blob — the restore ends escrow-proof-signer-unknown.
	if !strings.Contains(out, `"signer_evidence":{`) || !strings.Contains(out, `"device_id":"drawer-phone"`) {
		t.Fatalf("the lapsed signer's evidence rides with the blob; got %s", out)
	}
	if q := oh.Host.Queries[2].Query; !strings.Contains(q, "c.expires_at >") {
		t.Fatalf("the read answers a lapsed signer; got %s", q)
	}
}

// A removal commits to the digest of the PAIR, so the card rides
// with the full blob; a row holding one of the two is no profile any writer stores.
func TestEscrowFetch_aRowWithOneBlobOfItsPairIsAStorageFault(t *testing.T) {
	script(registeredDev, `[{"profile_epoch":3,"profile_version":9,"full_blob":"RlVMTA==","card_blob":null,"epoch":3,"suite":1,"sealed":"c2VhbGVk"}]`)
	out := ask(t, nil)
	// MUTATION: served without its card — the device cannot judge the committed pair.
	if !strings.Contains(out, "STORAGE_ERROR") || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a full blob without its card is refused; got %s", out)
	}
}
