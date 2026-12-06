//go:build !wasip1

// One approver's nonce per request, from a device the head lists.
package main

import (
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewFakeAccount("user-1", 0x11)
	phone = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	thief = oh.NewFakeDevice(alice, "android-thief", 0x66)
	g     = oh.BuildGenesis(alice, phone)
	nonce = make([]byte, 32)
)

func challenge(by oh.FakeDevice) string {
	sig := by.Sign(oh.LabelJoinChallenge, oh.SuiteCurrent, "user-1", "ios-new", nonce, "2026-09-25T10:01:00.000Z")
	return `{"device_id":"ios-new","nonce_a":"` + oh.B64(nonce) + `","approver_device_id":"` + by.DeviceID +
		`","created_at":"2026-09-25T10:01:00.000Z","sig":"` + sig + `"}`
}

func script(nonceA interface{}) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`,
		`{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":0}]}`}
	oh.Host.BatchResults = []string{
		oh.HeadBatch(alice.AccountPublicKey(), g),
		oh.BatchOf([]interface{}{map[string]interface{}{
			"device_id": "ios-new", "status": "pending", "nonce_a": nonceA,
			"expires_at_ms": time.Now().UnixMilli() + 300000,
		}}),
	}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestChallenge_setsTheNonceOnce(t *testing.T) {
	script(nil)
	out := oh.RunMain(t, main, challenge(phone))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("challenge refused: %s", out)
	}
	oh.CommitWith(t, "SET nonce_a = ?", "INTO events")
}

func TestChallenge_aSecondApproversNonceIsRefused(t *testing.T) {
	script(oh.B64(append(make([]byte, 31), 1)))
	out := oh.RunMain(t, main, challenge(phone))
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_challenged") || oh.Wrote() {
		t.Fatalf("want CONFLICT join_challenged, got %s", out)
	}
}

func TestChallenge_theSameNonceAgainIsARetry(t *testing.T) {
	script(oh.B64(nonce))
	out := oh.RunMain(t, main, challenge(phone))
	if !strings.Contains(out, `"deduped":true`) || oh.Wrote() {
		t.Fatalf("want deduped, got %s", out)
	}
}

func TestChallenge_fromADeviceTheHeadDoesNotListIsRefused(t *testing.T) {
	script(nil)
	out := oh.RunMain(t, main, challenge(thief))
	if !strings.Contains(out, "approver_not_active") || oh.Wrote() {
		t.Fatalf("want approver_not_active, got %s", out)
	}
}

// The window is judged by the database at the
// write, not only by the read before it.
func TestChallenge_theWriteReChecksTheWindowAndTheEventIsConditional(t *testing.T) {
	script(nil)
	oh.RunMain(t, main, challenge(phone))
	ops := oh.CommitWith(t, "SET nonce_a = ?")
	for _, op := range ops {
		if strings.Contains(op.SQL, "SET nonce_a = ?") && !strings.Contains(op.SQL, "expires_at_ms > ?") {
			t.Fatalf("the nonce is written without re-checking the window: %s", op.SQL)
		}
		if strings.Contains(op.SQL, "INTO events") && !strings.Contains(op.SQL, "nonce_a = ?") {
			t.Fatalf("the event is not conditional on this nonce landing: %s", op.SQL)
		}
	}
}

// A write that changed nothing is told apart —
// another approver's nonce, an answer, or the window.
func TestChallenge_aRaceIsAnsweredWithWhatMoved(t *testing.T) {
	for name, c := range map[string]struct {
		row    map[string]interface{}
		reason string
	}{
		"expired":            {map[string]interface{}{"status": "pending", "expires_at_ms": 1}, "join_expired"},
		"denied":             {map[string]interface{}{"status": "denied", "expires_at_ms": time.Now().UnixMilli() + 300000}, "join_not_pending"},
		"another approver's": {map[string]interface{}{"status": "pending", "nonce_a": oh.B64(append(make([]byte, 31), 9)), "expires_at_ms": time.Now().UnixMilli() + 300000}, "join_challenged"},
	} {
		script(nil)
		oh.Host.TxResults = []string{oh.TxAutoLost}
		c.row["device_id"] = "ios-new"
		oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{c.row}))
		out := oh.RunMain(t, main, challenge(phone))
		if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, c.reason) {
			t.Fatalf("%s: want CONFLICT %s, got %s", name, c.reason, out)
		}
		if len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: nothing landed, nothing is woken", name)
		}
	}
}
