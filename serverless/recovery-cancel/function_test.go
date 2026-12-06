//go:build !wasip1

// Only a device the head lists, signing the exact pending roster, cancels a
// recovery.
package main

import (
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewFakeAccount("user-1", 0x11)
	phone = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	thief = oh.NewFakeDevice(alice, "ios-new", 0x23)
	g     = oh.BuildGenesis(alice, phone)
	hash  = append(make([]byte, 31), 5)
)

func cancel(by oh.FakeDevice, over []byte) string {
	sig := by.Sign(oh.LabelRecoveryCancel, oh.SuiteCurrent, "user-1", over, "2026-09-25T11:00:00.000Z")
	return `{"approver_device_id":"` + by.DeviceID + `","created_at":"2026-09-25T11:00:00.000Z","sig":"` + sig + `"}`
}

func script(completed interface{}) { scriptWith(completed, 1, 0) }

// scriptWith: the canceller's credential row says when it joined and whether
// it has lapsed; the recovery began at 1000.
func scriptWith(completed interface{}, registeredAtMs int64, lapsed int) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`,
		`{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":` +
			strconv.FormatInt(registeredAtMs, 10) + `,"lapsed":` + strconv.Itoa(lapsed) + `}]}`}
	oh.Host.BatchResults = []string{
		oh.HeadBatch(alice.AccountPublicKey(), g),
		oh.BatchOf([]interface{}{map[string]interface{}{
			"device_id": "ios-new", "pending_hash": oh.B64(hash), "requested_at_ms": 1000, "execute_after_ms": 1,
			"cancelled_at_ms": nil, "completed_at_ms": completed,
			// The gateway session the recovery was started through.
			"session_subject": "wallet-1", "session_device_id": "did-recovering-phone", "session_device_pending": 1,
		}}),
	}
	oh.Host.ExecuteResults = []string{`{"rows_affected":1}`}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestCancel_byAnActiveDeviceStopsTheRecoveryWithoutAnAlert(t *testing.T) {
	script(nil)
	out := oh.RunMain(t, main, cancel(phone, hash))
	if !strings.Contains(out, `"cancelled":true`) {
		t.Fatalf("cancel refused: %s", out)
	}
	ev := oh.CommitWith(t, "SET cancelled_at_ms", "INTO events")
	if got := oh.ArgsOf(ev, "INTO events"); !strings.Contains(got, "recovery.cancelled") || !strings.Contains(got, "ios-new") {
		t.Fatalf("the account is told which recovery stopped; got %s", got)
	}
	// A cancel sends no security push; the account event reaches
	// every device by sync. MUTATION: restoring `oh.PushSecurityAlert(caller,
	// p.DeviceID)` after the wake fails this.
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("a cancel sends no security alert; got %d pushes", len(oh.Host.Pushes))
	}
	if len(oh.Host.Publishes) == 0 {
		t.Fatal("the account event is still woken")
	}
}

func TestCancel_byTheRecoveringDeviceIsRefused(t *testing.T) {
	script(nil)
	out := oh.RunMain(t, main, cancel(thief, hash))
	if !strings.Contains(out, "canceller_not_active") || oh.Wrote() {
		t.Fatalf("want canceller_not_active, got %s", out)
	}
}

func TestCancel_overAnotherRosterIsRefused(t *testing.T) {
	script(nil)
	out := oh.RunMain(t, main, cancel(phone, make([]byte, 32)))
	if !strings.Contains(out, "signature_invalid") || oh.Wrote() {
		t.Fatalf("want signature_invalid, got %s", out)
	}
}

func TestCancel_aCompletedRecoveryIsTooLate(t *testing.T) {
	script(12345)
	out := oh.RunMain(t, main, cancel(phone, hash))
	if !strings.Contains(out, "recovery_completed") || oh.Wrote() {
		t.Fatalf("want recovery_completed, got %s", out)
	}
}

// The cancel and its event are one commit, the event only if THIS cancel is
// the one that closed the recovery: a cancel that loses to a completion must
// not announce "cancelled".
func TestCancel_losingToACompletionAnnouncesNothing(t *testing.T) {
	script(nil)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "pending_hash": oh.B64(hash), "execute_after_ms": 1,
		"cancelled_at_ms": nil, "completed_at_ms": 999,
	}}))

	out := oh.RunMain(t, main, cancel(phone, hash))

	if !strings.Contains(out, "recovery_completed") || len(oh.Host.Publishes) != 0 || len(oh.Host.Pushes) != 0 {
		t.Fatalf("want recovery_completed, no wake and no alert; got %s", out)
	}
	for _, op := range oh.CommitWith(t, "SET cancelled_at_ms", "INTO events") {
		if strings.Contains(op.SQL, "INTO events") && !strings.Contains(op.SQL, "cancelled_by = ?") {
			t.Fatalf("the event must be conditional on this cancel: %s", op.SQL)
		}
	}
}

// A device unused past its window may not cancel its owner's
// recovery — it is exactly the forgotten, possibly stolen, phone a recovery
// may be about.
func TestCancel_byALapsedDeviceIsRefused(t *testing.T) {
	scriptWith(nil, 1, 1)
	out := oh.RunMain(t, main, cancel(phone, hash))
	if !strings.Contains(out, `"signer_expired"`) || oh.Wrote() {
		t.Fatalf("want signer_expired and nothing written, got %s", out)
	}
}

// A cancel counts only from a device that was there before the
// recovery began.
func TestCancel_byADeviceThatJoinedAfterTheRecoveryBeganIsRefused(t *testing.T) {
	scriptWith(nil, 2000, 0)
	out := oh.RunMain(t, main, cancel(phone, hash))
	if !strings.Contains(out, `"canceller_joined_after_recovery"`) || oh.Wrote() {
		t.Fatalf("want canceller_joined_after_recovery and nothing written, got %s", out)
	}
}

// A recovery an owner's device refused leaves the seed holder who
// started it no session at the gateway: the recorded one is denied, after the
// cancel committed.
func TestCancel_turnsTheRecoveringSessionAwayAtTheGateway(t *testing.T) {
	script(nil)

	out := oh.RunMain(t, main, cancel(phone, hash))

	if !strings.Contains(out, `"cancelled":true`) || !strings.Contains(out, `"gateway_denied":true`) {
		t.Fatalf("want a cancel the gateway carried out; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 {
		t.Fatalf("exactly one call at the gateway, got %v", oh.Host.DeviceAdmissions)
	}
	if got := oh.Host.DeviceAdmissions[0]; got.Op != "deny" || got.Subject != "wallet-1" || got.Device != "did-recovering-phone" {
		t.Fatalf("the recovery's recorded session is denied; got %+v", got)
	}
}

// Two facts apart: the cancel stands whether or not the gateway carried it out.
func TestCancel_aGatewayThatRefusesDoesNotUndoTheCancelAndSaysSo(t *testing.T) {
	script(nil)
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, cancel(phone, hash))

	if !strings.Contains(out, `"cancelled":true`) || !strings.Contains(out, `"gateway_denied":false`) ||
		!strings.Contains(out, `"gateway_held_pending":true`) {
		t.Fatalf("want a cancel that says the gateway did not carry it out; got %s", out)
	}
	oh.CommitWith(t, "SET cancelled_at_ms")
}

// Nothing reaches the gateway for a cancel AnChat refused, or one that came
// too late (the recovery completed: its session is admitted, not denied).
func TestCancel_aRefusedCancelIsNeverCarriedToTheGateway(t *testing.T) {
	cases := map[string]func(){
		"by the recovering device": func() { script(nil); oh.RunMain(t, main, cancel(thief, hash)) },
		"over another roster":      func() { script(nil); oh.RunMain(t, main, cancel(phone, make([]byte, 32))) },
		"too late":                 func() { script(oh.FakeNowMs() - 1); oh.RunMain(t, main, cancel(phone, hash)) },
	}
	for name, run := range cases {
		run()
		if len(oh.Host.DeviceAdmissions) != 0 {
			t.Fatalf("%s: nothing at the gateway, got %v", name, oh.Host.DeviceAdmissions)
		}
	}
}

// A cancelled recovery admits nothing, so it lets go of the delivery keys it
// held for the completion (migration 0204), in the cancel's own statement.
func TestCancel_clearsTheHeldDeliveryKeysWithTheCancel(t *testing.T) {
	script(nil)
	oh.RunMain(t, main, cancel(phone, hash))
	ops := oh.CommitWith(t, "SET cancelled_at_ms")
	// MUTATION: a cancelled recovery keeps keys for a device it will never admit.
	if sql := oh.SQLOf(ops, "SET cancelled_at_ms"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("the cancel clears the held keys: %s", sql)
	}
}
