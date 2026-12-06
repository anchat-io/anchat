//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// A device is taken only from the session it bound itself to
// (devicesession.go): the standing a caller's own device has, and what the
// router and every function do with it.

func standingResults(credential []map[string]interface{}, revoked []map[string]interface{}, binding []map[string]interface{}) []DBOpResult {
	return []DBOpResult{{Rows: credential}, {Rows: revoked}, {}, {}, {Rows: binding}, {}}
}

var (
	listedCredential = []map[string]interface{}{{"device_id": "ios-a", "lapsed": float64(0)}}
	lapsedCredential = []map[string]interface{}{{"device_id": "ios-a", "lapsed": float64(1)}}
	revokedRecord    = []map[string]interface{}{{"device_id": "ios-a"}}
	boundToCaller    = []map[string]interface{}{{"session_device_id": TestSessionDeviceID}}
	boundElsewhere   = []map[string]interface{}{{"session_device_id": "did-of-another-phone"}}
)

func TestCallerDeviceStandingFrom_aListedDeviceStandsOnlyThroughItsOwnSession(t *testing.T) {
	ResetHost()
	cases := []struct {
		name    string
		results []DBOpResult
		want    string
	}{
		{"bound to the caller", standingResults(listedCredential, nil, boundToCaller), "registered"},
		{"lapsed, bound to the caller", standingResults(lapsedCredential, nil, boundToCaller), "expired"},
		// MUTATION: the binding not read — a removed phone names another
		// device of the account and is taken for it.
		{"bound to another session", standingResults(listedCredential, nil, boundElsewhere), StandingForeignSession},
		// MUTATION: an unbound device taken as registered — the binding is
		// never asked for, and a removed phone names a device that has none.
		{"bound to none", standingResults(listedCredential, nil, nil), StandingUnbound},
		{"lapsed and bound to none", standingResults(lapsedCredential, nil, nil), StandingUnbound},
		// A removal outranks every binding: final either way.
		{"revoked", standingResults(listedCredential, revokedRecord, boundToCaller), "revoked"},
		{"not registered", standingResults(nil, nil, boundToCaller), "unknown"},
	}
	for _, c := range cases {
		got, ok := CallerDeviceStandingFrom("ios-a", c.results)
		if !ok || got != c.want {
			t.Fatalf("%s: got %q ok=%v, want %q", c.name, got, ok, c.want)
		}
	}
}

func TestCallerDeviceStandingFrom_aSessionBoundToNoDeviceIsNoDevices(t *testing.T) {
	ResetHost()
	Host.CallerDeviceID = ""
	// MUTATION: an empty session compared as a value — a device bound to ""
	// (none ever is) or the lookup skipped, and a key-less session is a device.
	got, ok := CallerDeviceStandingFrom("ios-a", standingResults(listedCredential, nil, boundToCaller))
	if !ok || got != StandingSessionless {
		t.Fatalf("got %q ok=%v", got, ok)
	}
}

func TestCallerDeviceStandingFrom_aFailedOrMissingReadIsAFailureNotAnAnswer(t *testing.T) {
	ResetHost()
	// The binding's read failed: never "unbound", which a device would act on.
	failed := standingResults(listedCredential, nil, nil)
	failed[4].Error = "disk I/O error"
	if _, ok := CallerDeviceStandingFrom("ios-a", failed); ok {
		t.Fatal("a failed binding read must not answer")
	}
	// The standing's four alone: a caller that forgot the binding's reads.
	if _, ok := CallerDeviceStandingFrom("ios-a", standingResults(listedCredential, nil, nil)[:4]); ok {
		t.Fatal("four results are DeviceStanding's, not the caller's device's")
	}
	sessionFailed := standingResults(listedCredential, nil, boundToCaller)
	sessionFailed[5].Error = "disk I/O error"
	if _, ok := CallerDeviceStandingFrom("ios-a", sessionFailed); ok {
		t.Fatal("a failed read of the session's device must not answer")
	}
	if _, ok := CallerDeviceStandingFrom("ios-a", standingResults(listedCredential, nil,
		[]map[string]interface{}{{"session_device_id": ""}})); ok {
		t.Fatal("a binding to no session is not a binding")
	}
}

func TestConnectionRefusal_anUnboundDeviceMayOnlyBind_orSendWhatItSignsItself(t *testing.T) {
	for _, op := range []string{"message.create", "conversation.update", "space.join", "device.rename", ""} {
		code, _, retry, refused := ConnectionRefusal(op, StandingUnbound, true)
		// MUTATION: final — a device that just got approved is refused for
		// good on its first frames, before its bind lands.
		if !refused || code != "DEVICE_UNBOUND" || !retry {
			t.Fatalf("%q: got code=%q refused=%v retry=%v", op, code, refused, retry)
		}
	}
	for _, op := range []string{DeviceBindOp, "roster.publish", "device.approve", "device.revoke",
		"account.vanish", "account.vanish-status", "roster.chain", "roster.fetch",
		// MUTATION: closed — a device approved a moment ago never learns it
		// was, and sits on the waiting screen until relaunched.
		"device.join-status", "device.join-request", "recovery.status", "recovery.complete"} {
		// MUTATION: device.revoke closed — a build that does not bind yet
		// can no longer remove a stolen phone.
		if _, _, _, refused := ConnectionRefusal(op, StandingUnbound, true); refused {
			t.Fatalf("%q must stay open to an unbound device", op)
		}
	}
}

func TestConnectionRefusal_aDeviceNamedByAnotherSession_mayOnlyBindItAgain(t *testing.T) {
	for _, op := range []string{"message.create", "device.revoke", "account.vanish", ""} {
		code, _, retry, refused := ConnectionRefusal(op, StandingForeignSession, true)
		// MUTATION: the signed ops let through here too — harmless only
		// because they verify the device's key, and nothing a session that is
		// not the device's sends needs to reach them. MUTATION: final — the
		// device itself, its hardware key replaced, can never bind again.
		if !refused || code != "DEVICE_SESSION_MISMATCH" || !retry {
			t.Fatalf("%q: got code=%q refused=%v retry=%v", op, code, refused, retry)
		}
	}
	// Its key decides (device-bind): a session that is not the device's
	// cannot sign for it.
	if _, _, _, refused := ConnectionRefusal(DeviceBindOp, StandingForeignSession, true); refused {
		t.Fatal("the device binds this session again")
	}
	// A new install on a hardware key the Keychain kept: it asks to join as a
	// new device through the session the old install bound. MUTATION: closed
	// — that phone can never rejoin the account.
	for _, op := range []string{"device.join-request", "device.join-status", "device.join-reveal", "recovery.start"} {
		if _, _, _, refused := ConnectionRefusal(op, StandingForeignSession, true); refused {
			t.Fatalf("%q stays open to a new install on a kept key", op)
		}
	}
}

func TestConnectionRefusal_aSessionBoundToNoDevice_isRefusedForGood(t *testing.T) {
	for _, op := range []string{"message.create", DeviceBindOp, "device.revoke", ""} {
		code, _, retry, refused := ConnectionRefusal(op, StandingSessionless, true)
		if !refused || code != "DEVICE_SESSION_REQUIRED" || retry {
			t.Fatalf("%q: got code=%q refused=%v retry=%v", op, code, refused, retry)
		}
	}
}

func TestAckUnlessDeviceStands_namesTheBindingsAnswers(t *testing.T) {
	for standing, want := range map[string]string{
		StandingUnbound:        `"code":"DEVICE_UNBOUND","message":"this device has not bound its session yet","retryable":true`,
		StandingForeignSession: `"code":"DEVICE_SESSION_MISMATCH","message":"this session is not the device it names","retryable":true`,
		StandingSessionless:    `"code":"DEVICE_SESSION_REQUIRED","message":"this session is bound to no device","retryable":false`,
	} {
		ResetHost()
		out := captureAck(t, func() { AckUnlessDeviceStands(standing, true) })
		if !strings.Contains(out, want) {
			t.Fatalf("%s: want %s in %s", standing, want, out)
		}
	}
}

func TestCallerDeviceQueries_readTheBindingAndTheSessionsDeviceLast(t *testing.T) {
	ResetHost()
	ops := CallerDeviceQueries("user-a", "ios-a")
	if len(ops) != 6 || !strings.Contains(ops[4].SQL, "FROM device_session_bindings") ||
		!strings.Contains(ops[5].SQL, "session_device_id = ?") {
		t.Fatalf("the four standing reads, the binding, then the session's device: %v", ops)
	}
	if got := ops[5].Args; len(got) != 2 || got[0] != "user-a" || got[1] != TestSessionDeviceID {
		t.Fatalf("the session's device, keyed on the account and the gateway's did: %v", got)
	}
	// MUTATION: the binding read per device only — another account's binding
	// of the same id answers for this one.
	if got := ops[4].Args; len(got) != 2 || got[0] != "user-a" || got[1] != "ios-a" {
		t.Fatalf("keyed on the account and the device: %v", got)
	}
}

func TestDeviceSessionMessage_namesTheAccountTheDeviceAndTheSession_underItsOwnDomain(t *testing.T) {
	got := string(DeviceSessionMessage("user-a", "ios-a", "did-1"))
	if got != "anchat-device-session-v1\nuser-a\nios-a\ndid-1" {
		t.Fatalf("got %q", got)
	}
}

func TestCallerDeviceStandingFrom_aSessionBoundToOneDeviceNamesNoOther(t *testing.T) {
	ResetHost()
	results := standingResults(listedCredential, nil, nil)
	// The session is a removed phone's: its binding is kept, and it names
	// ios-a, which stands and has no binding of its own.
	results[5].Rows = []map[string]interface{}{{"device_id": "ios-removed"}}
	// MUTATION: the session's own device not read — the removed phone names a
	// device that has not bound yet, and is taken for it (or told to bind).
	got, ok := CallerDeviceStandingFrom("ios-a", results)
	if !ok || got != StandingForeignSession {
		t.Fatalf("got %q ok=%v", got, ok)
	}
	// Its own device, named: judged as that device — removed, here.
	results = standingResults(listedCredential, revokedRecord, boundToCaller)
	results[5].Rows = []map[string]interface{}{{"device_id": "ios-a"}}
	if got, ok := CallerDeviceStandingFrom("ios-a", results); !ok || got != "revoked" {
		t.Fatalf("its own device, removed: got %q ok=%v", got, ok)
	}
}

func TestSessionDeviceOf_namesTheDeviceTheSessionIsBoundTo(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{{"device_id": "ios-removed"}})}
	if got, ok := SessionDeviceOf("user-a", "none"); !ok || got != "ios-removed" {
		t.Fatalf("got %q ok=%v", got, ok)
	}
	ResetHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{})}
	if got, ok := SessionDeviceOf("user-a", "none"); !ok || got != "" {
		t.Fatalf("bound to none: got %q ok=%v", got, ok)
	}
	ResetHost()
	// MUTATION: a failed read answered "none" — a removed phone that names no
	// device passes the router.
	if _, ok := SessionDeviceOf("user-a", "none"); ok {
		t.Fatal("a failed read is said")
	}
	ResetHost()
	Host.CallerDeviceID = ""
	if got, ok := SessionDeviceOf("user-a", "none"); !ok || got != "" || len(Host.TxOps) != 0 {
		t.Fatalf("a session bound to no device asks nothing: %q %v", got, ok)
	}
}
