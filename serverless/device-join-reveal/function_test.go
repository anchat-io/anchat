//go:build !wasip1

// The reveal opens the commit, after the approver's nonce, once.
package main

import (
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	alice    = oh.NewFakeAccount("user-1", 0x11)
	newPhone = oh.NewFakeDevice(alice, "ios-new", 0x23)
	nonceD   = append(make([]byte, 31), 7)
	commit   = oh.JoinCommit("user-1", oh.CredentialHash(newPhone.Credential), nonceD)
)

func script(nonceA, storedD interface{}) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": oh.B64(commit),
		"status": "pending", "nonce_a": nonceA, "nonce_d": storedD,
		"expires_at_ms": time.Now().UnixMilli() + 300000,
	}})}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func reveal(n []byte) string {
	return `{"device_id":"ios-new","nonce_d":"` + oh.B64(n) + `"}`
}

func TestReveal_storesANonceThatOpensTheCommit(t *testing.T) {
	script(oh.B64(make([]byte, 32)), nil)
	out := oh.RunMain(t, main, reveal(nonceD))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("reveal refused: %s", out)
	}
	oh.CommitWith(t, "SET nonce_d = ?", "INTO events")
}

func TestReveal_aNonceThatDoesNotOpenTheCommitIsRefused(t *testing.T) {
	script(oh.B64(make([]byte, 32)), nil)
	out := oh.RunMain(t, main, reveal(make([]byte, 32)))
	if !strings.Contains(out, "commit_mismatch") || oh.Wrote() {
		t.Fatalf("want commit_mismatch, got %s", out)
	}
}

func TestReveal_beforeTheChallengeIsRefused(t *testing.T) {
	script(nil, nil)
	out := oh.RunMain(t, main, reveal(nonceD))
	if !strings.Contains(out, "not_challenged") || oh.Wrote() {
		t.Fatalf("want not_challenged, got %s", out)
	}
}

func TestReveal_theSameNonceAgainIsARetryAnotherIsAConflict(t *testing.T) {
	script(oh.B64(make([]byte, 32)), oh.B64(nonceD))
	if out := oh.RunMain(t, main, reveal(nonceD)); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	script(oh.B64(make([]byte, 32)), oh.B64(nonceD))
	if out := oh.RunMain(t, main, reveal(make([]byte, 32))); !strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("want CONFLICT, got %s", out)
	}
}

// The window is judged by the database at the
// write; and the reveal lands only on the request whose commit it opened.
func TestReveal_theWriteReChecksTheWindowAndTheCommitAndTheEventIsConditional(t *testing.T) {
	script(oh.B64(make([]byte, 32)), nil)
	oh.RunMain(t, main, reveal(nonceD))
	ops := oh.CommitWith(t, "SET nonce_d = ?")
	for _, op := range ops {
		if strings.Contains(op.SQL, "SET nonce_d = ?") &&
			(!strings.Contains(op.SQL, "expires_at_ms > ?") || !strings.Contains(op.SQL, "commit_value = ?")) {
			t.Fatalf("the reveal is written without re-checking the window and the commit: %s", op.SQL)
		}
		if strings.Contains(op.SQL, "INTO events") && !strings.Contains(op.SQL, "nonce_d = ?") {
			t.Fatalf("the event is not conditional on this reveal landing: %s", op.SQL)
		}
	}
}

func TestReveal_aRaceLostToTheWindowIsJoinExpired(t *testing.T) {
	script(oh.B64(make([]byte, 32)), nil)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": oh.B64(commit),
		"status": "pending", "nonce_a": oh.B64(make([]byte, 32)), "expires_at_ms": 1,
	}}))
	out := oh.RunMain(t, main, reveal(nonceD))
	if !strings.Contains(out, "join_expired") || len(oh.Host.Publishes) != 0 {
		t.Fatalf("want join_expired and no wake, got %s", out)
	}
}
