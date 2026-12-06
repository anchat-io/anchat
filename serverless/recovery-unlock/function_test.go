//go:build !wasip1

// Unlock is throttled to one attempt per 10 seconds, counts and alerts every
// miss, and never locks.
package main

import (
	"strconv"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	verifier = append(make([]byte, 31), 9)
	wrong    = make([]byte, 32)
)

func vaultRow() map[string]interface{} {
	return map[string]interface{}{
		"recovery_pub": oh.B64(make([]byte, 32)), "vault": "c2VhbGVk", "nonce": oh.B64(make([]byte, 24)),
		"kdf_params": `{"alg":"argon2id","m":65536,"t":3,"p":1,"v":19}`, "verifier_hash": oh.B64(oh.SHA256(verifier)),
		"created_at": "2026-09-25T10:00:00.000Z", "confirmed_at": "2026-09-25T10:00:01.000Z",
	}
}

// script: the vault, the last attempt (0 = none), whether the slot is won,
// and — for a miss — whether this miss wins the hourly alert.
func script(lastAttempt int64, slotWon bool, alertWon bool) {
	oh.ResetHost()
	// The account's standing devices the security alert goes to.
	oh.ScriptDevices("apns", "ntfy", "fcm")
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	attempts := []interface{}{}
	if lastAttempt != 0 {
		attempts = append(attempts, map[string]interface{}{"last_attempt_ms": lastAttempt})
	}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{vaultRow()}, attempts)}
	claim := `{"rows_affected":1}`
	if !slotWon {
		claim = `{"rows_affected":0}`
	}
	oh.Host.ExecuteResults = []string{claim}
	alert := "0"
	if alertWon {
		alert = "1"
	}
	// Six statements: the count, the alert claim, and the event (seq seed,
	// seq bump, insert, seq read-back).
	oh.Host.TxResults = []string{
		`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":` + alert +
			`},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":` + alert +
			`},{"kind":"exec","rows_affected":` + alert + `},{"kind":"query","rows":[{"next_seq":4}]}]}`,
	}
}

func unlock(v []byte) string { return `{"verifier":"` + oh.B64(v) + `"}` }

func TestUnlock_theRightWordsReturnTheVault(t *testing.T) {
	script(0, true, false)
	out := oh.RunMain(t, main, unlock(verifier))
	if !strings.Contains(out, `"vault":"c2VhbGVk"`) || !strings.Contains(out, `"kdf_params":{"alg":"argon2id"`) {
		t.Fatalf("want the vault and its parameters as the object stored, got %s", out)
	}
}

func TestUnlock_isThrottledToOneAttemptPerTenSeconds(t *testing.T) {
	script(time.Now().UnixMilli()-3000, true, false)
	out := oh.RunMain(t, main, unlock(verifier))
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, `"retry_after_ms"`) {
		t.Fatalf("want a retryable RATE_LIMITED with retry_after_ms, got %s", out)
	}
	if oh.Wrote() {
		t.Fatal("a throttled attempt is not recorded and not compared")
	}
}

func TestUnlock_aRaceForTheSameSlotIsThrottledToo(t *testing.T) {
	script(time.Now().UnixMilli()-60000, false, false)
	out := oh.RunMain(t, main, unlock(verifier))
	if !strings.Contains(out, `"RATE_LIMITED"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("the losing attempt must not be compared; got %s", out)
	}
}

func TestUnlock_wrongWordsAreCountedAlertedAndNotRetryable(t *testing.T) {
	script(time.Now().UnixMilli()-60000, true, true)
	out := oh.RunMain(t, main, unlock(wrong))
	if !strings.Contains(out, `"RECOVERY_WORDS_WRONG"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want RECOVERY_WORDS_WRONG, not retryable; got %s", out)
	}
	// The event is in the SAME commit as the count,
	// conditional on this miss winning the hourly alert, and its payload is
	// the count as the database holds it after this miss — computed by the
	// database, so it is always an integer (it used to be read back in a
	// separate step and sent as null when that read failed).
	alert := oh.CommitWith(t, "failures = failures + 1", "INTO events")
	for _, op := range alert {
		if !strings.Contains(op.SQL, "INTO events") {
			continue
		}
		if got := oh.ArgsOf([]oh.TxOp{op}, "INTO events"); !strings.Contains(got, "recovery.unlock_failed") {
			t.Fatalf("the owner is told; got %s", got)
		}
		if !strings.Contains(op.SQL, "json_object('failures', failures)") || !strings.Contains(op.SQL, "last_alert_ms = ?") {
			t.Fatalf("the count must be the database's, and the event conditional on the alert claim: %s", op.SQL)
		}
	}
	if len(oh.Host.Publishes) != 1 {
		t.Fatalf("one wake; got %d", len(oh.Host.Publishes))
	}
	if len(oh.Host.Pushes) == 0 {
		t.Fatal("a failed unlock alerts the owner")
	}
	oh.AssertPushesContentFree(t) // the alert is the content-free security_alert wake
}

func TestUnlock_theAlertIsAtMostHourly(t *testing.T) {
	script(time.Now().UnixMilli()-60000, true, false)
	out := oh.RunMain(t, main, unlock(wrong))
	if !strings.Contains(out, `"RECOVERY_WORDS_WRONG"`) {
		t.Fatalf("want RECOVERY_WORDS_WRONG, got %s", out)
	}
	oh.CommitWith(t, "failures = failures + 1")
	if len(oh.Host.Pushes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatal("inside the hour the miss is counted, not alerted again")
	}
}

func TestUnlock_neverLocks(t *testing.T) {
	// No count of failures, however large, closes
	// the vault — the right words after any number of wrong ones still open it.
	for i := 0; i < 5; i++ {
		script(time.Now().UnixMilli()-int64(10000+i), true, true)
		if out := oh.RunMain(t, main, unlock(wrong)); !strings.Contains(out, `"RECOVERY_WORDS_WRONG"`) {
			t.Fatalf("attempt %s: want RECOVERY_WORDS_WRONG, got %s", strconv.Itoa(i), out)
		}
	}
	script(time.Now().UnixMilli()-10000, true, false)
	if out := oh.RunMain(t, main, unlock(verifier)); !strings.Contains(out, `"vault":"c2VhbGVk"`) {
		t.Fatalf("the right words still open the vault; got %s", out)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "failures") {
			t.Fatalf("nothing on the unlock path may read the failure count: %s", q.Query)
		}
	}
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "SELECT failures") {
			t.Fatalf("a correct unlock must not consult the failure count: %s", raw)
		}
	}
}
