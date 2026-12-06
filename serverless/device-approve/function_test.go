//go:build !wasip1

// An approval adds exactly the device that asked, only once its code
// transcript is complete.
package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	alice    = oh.NewFakeAccount("user-1", 0x11)
	phone    = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	tablet   = oh.NewFakeDevice(alice, "android-tablet", 0x22)
	newPhone = oh.NewFakeDevice(alice, "ios-new", 0x23)
	thief    = oh.NewFakeDevice(alice, "android-thief", 0x66)
	// The hardware key of the session the new phone asked through.
	newPhoneSession = oh.NewFakeSessionKey(0x71)
	newPhoneProof   = newPhoneSession.Proof("user-1", "ios-new", newPhone.Key)

	g  = oh.BuildGenesis(alice, phone)
	v2 = oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
)

func approve(link oh.RosterLink) string {
	return `{"device_id":"ios-new",` + oh.Wire(link).RequestFields() +
		`,"intent":{"kind":"approve"}}`
}

func joinRow(nonceD interface{}) map[string]interface{} {
	return map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "request_sig": "s",
		"platform": "ios", "display_name": "iPhone 15", "commit_value": oh.B64(make([]byte, 32)),
		"nonce_a": oh.B64(make([]byte, 32)), "nonce_d": nonceD, "status": "pending",
		"created_at": "2026-09-25T10:00:00.000Z", "expires_at_ms": time.Now().UnixMilli() + 300000,
		// The gateway session the new phone asked through: not the
		// approver's, which is the scripted caller's (oh.TestSessionDeviceID).
		"session_subject": "wallet-1", "session_device_id": newPhoneSession.Did, "session_device_pending": 1,
		// Its binding, proved by both keys when it asked (migration 0163).
		"binding_sig": newPhoneProof.BindingSig, "session_key_sig": newPhoneProof.SessionKeySig,
		"session_key_jwk": newPhoneProof.SessionKeyJwk,
		// The delivery keys the request held (migration 0204).
		"delivery_x25519_pub": oh.B64(newPhone.DeliveryX25519Pub), "delivery_mlkem_pub": oh.B64(newPhone.DeliveryMlkemPub),
	}
}

func script(stored []oh.RosterLink, row map[string]interface{}) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`}
	oh.Host.BatchResults = []string{
		oh.HeadBatch(alice.AccountPublicKey(), stored...),
		oh.BatchOf([]interface{}{row}, []interface{}{}),
	}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

func TestApprove_addsTheRequestedDeviceAndRegistersIt(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("approval refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials", "SET status = 'approved'",
		"INSERT INTO device_session_bindings")
	if got := oh.ArgsOf(ops, "INTO device_credentials"); !strings.Contains(got, "ios-new") || !strings.Contains(got, "iPhone 15") {
		t.Fatalf("the requested device is registered under its display name; got %s", got)
	}
	// The binding of the session the phone asked through, with the
	// proof it made there, in the approval's own commit — guarded by the
	// roster row being ours, like everything else the approval writes.
	// MUTATION: no binding at admission — the device approved and removed
	// before its first bind stays an active device at the gateway, ended by
	// nobody.
	got := oh.ArgsOf(ops, "INSERT INTO device_session_bindings")
	if !strings.HasPrefix(got, "[[user-1 ios-new "+newPhoneSession.Did+" "+newPhoneProof.BindingSig+" "+
		newPhoneProof.SessionKeySig+" "+newPhoneProof.SessionKeyJwk+" user-1 "+itoa(link.RosterVersion)) {
		t.Fatalf("the device's binding, with its proof, guarded by the roster row: %s", got)
	}
	// MUTATION: unguarded — a losing approval leaves a binding for a device
	// no stored roster lists.
	if sql := oh.SQLOf(ops, "INSERT INTO device_session_bindings"); !strings.Contains(sql, "FROM device_rosters") {
		t.Fatalf("the binding lands only with the roster: %s", sql)
	}
}

// A request with no proof on file cannot be admitted: there would be nothing
// to bind (migration 0163 expired every request made before it).
func TestApprove_aRequestWithoutABindingProofIsNotApproved(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["session_key_sig"] = ""
	script([]oh.RosterLink{g, v2}, row)

	out := oh.RunMain(t, main, approve(link))

	// MUTATION: approved anyway — the device admitted with no binding on file.
	if strings.Contains(out, `"status":"approved"`) || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want no approval and no admission, got %s", out)
	}
}

func itoa(v int64) string { return strconv.FormatInt(v, 10) }

func TestApprove_refusesAnythingButExactlyTheRequestedDevice(t *testing.T) {
	cases := map[string]oh.RosterLink{
		"a second device added": oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone, thief}, By: &phone}),
		"a device revoked":      oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"android-tablet"}, By: &phone}),
		"another device added":  oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{thief}, By: &phone}),
	}
	for name, link := range cases {
		script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
		out := oh.RunMain(t, main, approve(link))
		if !strings.Contains(out, "approval_must_add_exactly_the_requested_device") {
			t.Fatalf("%s: want refusal, got %s", name, out)
		}
		if oh.Wrote() {
			t.Fatalf("%s: nothing may be written", name)
		}
	}
}

func TestApprove_isRefusedBeforeTheReveal(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(nil))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "code_incomplete") || oh.Wrote() {
		t.Fatalf("want CONFLICT code_incomplete and no write, got %s", out)
	}
}

func TestApprove_isRefusedWhileAnotherRequestIsOpen(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.Host.BatchResults[1] = oh.BatchOf(
		[]interface{}{joinRow(oh.B64(make([]byte, 32)))},
		[]interface{}{map[string]interface{}{"device_id": "android-thief"}},
	)

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, "join_pending") || oh.Wrote() {
		t.Fatalf("want join_pending and no write, got %s", out)
	}
}

func TestApprove_cosignedByADeviceNotInTheHeadIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &newPhone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, "cosigner-not-active") || oh.Wrote() {
		t.Fatalf("a device cannot approve itself; got %s", out)
	}
}

func txOps(raw string) []oh.TxOp {
	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	_ = json.Unmarshal([]byte(raw), &batch)
	return batch.Ops
}

// An account with ~95+ contacts made the approval's
// announcement one batch past the host's 100 statements, and the announcement
// failed. The roster's commit holds only what must be atomic with it; the
// contacts hear in small commits of their own, and the ack counts them.
func TestApprove_manyContactsNeverEnlargeTheRostersCommit(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	contacts := make([]string, 0, 130)
	for i := 0; i < 130; i++ {
		contacts = append(contacts, fmt.Sprintf(`{"user_id":"c%d","is_active":1}`, i))
	}
	oh.Host.QueryResults[1] = "[" + strings.Join(contacts, ",") + "]"

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"announced_topics":130`) || !strings.Contains(out, `"unannounced_topics":0`) {
		t.Fatalf("want 130 contacts announced, got %s", out)
	}
	roster := oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials", "SET status = 'approved'", "INTO events")
	if len(roster) > 20 {
		t.Fatalf("the roster's commit holds %d statements; it must not grow with the contact list", len(roster))
	}
	for _, raw := range oh.Host.TxOps {
		if n := len(txOps(raw)); n > 100 {
			t.Fatalf("a batch of %d statements: the host refuses more than 100", n)
		}
	}
}

// The account-topic events are in the roster's own commit and conditional on
// THIS roster being stored, and the request window is re-checked by the write.
func TestApprove_theEventsLandOnlyWithTheRosterAndTheWriteReChecksTheWindow(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.RunMain(t, main, approve(link))

	ops := oh.CommitWith(t, "INTO device_rosters", "INTO events")
	var types []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO device_rosters") && !strings.Contains(op.SQL, "expires_at_ms > ?") {
			t.Fatalf("the roster is written without re-checking the request's window: %s", op.SQL)
		}
		if strings.Contains(op.SQL, "INTO events") {
			if !strings.Contains(op.SQL, "FROM device_rosters") {
				t.Fatalf("an event not conditional on the roster landing: %s", op.SQL)
			}
			types = append(types, fmt.Sprint(op.Args[2]))
		}
	}
	if fmt.Sprint(types) != "[roster.changed device.join_answered]" {
		t.Fatalf("want roster.changed then join_answered, got %v", types)
	}
}

func TestApprove_aRequestThatRanOutDuringTheWriteIsJoinExpired(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	expired := joinRow(oh.B64(make([]byte, 32)))
	expired["expires_at_ms"] = 1
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{expired}))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_expired") {
		t.Fatalf("want CONFLICT join_expired, got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatal("an approval that did not land wakes no one")
	}
}

// The gateway admits the session the NEW phone asked through — the
// one its request recorded — once the roster listing it has committed. Not the
// caller's, which is the approving phone's own.
func TestApprove_admitsTheRecordedSessionAtTheGatewayAfterTheCommit(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) || !strings.Contains(out, `"gateway_approved":true`) {
		t.Fatalf("want an approved answer that says the gateway was asked; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 {
		t.Fatalf("exactly one admission at the gateway, got %v", oh.Host.DeviceAdmissions)
	}
	got := oh.Host.DeviceAdmissions[0]
	if got.Op != "approve" || got.Subject != "wallet-1" || got.Device != newPhoneSession.Did {
		t.Fatalf("the recorded session is admitted; got %+v", got)
	}
	if got.Device == oh.TestSessionDeviceID {
		t.Fatal("the caller's own session (the approving phone's) must never be the one admitted")
	}
}

func TestApprove_aRefusedOrLostApprovalAdmitsNothingAtTheGateway(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone, thief}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.RunMain(t, main, approve(link))
	if len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("an approval AnChat refused admits nothing at the gateway, got %v", oh.Host.DeviceAdmissions)
	}

	good := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{joinRow(oh.B64(make([]byte, 32)))}))
	oh.RunMain(t, main, approve(good))
	if len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("a roster that did not land admits nothing at the gateway, got %v", oh.Host.DeviceAdmissions)
	}
}

// A session the gateway already admits has nothing to approve: no host call
// (the gateway would answer 0 under another policy, and that is not a fault).
func TestApprove_aSessionRecordedAsAdmittedMakesNoHostCall(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["session_device_pending"] = 0
	script([]oh.RosterLink{g, v2}, row)
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) || !strings.Contains(out, `"gateway_approved":false`) ||
		len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want approved with no gateway call, got %s / %v", out, oh.Host.DeviceAdmissions)
	}
}

// The roster stored and the gateway refused: the two are told apart. The
// answer is retryable, and says which of the two did not happen.
func TestApprove_aGatewayThatRefusesAfterTheCommitIsToldApartAndRetryable(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, "gateway_admission_refused") || !strings.Contains(out, `"retryable":true`) ||
		strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("want a retryable gateway_admission_refused, not an approval; got %s", out)
	}
	oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials")
}

// Our own retry finds the link it stored (StepUnchanged) and asks the gateway
// again: that is how a refusal after the commit heals.
func TestApprove_ourOwnRetryAsksTheGatewayAgain(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["status"] = "approved"
	script([]oh.RosterLink{g, v2, link}, row)

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"gateway_approved":true`) {
		t.Fatalf("want a deduped approval that asked the gateway again; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 || oh.Host.DeviceAdmissions[0].Device != newPhoneSession.Did {
		t.Fatalf("the retry admits the recorded session; got %v", oh.Host.DeviceAdmissions)
	}
}

// A request its phone withdrew by starting a recovery is not
// approvable: the way in is the recovery, which any device can cancel.
func TestApprove_aWithdrawnRequestIsNotPending(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["status"] = "withdrawn"
	script([]oh.RosterLink{g, v2}, row)

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_not_pending") ||
		!strings.Contains(out, `"status":"withdrawn"`) || oh.Wrote() {
		t.Fatalf("want CONFLICT join_not_pending (withdrawn) and no write, got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("a withdrawn request admits nothing at the gateway: %v", oh.Host.DeviceAdmissions)
	}
}

// THE DEVICE LIMIT (at most 5): an account holds at most
// oh.WireMaxDevicesPerAccount ACTIVE devices. The chain rule refuses a link that
// lists more (`device-limit`), the same rule every verifier holds, and the
// writer answers it as its own code with the limit — not as an authority that
// signing again could fix. A revoked device is not in `devices`: it frees its
// slot.
func fleetApproval(t *testing.T, active int, freeingOne bool) (stored []oh.RosterLink, link oh.RosterLink) {
	t.Helper()
	stored, devices := oh.FleetChain(alice, active)
	head := stored[len(stored)-1]
	if freeingOne {
		head = oh.BuildNext(alice, head, oh.NextLink{Remove: []string{devices[active-1].DeviceID}, By: &devices[0]})
		stored = append(stored, head)
	}
	return stored, oh.BuildNext(alice, head, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &devices[0]})
}

func TestApprove_theDeviceThatFillsTheAccountIsAdmitted(t *testing.T) {
	stored, link := fleetApproval(t, oh.WireMaxDevicesPerAccount-1, false)
	script(stored, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("the device that fills the account is admitted: %s", out)
	}
}

func TestApprove_oneDevicePastTheLimitIsRefusedAsTheDeviceLimitAndNothingIsWritten(t *testing.T) {
	stored, link := fleetApproval(t, oh.WireMaxDevicesPerAccount, false)
	script(stored, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	// MUTATION: no device-limit in the chain rule — a device past the limit is
	// admitted, and every fan-out is bounded by a number that is not true.
	if !strings.Contains(out, `"DEVICE_LIMIT"`) || !strings.Contains(out, fmt.Sprintf(`"limit":%d`, oh.WireMaxDevicesPerAccount)) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want a final DEVICE_LIMIT carrying the limit, got %s", out)
	}
	if oh.Wrote() || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("nothing is written and no session is admitted; wrote %v", oh.Host.TxOps)
	}
}

func TestApprove_aRevokedDeviceFreesASlot(t *testing.T) {
	stored, link := fleetApproval(t, oh.WireMaxDevicesPerAccount, true)
	script(stored, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("a full roster with one revoked takes a new device: %s", out)
	}
}

// THE APPROVAL REGISTERS D WITH ITS DELIVERY KEYS (migration 0204): the
// keys D's request held go onto the credential row in the commit that writes
// it, and the request lets go of its copy.
func TestApprove_writesTheHeldDeliveryKeysOntoTheCredentialRow(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	if !strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("approval refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_credentials", "SET status = 'approved'")
	got := oh.ArgsOf(ops, "INTO device_credentials")
	// MUTATION: oh.DeliveryKeys{} written (the gap) — prekeys.fetch serves an
	// empty hash, the client refuses the bundle, no session to D.
	if !strings.Contains(got, oh.B64(newPhone.DeliveryX25519Pub)) || !strings.Contains(got, oh.B64(newPhone.DeliveryMlkemPub)) {
		t.Fatalf("the credential row carries the held delivery keys; got %s", got)
	}
	// MUTATION: the approved request keeps a second copy of the keys.
	if sql := oh.SQLOf(ops, "SET status = 'approved'"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("the approved request lets go of its keys: %s", sql)
	}
}

func TestApprove_aRequestHoldingNoDeliveryKeysIsRefusedByName(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["delivery_x25519_pub"], row["delivery_mlkem_pub"] = "", ""
	script([]oh.RosterLink{g, v2}, row)

	out := oh.RunMain(t, main, approve(link))

	// MUTATION: approved anyway — D registered with no delivery key.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMissing) ||
		oh.Wrote() || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_missing, no write, no admission; got %s", out)
	}
}

func TestApprove_heldDeliveryKeysTheCredentialDoesNotCommitToAreRefusedByName(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	row := joinRow(oh.B64(make([]byte, 32)))
	row["delivery_x25519_pub"], row["delivery_mlkem_pub"] = oh.B64(thief.DeliveryX25519Pub), oh.B64(thief.DeliveryMlkemPub)
	script([]oh.RosterLink{g, v2}, row)

	out := oh.RunMain(t, main, approve(link))

	// MUTATION: the held keys written unchecked — D served keys its credential
	// does not commit to.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMismatch) ||
		oh.Wrote() || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_mismatch, no write, no admission; got %s", out)
	}
}

// The approval's commit, executed by tests/specs/admission-delivery-keys-sql.test.ts
// after device-join-request's.
func TestApprove_vectors(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))
	oh.RunMain(t, main, approve(link))
	oh.CommitVector(t, filepath.Join("..", "..", "tests", "vectors", "device-approve-ops.json"),
		"WRITE_DEVICE_APPROVE_VECTORS", "approve", "INTO device_rosters", "INTO device_credentials")
}
