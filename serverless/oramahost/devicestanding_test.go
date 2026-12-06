//go:build !wasip1

// What the server knows about a device that calls.
//
// "Removed" is final and "not registered yet" heals in seconds; a new phone's
// first message and a removed phone's next one must not get the same answer —
// and a read that failed must not pass for either.
package oramahost

import (
	"strings"
	"testing"
)

func res(rows ...map[string]interface{}) DBOpResult { return DBOpResult{Rows: rows} }

func roster(json string) DBOpResult {
	return res(map[string]interface{}{"roster_blob": json})
}

var none = res()

// Real, signed links: the standing reads a stored blob with the same
// exact-key parser as every other reader, so a hand-written fragment of one
// is not a roster at all.
var (
	standingAcct = NewFakeAccount("user-1", 0x11)
	standingA    = NewFakeDevice(standingAcct, "ios-a", 0x21)
	standingB    = NewFakeDevice(standingAcct, "ios-b", 0x22)
	standingV2   = BuildNext(standingAcct, BuildGenesis(standingAcct, standingA),
		NextLink{Add: []FakeDevice{standingB}, By: &standingA})
)

func noneRevoked() string { return Wire(standingV2).Blob }

func revoking(id string) string {
	return Wire(BuildNext(standingAcct, standingV2, NextLink{Remove: []string{id}, By: &standingA})).Blob
}

func TestDeviceStandingFrom_registeredWhileItsCredentialIsHere(t *testing.T) {
	got, ok := DeviceStandingFrom("ios-a", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-a", "lapsed": float64(0)}), none, none, none,
	})
	if !ok || got != "registered" {
		t.Fatalf("want registered, got %q (ok=%v)", got, ok)
	}
}

func TestDeviceStandingFrom_revokedByTheDurableRecord_evenOnceTheRosterForgotIt(t *testing.T) {
	// "Clear from Removed" drops the roster entry; the server
	// must still say "removed", not "retry".
	got, ok := DeviceStandingFrom("ios-b", []DBOpResult{
		none, res(map[string]interface{}{"device_id": "ios-b"}), roster(noneRevoked()), none,
	})
	if !ok || got != "revoked" {
		t.Fatalf("want revoked, got %q (ok=%v)", got, ok)
	}
}

func TestDeviceStandingFrom_theRecordOutranksACredential(t *testing.T) {
	// A credential for an id the record names should not exist; if one does,
	// the device is still removed — "final" means final (security review).
	got, ok := DeviceStandingFrom("ios-b", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-b"}),
		res(map[string]interface{}{"device_id": "ios-b"}),
		none,
		none,
	})
	if !ok || got != "revoked" {
		t.Fatalf("want revoked, got %q (ok=%v)", got, ok)
	}
}

func TestDeviceStandingFrom_revokedByTheRoster_forARevocationFromBeforeTheRecord(t *testing.T) {
	got, ok := DeviceStandingFrom("ios-b", []DBOpResult{
		none, none, roster(revoking("ios-b")), none,
	})
	if !ok || got != "revoked" {
		t.Fatalf("want revoked, got %q (ok=%v)", got, ok)
	}
}

// The roster is committed before the purges that
// delete a revoked device's credential. Between the two — or for good, if the
// purge was lost — the device still has a credential; the latest roster's
// revocation must outrank it.
func TestDeviceStandingFrom_theLatestRostersRevocationOutranksACredentialNotYetPurged(t *testing.T) {
	got, ok := DeviceStandingFrom("ios-b", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-b"}), none, roster(revoking("ios-b")), none,
	})
	if !ok || got != "revoked" {
		t.Fatalf("want revoked, got %q (ok=%v)", got, ok)
	}
}

// A blob is read with exact keys. `encoding/json`
// would have matched "REVOKED" to the `revoked` field; the TS parser would
// not, and two readers of one blob would disagree about who is removed.
func TestDeviceStandingFrom_aMiscasedKeyIsNotARoster(t *testing.T) {
	miscased := strings.Replace(revoking("ios-b"), `"revoked":`, `"Revoked":`, 1)
	if _, ok := DeviceStandingFrom("ios-b", []DBOpResult{none, none, roster(miscased), none}); ok {
		t.Fatal("a blob with a miscased key must not be read as a roster")
	}
}

func TestDeviceStandingFrom_unknownIsNotRevoked(t *testing.T) {
	// A new phone whose registration is still in its outbox.
	if got, ok := DeviceStandingFrom("ios-new", []DBOpResult{none, none, roster(noneRevoked()), none}); !ok || got != "unknown" {
		t.Fatalf("want unknown, got %q (ok=%v)", got, ok)
	}
	if got, ok := DeviceStandingFrom("ios-new", []DBOpResult{none, none, none, none}); !ok || got != "unknown" {
		t.Fatalf("an account with no roster yet: want unknown, got %q", got)
	}
	if got, ok := DeviceStandingFrom("", nil); !ok || got != "unknown" {
		t.Fatalf("an empty id is an unprovisioned install: want unknown, got %q", got)
	}
}

func TestDeviceStandingFrom_aFailedReadIsAFailureNotAnAnswer(t *testing.T) {
	// An error inside one query of a batch arrives in that
	// result; read as empty rows it passed for "not registered yet".
	failed := DBOpResult{Error: "database is locked"}
	for i, results := range [][]DBOpResult{
		{failed, none, none, none},
		{none, failed, none, none},
		{none, none, failed, none},
		{none, none, none, failed},
		{none, none, roster("not json"), none},
		{none, none, none},
	} {
		if _, ok := DeviceStandingFrom("ios-b", results); ok {
			t.Fatalf("case %d: a failed or unreadable lookup must not be an answer", i)
		}
	}
}

func TestDeviceStanding_readsAllFourInOneBatch(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"device_id":"ios-b"}]},{"rows":[]},{"rows":[]}]}`}
	if got, ok := DeviceStanding("u1", "ios-b"); !ok || got != "revoked" {
		t.Fatalf("want revoked, got %q (ok=%v)", got, ok)
	}
}

func TestConnectionRefusal_refusesOnlyARemovedDevice(t *testing.T) {
	// A removed phone could still change group settings,
	// delete conversations and reach the wallet — every call but the few that
	// asked. The router asks for all of them; a phone still registering is
	// NOT refused, since its own registration comes through the same socket.
	cases := []struct {
		op       string
		standing string
		ok       bool
		code     string
		refused  bool
		retry    bool
	}{
		{"conversation.update", "registered", true, "", false, false},
		{"conversation.update", "unknown", true, "", false, false},
		{"conversation.update", "revoked", true, "DEVICE_REVOKED", true, false},
		{"conversation.update", "", false, "STORAGE_ERROR", true, true},
		// A subscription is asked about under no op at all.
		{"", "revoked", true, "DEVICE_REVOKED", true, false},
		// How a removed device learns it was removed: refused, it never could,
		// and the removed-device screen never came (security review).
		{"roster.fetch", "revoked", true, "", false, false},
	}
	for _, c := range cases {
		code, _, retry, refused := ConnectionRefusal(c.op, c.standing, c.ok)
		if code != c.code || refused != c.refused || retry != c.retry {
			t.Fatalf("%q %q ok=%v: got code=%q refused=%v retry=%v", c.op, c.standing, c.ok, code, refused, retry)
		}
	}
}

func joinRow(status string) DBOpResult { return res(map[string]interface{}{"status": status}) }

func TestDeviceStandingFrom_aDeviceWaitingForApprovalIsPending(t *testing.T) {
	// A device that joined with the seed is refused until a roster
	// lists it — including after its request expired, when it must ask again.
	// "withdrawn": the phone asked to join, then started a recovery;
	// it waits on that recovery, still pending at the gateway.
	for _, status := range []string{"pending", "expired", "withdrawn"} {
		got, ok := DeviceStandingFrom("ios-new", []DBOpResult{none, none, roster(noneRevoked()), joinRow(status)})
		if !ok || got != "pending" {
			t.Fatalf("%s request: want pending, got %q (ok=%v)", status, got, ok)
		}
	}
}

func TestDeviceStandingFrom_aDeniedDeviceIsDenied(t *testing.T) {
	got, ok := DeviceStandingFrom("ios-new", []DBOpResult{none, none, roster(noneRevoked()), joinRow("denied")})
	if !ok || got != "denied" {
		t.Fatalf("want denied, got %q (ok=%v)", got, ok)
	}
}

func TestDeviceStandingFrom_theCredentialAndTheRevocationOutrankARequest(t *testing.T) {
	// An approved device keeps its request row; once registered it is
	// registered, and once revoked it is revoked, whatever the row says.
	cred := res(map[string]interface{}{"device_id": "ios-new", "lapsed": float64(0)})
	if got, _ := DeviceStandingFrom("ios-new", []DBOpResult{cred, none, none, joinRow("approved")}); got != "registered" {
		t.Fatalf("want registered, got %q", got)
	}
	rec := res(map[string]interface{}{"device_id": "ios-new"})
	if got, _ := DeviceStandingFrom("ios-new", []DBOpResult{none, rec, none, joinRow("approved")}); got != "revoked" {
		t.Fatalf("want revoked, got %q", got)
	}
	// Approved with no credential and no revocation cannot happen — the
	// approval writes both in one commit — so it is not an answer.
	if _, ok := DeviceStandingFrom("ios-new", []DBOpResult{none, none, none, joinRow("approved")}); ok {
		t.Fatal("an approval without its credential must not pass for an answer")
	}
}

func TestConnectionRefusal_holdsAPendingOrDeniedDeviceToItsOwnRequest(t *testing.T) {
	for _, standing := range []string{"pending", "denied"} {
		want := "DEVICE_PENDING"
		if standing == "denied" {
			want = "DEVICE_DENIED"
		}
		for _, op := range []string{"message.create", "conversation.update", "account.vanish",
			"device.approve", "device.join-list", "device.join-challenge", "recovery.cancel", ""} {
			code, _, retry, refused := ConnectionRefusal(op, standing, true)
			if !refused || code != want || retry {
				t.Fatalf("%s %q: got code=%q refused=%v retry=%v", standing, op, code, refused, retry)
			}
		}
		for _, op := range []string{"device.join-request", "device.join-status", "device.join-reveal",
			"roster.fetch", "roster.chain", "recovery.vault-status", "recovery.unlock",
			"recovery.start", "recovery.status", "recovery.complete"} {
			if _, _, _, refused := ConnectionRefusal(op, standing, true); refused {
				t.Fatalf("%s %q must stay open", standing, op)
			}
		}
	}
	// A removed device is not a pending one: only the roster reads stay open —
	// the chain is how its own review records the removal.
	for _, op := range []string{"roster.fetch", "roster.chain"} {
		if _, _, _, refused := ConnectionRefusal(op, "revoked", true); refused {
			t.Fatalf("a removed device must still read %q to learn of its removal", op)
		}
	}
	for _, op := range []string{"recovery.unlock", "device.join-request", "sync.deltas"} {
		if _, _, _, refused := ConnectionRefusal(op, "revoked", true); !refused {
			t.Fatalf("a removed device must not reach %q", op)
		}
	}
}

// A credential whose window has run out by the database clock is
// "expired" — its own answer, not "registered", and not "revoked" either.
func TestDeviceStandingFrom_aLapsedCredentialIsExpired(t *testing.T) {
	got, ok := DeviceStandingFrom("ios-a", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-a", "lapsed": float64(1)}), none, none, none,
	})
	if !ok || got != "expired" {
		t.Fatalf("want expired, got %q (ok=%v)", got, ok)
	}
	// A revocation still outranks it.
	got, _ = DeviceStandingFrom("ios-a", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-a", "lapsed": float64(1)}),
		res(map[string]interface{}{"device_id": "ios-a"}), none, none,
	})
	if got != "revoked" {
		t.Fatalf("want revoked over expired, got %q", got)
	}
	// A comparison that is not 0/1 is not an answer.
	if _, ok := DeviceStandingFrom("ios-a", []DBOpResult{
		res(map[string]interface{}{"device_id": "ios-a"}), none, none, none,
	}); ok {
		t.Fatal("a credential row without the lapse comparison must not be read as an answer")
	}
}

// The three roster writers reach their functions, which judge an expired
// co-signer on the database clock: a revive passes, anything else is refused
// for good there — refused here, a roster change queued before the lapse would
// wait forever and hold back the revive.
func TestConnectionRefusal_anExpiredDeviceMayReadItsChainAndReachTheRosterWritersOnly(t *testing.T) {
	for _, c := range []struct {
		op      string
		refused bool
	}{
		{"roster.fetch", false},
		{"roster.chain", false},
		{"roster.publish", false},
		{"device.approve", false},
		{"device.revoke", false},
		{"message.create", true},
		{"recovery.cancel", true},
		{"device.deny", true},
	} {
		code, _, retryable, refused := ConnectionRefusal(c.op, "expired", true)
		if refused != c.refused {
			t.Fatalf("%s: refused=%v, want %v", c.op, refused, c.refused)
		}
		if refused && (code != "DEVICE_EXPIRED" || retryable) {
			t.Fatalf("%s: want a final DEVICE_EXPIRED, got %s retryable=%v", c.op, code, retryable)
		}
		if _, message, _, _ := ConnectionRefusal(c.op, "expired", true); refused && message != DeviceExpiredMessage {
			t.Fatalf("%s: DEVICE_EXPIRED must say inactive, never the final lapse; got %q", c.op, message)
		}
	}
}
