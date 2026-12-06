//go:build !wasip1

// Only a device the head lists, signing with its own key, can deny.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewFakeAccount("user-1", 0x11)
	phone = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	thief = oh.NewFakeDevice(alice, "android-thief", 0x66)
	g     = oh.BuildGenesis(alice, phone)
)

func deny(by oh.FakeDevice) string {
	sig := by.Sign(oh.LabelJoinDeny, oh.SuiteCurrent, "user-1", "ios-new", "2026-09-25T10:02:00.000Z")
	return `{"device_id":"ios-new","approver_device_id":"` + by.DeviceID +
		`","created_at":"2026-09-25T10:02:00.000Z","sig":"` + sig + `"}`
}

func script(status string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`,
		`{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":0}]}`}
	oh.Host.BatchResults = []string{
		oh.HeadBatch(alice.AccountPublicKey(), g),
		oh.BatchOf([]interface{}{map[string]interface{}{
			"device_id": "ios-new", "status": status, "expires_at_ms": 1,
			// The gateway session the request was made through.
			"session_subject": "wallet-1", "session_device_id": "did-new-phone", "session_device_pending": 1,
		}}),
	}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestDeny_marksTheRequestDeniedEvenPastItsWindow(t *testing.T) {
	script("pending")
	out := oh.RunMain(t, main, deny(phone))
	if !strings.Contains(out, `"status":"denied"`) {
		t.Fatalf("deny refused: %s", out)
	}
	ops := oh.CommitWith(t, "SET status = 'denied'", "INTO events")
	if got := oh.ArgsOf(ops, "INTO events"); !strings.Contains(got, "device.join_answered") {
		t.Fatalf("the account must be told; got %s", got)
	}
}

func TestDeny_fromADeviceTheHeadDoesNotListIsRefused(t *testing.T) {
	script("pending")
	out := oh.RunMain(t, main, deny(thief))
	if !strings.Contains(out, "approver_not_active") || oh.Wrote() {
		t.Fatalf("want approver_not_active, got %s", out)
	}
}

func TestDeny_withAnotherKeysSignatureIsRefused(t *testing.T) {
	script("pending")
	forged := strings.Replace(deny(thief), `"android-thief"`, `"ios-phone"`, 1)
	out := oh.RunMain(t, main, forged)
	if !strings.Contains(out, "signature_invalid") || oh.Wrote() {
		t.Fatalf("want signature_invalid, got %s", out)
	}
}

func TestDeny_anApprovedRequestIsTooLate(t *testing.T) {
	script("approved")
	out := oh.RunMain(t, main, deny(phone))
	if !strings.Contains(out, `"CONFLICT"`) || oh.Wrote() {
		t.Fatalf("want CONFLICT, got %s", out)
	}
}

// eventInserts — the event statements of every transaction.
func eventInserts() []oh.TxOp {
	var out []oh.TxOp
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		_ = json.Unmarshal([]byte(raw), &batch)
		for _, op := range batch.Ops {
			if strings.Contains(op.SQL, "INTO events") || strings.Contains(op.SQL, "UPDATE event_seq") {
				out = append(out, op)
			}
		}
	}
	return out
}

// The event is written only if THIS denial is what
// the row says after the commit — an approval that landed first must never be
// announced as "denied".
func TestDeny_theEventIsWrittenOnlyIfTheDenialLanded(t *testing.T) {
	script("pending")
	oh.RunMain(t, main, deny(phone))
	events := eventInserts()
	if len(events) == 0 {
		t.Fatal("no event statements")
	}
	for _, op := range events {
		if !strings.Contains(op.SQL, "status = 'denied' AND answered_at = ?") {
			t.Fatalf("an event statement not conditional on the denial: %s", op.SQL)
		}
	}
}

func TestDeny_losingToAnApprovalIsAConflictAndWakesNoOne(t *testing.T) {
	script("pending")
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		oh.BatchOf([]interface{}{map[string]interface{}{"device_id": "ios-new", "status": "approved", "expires_at_ms": 1}}))

	out := oh.RunMain(t, main, deny(phone))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_not_pending") || !strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("want CONFLICT join_not_pending (approved), got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a denial that did not land wakes no one: %v", oh.Host.Publishes)
	}
}

// The denial stands in AnChat, and the gateway turns the recorded
// session away — the one the request was made through, not the denier's own.
func TestDeny_turnsTheRecordedSessionAwayAtTheGatewayAfterTheCommit(t *testing.T) {
	script("pending")

	out := oh.RunMain(t, main, deny(phone))

	if !strings.Contains(out, `"status":"denied"`) || !strings.Contains(out, `"gateway_denied":true`) {
		t.Fatalf("want a denial the gateway carried out; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 {
		t.Fatalf("exactly one call at the gateway, got %v", oh.Host.DeviceAdmissions)
	}
	if got := oh.Host.DeviceAdmissions[0]; got.Op != "deny" || got.Subject != "wallet-1" || got.Device != "did-new-phone" {
		t.Fatalf("the recorded session is denied; got %+v", got)
	}
}

// Two facts apart: the denial stands whether or not the gateway carried it out.
func TestDeny_aGatewayThatRefusesDoesNotUndoTheDenialAndSaysSo(t *testing.T) {
	script("pending")
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, deny(phone))

	if !strings.Contains(out, `"status":"denied"`) || !strings.Contains(out, `"gateway_denied":false`) ||
		!strings.Contains(out, `"gateway_held_pending":true`) {
		t.Fatalf("want a denial that says the gateway did not carry it out; got %s", out)
	}
	oh.CommitWith(t, "SET status = 'denied'")
}

// A session the gateway already admits is not the gateway's to deny (it refuses
// an active device): no host call, and the answer says it was never pending.
func TestDeny_anAdmittedSessionIsNotAskedAboutAtTheGateway(t *testing.T) {
	script("pending")
	oh.Host.BatchResults[1] = oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "status": "pending", "expires_at_ms": 1,
		"session_subject": "wallet-1", "session_device_id": "did-new-phone", "session_device_pending": 0,
	}})

	out := oh.RunMain(t, main, deny(phone))

	if !strings.Contains(out, `"gateway_held_pending":false`) || !strings.Contains(out, `"gateway_denied":false`) ||
		len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want no host call for an admitted session; got %s / %v", out, oh.Host.DeviceAdmissions)
	}
}

// Our own retry of a denial that stands asks the gateway again: a refusal after
// the commit heals.
func TestDeny_ourOwnRetryAsksTheGatewayAgain(t *testing.T) {
	script("denied")

	out := oh.RunMain(t, main, deny(phone))

	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"gateway_denied":true`) ||
		len(oh.Host.DeviceAdmissions) != 1 {
		t.Fatalf("want a deduped denial that asked the gateway again; got %s / %v", out, oh.Host.DeviceAdmissions)
	}
}

// A denial refused for AnChat's own reasons never reaches the gateway.
func TestDeny_aRefusedDenialIsNeverCarriedToTheGateway(t *testing.T) {
	for name, run := range map[string]func(){
		"too late (approved)":  func() { script("approved"); oh.RunMain(t, main, deny(phone)) },
		"not an active device": func() { script("pending"); oh.RunMain(t, main, deny(thief)) },
	} {
		run()
		if len(oh.Host.DeviceAdmissions) != 0 {
			t.Fatalf("%s: nothing at the gateway for a refused denial, got %v", name, oh.Host.DeviceAdmissions)
		}
	}
}

// A request its phone withdrew by starting a recovery is not
// deniable — a denial is final for the id and would end the very phone the
// recovery is to admit. Refused up front, by name, with nothing written.
func TestDeny_aWithdrawnRequestIsNotPending(t *testing.T) {
	script("withdrawn")

	out := oh.RunMain(t, main, deny(phone))

	// MUTATION: withdrawn left to fall through to the write — it would be
	// refused only by the guard's race path, and any later change to the
	// guard would let a denial through.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_not_pending") ||
		!strings.Contains(out, `"status":"withdrawn"`) || oh.Wrote() || len(oh.Host.Publishes) != 0 {
		t.Fatalf("want CONFLICT join_not_pending (withdrawn), no write, no wake; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("the gateway session is left alone: %v", oh.Host.DeviceAdmissions)
	}
}

// A denied request admits nothing, so it lets go of the delivery keys it held
// for an approval (migration 0204), in the denial's own statement.
func TestDeny_clearsTheHeldDeliveryKeysWithTheStatus(t *testing.T) {
	script("pending")
	oh.RunMain(t, main, deny(phone))
	ops := oh.CommitWith(t, "SET status = 'denied'")
	// MUTATION: a denied row keeps keys for a device it will never admit.
	if sql := oh.SQLOf(ops, "SET status = 'denied'"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("the denial clears the held keys: %s", sql)
	}
}
