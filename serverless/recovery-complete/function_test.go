//go:build !wasip1

// A recovery completes only after its 24 hours, only if nobody cancelled it,
// and only if it still extends the current head.
package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice    = oh.NewFakeAccount("user-1", 0x11)
	phone    = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	tablet   = oh.NewFakeDevice(alice, "android-tablet", 0x22)
	newPhone = oh.NewFakeDevice(alice, "ios-new", 0x23)

	g        = oh.BuildGenesis(alice, phone)
	recovery = oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	// The recovering phone's hardware key, and its proof held since the start.
	recoveringSession = oh.NewFakeSessionKey(0x72)
	recoveringProof   = recoveringSession.Proof("user-1", "ios-new", newPhone.Key)
)

func pendingRow(executeAfter int64, cancelled interface{}) map[string]interface{} {
	w := oh.Wire(recovery)
	return map[string]interface{}{
		"roster_version": w.Version, "roster_blob": w.Blob, "account_sig": w.AccountSig, "cosig": w.Cosig,
		"credential": newPhone.WireCredential(alice), "device_id": "ios-new",
		"pending_hash":    oh.B64(oh.RosterLinkHash(recovery)),
		"requested_at_ms": executeAfter - oh.RecoveryDelayMs, "execute_after_ms": executeAfter,
		"cancelled_at_ms": cancelled, "cancelled_by": nil, "completed_at_ms": nil,
		// The gateway session the recovery was started through:
		// the recovering phone's, not the caller's (oh.TestSessionDeviceID).
		"session_subject": "wallet-1", "session_device_id": recoveringSession.Did, "session_device_pending": 1,
		"binding_sig": recoveringProof.BindingSig, "session_key_sig": recoveringProof.SessionKeySig,
		"session_key_jwk": recoveringProof.SessionKeyJwk,
		// The delivery keys recovery.start held (migration 0204).
		"delivery_x25519_pub": oh.B64(newPhone.DeliveryX25519Pub), "delivery_mlkem_pub": oh.B64(newPhone.DeliveryMlkemPub),
	}
}

func script(row map[string]interface{}, stored ...oh.RosterLink) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	// The caller, the contacts, then the Space seats of the removed devices: none held.
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`, `{"rows":[]}`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{row}), oh.HeadBatch(alice.AccountPublicKey(), stored...)}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

func due() int64 { return oh.FakeNowMs() - 1000 }

func TestComplete_afterItsDayStoresTheRosterRegistersTheDeviceAndPurgesTheRest(t *testing.T) {
	script(pendingRow(due(), nil), g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"roster_version":2`) {
		t.Fatalf("completion refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials", "SET completed_at_ms",
		"INSERT INTO device_session_bindings")
	if got := oh.ArgsOf(ops, "INTO device_credentials"); !strings.Contains(got, "ios-new") {
		t.Fatalf("the recovering device is registered; got %s", got)
	}
	// Its binding, from the proof the start held, in this commit.
	// MUTATION: no binding at admission — a recovered device removed before
	// its first bind is never ended at the gateway.
	if got := oh.ArgsOf(ops, "INSERT INTO device_session_bindings"); !strings.HasPrefix(got,
		"[[user-1 ios-new "+recoveringSession.Did+" "+recoveringProof.BindingSig+" "+recoveringProof.SessionKeySig+" "+
			recoveringProof.SessionKeyJwk+" user-1 ") {
		t.Fatalf("the recovered device's binding, with its proof: %s", got)
	}
	purge := oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
	if got := oh.ArgsOf(purge, "DELETE FROM device_credentials"); got != "[[user-1 ios-phone]]" {
		t.Fatalf("the lost device is purged as a revocation purges it; got %s", got)
	}
}

func TestComplete_isRefusedBeforeItsDay(t *testing.T) {
	script(pendingRow(oh.FakeNowMs()+3600000, nil), g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_not_due") || oh.Wrote() {
		t.Fatalf("want CONFLICT recovery_not_due and no write, got %s", out)
	}
}

// A recovery of an account with no device is due the moment it
// starts (`execute_after_ms` = the start's now); completion admits at that very
// millisecond, and one before it is still refused.
func TestComplete_admitsAtTheMomentItIsDueAndNotBefore(t *testing.T) {
	script(pendingRow(oh.FakeNowMs(), nil), g)
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("due exactly now must complete: %s", out)
	}
	script(pendingRow(oh.FakeNowMs()+1, nil), g)
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, "recovery_not_due") || oh.Wrote() {
		t.Fatalf("one millisecond early must still be refused: %s", out)
	}
}

func TestComplete_isRefusedAfterACancel(t *testing.T) {
	script(pendingRow(due(), oh.FakeNowMs()-5000), g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, "recovery_cancelled") || oh.Wrote() {
		t.Fatalf("want recovery_cancelled and no write, got %s", out)
	}
}

func TestComplete_isStaleOnceTheHeadMoved(t *testing.T) {
	// An owner's device changed the roster during the 24 hours.
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	script(pendingRow(due(), nil), g, v2)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_stale") {
		t.Fatalf("want CONFLICT recovery_stale, got %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("a stale roster is never stored")
	}
	assertClosedAsStale(t)
}

// A stale recovery was answered CONFLICT and left
// OPEN — the one open recovery recovery.start refuses to replace, and one
// that could never complete. It is closed in the same step, and the account's
// devices are told.
func assertClosedAsStale(t *testing.T) {
	t.Helper()
	ops := oh.CommitWith(t, "SET cancelled_at_ms = ?, cancelled_by = ?", "INTO events")
	if got := oh.ArgsOf(ops, "SET cancelled_at_ms = ?, cancelled_by = ?"); !strings.Contains(got, " stale ") {
		t.Fatalf("closed with cancelled_by = 'stale'; got %s", got)
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO events") {
			if !strings.Contains(op.SQL, "cancelled_by = ?") {
				t.Fatalf("the event must be conditional on this close: %s", op.SQL)
			}
			if got := fmt.Sprint(op.Args); !strings.Contains(got, "recovery.cancelled") || !strings.Contains(got, `"stale":true`) {
				t.Fatalf("the devices are told it is over, and why; got %s", got)
			}
		}
	}
}

func TestComplete_aRaceLostToAnotherLinkClosesTheRecoveryAsStale(t *testing.T) {
	script(pendingRow(due(), nil), g)
	oh.Host.TxResults = []string{oh.TxAutoLost, oh.TxAuto}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{pendingRow(due(), nil)}))

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, "recovery_stale") || !strings.Contains(out, "roster_version_taken") {
		t.Fatalf("want recovery_stale (roster_version_taken), got %s", out)
	}
	assertClosedAsStale(t)
}

func TestComplete_aRecoveryAlreadyClosedAsStaleIsStaleAndWritesNothing(t *testing.T) {
	row := pendingRow(due(), oh.FakeNowMs()-5000)
	row["cancelled_by"] = "stale"
	script(row, g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, "recovery_stale") || oh.Wrote() {
		t.Fatalf("want recovery_stale and no write, got %s", out)
	}
}

func TestComplete_aCancelThatLandsFirstWins(t *testing.T) {
	script(pendingRow(due(), nil), g)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{pendingRow(due(), oh.FakeNowMs())}))

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, "recovery_cancelled") {
		t.Fatalf("want recovery_cancelled, got %s", out)
	}
}

func TestComplete_withNothingPendingIsNotFound(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{})}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

// The account's last device is gone, nothing else can approve, and
// the recovery that waited its 24 hours is AnChat's own proof: the gateway
// admits the session the RECOVERY recorded — not whichever session calls
// complete.
func TestComplete_admitsTheRecordedSessionAtTheGatewayAfterTheCommit(t *testing.T) {
	script(pendingRow(due(), nil), g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"gateway_approved":true`) {
		t.Fatalf("want a completion that asked the gateway; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 {
		t.Fatalf("exactly one admission at the gateway, got %v", oh.Host.DeviceAdmissions)
	}
	if got := oh.Host.DeviceAdmissions[0]; got.Op != "approve" || got.Subject != "wallet-1" || got.Device != recoveringSession.Did {
		t.Fatalf("the recorded session is admitted; got %+v", got)
	}
	if oh.Host.DeviceAdmissions[0].Device == oh.TestSessionDeviceID {
		t.Fatal("the caller's own session must never be the one admitted")
	}
}

func TestComplete_nothingIsAdmittedUnlessTheRecoveryCompleted(t *testing.T) {
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	cases := map[string]func(){
		"before its day": func() { script(pendingRow(oh.FakeNowMs()+3600000, nil), g) },
		"after a cancel": func() { script(pendingRow(due(), oh.FakeNowMs()-5000), g) },
		"stale":          func() { script(pendingRow(due(), nil), g, v2) },
		"a cancel lands first": func() {
			script(pendingRow(due(), nil), g)
			oh.Host.TxResults = []string{oh.TxAutoLost}
			oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{pendingRow(due(), oh.FakeNowMs())}))
		},
	}
	for name, setup := range cases {
		setup()
		oh.RunMain(t, main, `{}`)
		if len(oh.Host.DeviceAdmissions) != 0 {
			t.Fatalf("%s: nothing is admitted at the gateway, got %v", name, oh.Host.DeviceAdmissions)
		}
	}
}

func TestComplete_aGatewayThatRefusesAfterTheCommitIsToldApartAndRetryable(t *testing.T) {
	script(pendingRow(due(), nil), g)
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, "gateway_admission_refused") || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("want a retryable gateway_admission_refused; got %s", out)
	}
	oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials", "SET completed_at_ms")
}

func TestComplete_ourOwnRetryAsksTheGatewayAgain(t *testing.T) {
	row := pendingRow(due(), nil)
	row["completed_at_ms"] = oh.FakeNowMs() - 500
	script(row, g, recovery)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"gateway_approved":true`) ||
		len(oh.Host.DeviceAdmissions) != 1 || oh.Host.DeviceAdmissions[0].Device != recoveringSession.Did {
		t.Fatalf("want a deduped completion that admitted the recorded session; got %s / %v", out, oh.Host.DeviceAdmissions)
	}
}

// THE DEVICE LIMIT (at most 5): the held roster is stored only if it
// still lists no more ACTIVE devices than oh.WireMaxDevicesPerAccount. recovery.start
// refuses a recovery that would exceed it, so a held roster that does is not
// one a start produced; the completion refuses it all the same, as the chain rule
// does for every writer, closes the recovery and answers DEVICE_LIMIT.
func pendingRowFor(link oh.RosterLink) map[string]interface{} {
	row := pendingRow(due(), nil)
	w := oh.Wire(link)
	row["roster_version"], row["roster_blob"], row["account_sig"], row["cosig"] = w.Version, w.Blob, w.AccountSig, w.Cosig
	row["pending_hash"] = oh.B64(oh.RosterLinkHash(link))
	return row
}

func fleetRecovery(active int, freeingOne bool, lists int) (stored []oh.RosterLink, held oh.RosterLink) {
	stored, devices := oh.FleetChain(alice, active)
	head := stored[len(stored)-1]
	if freeingOne {
		head = oh.BuildNext(alice, head, oh.NextLink{Remove: []string{devices[active-1].DeviceID}, By: &devices[0]})
		stored = append(stored, head)
	}
	add := []oh.FakeDevice{newPhone}
	// `lists` devices after the recovery: the held link names enough extra ones
	// to reach it (a hand-built row; recovery.start would have refused them).
	for i := 1; len(head.Devices)+len(add) < lists; i++ {
		add = append(add, oh.NewFakeDevice(alice, fmt.Sprintf("extra-%02d", i), byte(0x90+i)))
	}
	return stored, oh.BuildNext(alice, head, oh.NextLink{Add: add})
}

func TestComplete_theDeviceThatFillsTheAccountIsStored(t *testing.T) {
	stored, held := fleetRecovery(oh.WireMaxDevicesPerAccount-1, false, 0)
	script(pendingRowFor(held), stored...)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the device that fills the account completes: %s", out)
	}
}

func TestComplete_aRosterOverTheLimitIsRefusedAsTheDeviceLimitAndNotStored(t *testing.T) {
	stored, held := fleetRecovery(oh.WireMaxDevicesPerAccount-1, false, oh.WireMaxDevicesPerAccount+1)
	script(pendingRowFor(held), stored...)

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: no device-limit in the chain rule — the roster past the limit is stored.
	if !strings.Contains(out, `"DEVICE_LIMIT"`) || !strings.Contains(out, fmt.Sprintf(`"limit":%d`, oh.WireMaxDevicesPerAccount)) {
		t.Fatalf("want DEVICE_LIMIT with the limit, got %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("a roster over the limit is never stored")
	}
	// Closed, so the owner can start again once a device is removed.
	assertClosedAsStale(t)
}

func TestComplete_aRevokedDeviceFreesASlot(t *testing.T) {
	stored, held := fleetRecovery(oh.WireMaxDevicesPerAccount, true, 0)
	script(pendingRowFor(held), stored...)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a full roster with one revoked takes the recovering device: %s", out)
	}
}

// THE COMPLETION REGISTERS D WITH ITS DELIVERY KEYS (migration 0204): the
// keys recovery.start held go onto the credential row in the commit that
// writes it, and the recovery lets go of its copy.
func TestComplete_writesTheHeldDeliveryKeysOntoTheCredentialRow(t *testing.T) {
	script(pendingRow(due(), nil), g)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("completion refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_credentials", "SET completed_at_ms")
	got := oh.ArgsOf(ops, "INTO device_credentials")
	// MUTATION: oh.DeliveryKeys{} written (the gap) — the recovered device is
	// served an empty hash, its bundle refused, no session to it.
	if !strings.Contains(got, oh.B64(newPhone.DeliveryX25519Pub)) || !strings.Contains(got, oh.B64(newPhone.DeliveryMlkemPub)) {
		t.Fatalf("the credential row carries the held delivery keys; got %s", got)
	}
	// MUTATION: the completed recovery keeps a second copy of the keys.
	if sql := oh.SQLOf(ops, "SET completed_at_ms"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("the completed recovery lets go of its keys: %s", sql)
	}
}

func TestComplete_aRecoveryHoldingNoDeliveryKeysIsRefusedByName(t *testing.T) {
	row := pendingRow(due(), nil)
	row["delivery_x25519_pub"], row["delivery_mlkem_pub"] = "", ""
	script(row, g)

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: completed anyway — D registered with no delivery key.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMissing) ||
		strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_credentials") || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_missing, no credential, no admission; got %s", out)
	}
}

func TestComplete_heldDeliveryKeysTheCredentialDoesNotCommitToAreRefusedByName(t *testing.T) {
	row := pendingRow(due(), nil)
	row["delivery_x25519_pub"], row["delivery_mlkem_pub"] = oh.B64(tablet.DeliveryX25519Pub), oh.B64(tablet.DeliveryMlkemPub)
	script(row, g)

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: the held keys written unchecked.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMismatch) ||
		strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_credentials") || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_mismatch, no credential, no admission; got %s", out)
	}
}

// A recovery closed as stale admits nothing: its held keys go with it.
func TestComplete_closingAsStaleClearsTheHeldDeliveryKeys(t *testing.T) {
	script(pendingRow(due(), nil), g)
	oh.Host.TxResults = []string{oh.TxAutoLost, oh.TxAuto}
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]interface{}{pendingRow(due(), nil)}))

	oh.RunMain(t, main, `{}`)

	ops := oh.CommitWith(t, "SET cancelled_at_ms = ?, cancelled_by = ?")
	// MUTATION: a stale recovery keeps keys for a device it will never admit.
	if sql := oh.SQLOf(ops, "SET cancelled_at_ms = ?, cancelled_by = ?"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("closing as stale clears the held keys: %s", sql)
	}
}

// The completion's commit, executed by tests/specs/admission-delivery-keys-sql.test.ts
// after recovery.start's.
func TestComplete_vectors(t *testing.T) {
	script(pendingRow(due(), nil), g)
	oh.RunMain(t, main, `{}`)
	oh.CommitVector(t, filepath.Join("..", "..", "tests", "vectors", "recovery-complete-ops.json"),
		"WRITE_RECOVERY_COMPLETE_VECTORS", "complete", "INTO device_rosters", "INTO device_credentials")
}
