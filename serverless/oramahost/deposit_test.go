//go:build !wasip1

// The delivery plane's shared pieces: the framing the server
// checks of a deposit, the capability seam, the intro calendar,
// the unit budgets and the purges.
package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// depositWire is the version byte every framed deposit of these tests carries.
const depositWire = byte(DepositWireVersion)

func depositOf(k int, version, suite byte) []byte {
	b := make([]byte, k*DepositClassBytes)
	b[0], b[1] = version, suite
	return b
}

func TestCheckDepositFraming_namesEachRefusal(t *testing.T) {
	for _, c := range []struct {
		name   string
		blob   []byte
		k      int
		code   string
		reason string
	}{
		{"one class", depositOf(1, depositWire, 1), 1, "", ""},
		{"the most classes", depositOf(WireDepositMaxClasses, depositWire, 1), WireDepositMaxClasses, "", ""},
		// MUTATION: a size that is no whole class accepted — a covert channel
		// beside the class rule.
		{"a byte short", depositOf(1, depositWire, 1)[:DepositClassBytes-1], 0, "DEPOSIT_MALFORMED", "size"},
		{"a byte over", append(depositOf(1, depositWire, 1), 0), 0, "DEPOSIT_MALFORMED", "size"},
		{"empty", nil, 0, "DEPOSIT_MALFORMED", "size"},
		// MUTATION: K_MAX unchecked — a 9-class blob stored.
		{"past the most classes", depositOf(WireDepositMaxClasses+1, depositWire, 1), 0, "DEPOSIT_MALFORMED", "size"},
		// MUTATION: the version left at 1 — the wire before the tell (no fourth
		// field in the sealed plaintext) is stored for devices that refuse it.
		{"version 1, the wire before the tell", depositOf(1, 1, 1), 0, "DEPOSIT_MALFORMED", "version"},
		{"version 3", depositOf(1, 3, 1), 0, "DEPOSIT_MALFORMED", "version"},
		{"version 0", depositOf(1, 0, 1), 0, "DEPOSIT_MALFORMED", "version"},
		// MUTATION: suite 0 read as malformed, or as suite 1.
		{"no suite", depositOf(1, depositWire, 0), 0, "VALIDATION_FAILED", ReasonNoSuite},
		{"suite 9", depositOf(1, depositWire, 9), 0, "VALIDATION_FAILED", ReasonUnsupportedSuite},
	} {
		k, code, reason := CheckDepositFraming(c.blob)
		if k != c.k || code != c.code || reason != c.reason {
			t.Errorf("%s: got (%d, %q, %q), want (%d, %q, %q)", c.name, k, code, reason, c.k, c.code, c.reason)
		}
	}
}

// The framing cases of A's deposit vectors: the same blobs the TS
// opener judges, judged here by the same names.
func TestCheckDepositFraming_vectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "deposit.json"))
	if err != nil {
		t.Fatalf("tests/vectors/deposit.json (builder A's) must be there: %v", err)
	}
	var v struct {
		Constants struct {
			WireVersion int `json:"wire_version"`
		} `json:"constants"`
		Framing []struct {
			Name   string `json:"name"`
			Blob   string `json:"blob"`
			Expect string `json:"expect"`
			K      int    `json:"k"`
			Reason string `json:"reason"`
		} `json:"framing"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Framing) == 0 {
		t.Fatal("deposit.json holds no framing cases")
	}
	// MUTATION: the server's version moved without the client's (or the other
	// way) — every deposit a device seals is refused `version` at the door.
	if v.Constants.WireVersion != DepositWireVersion || DepositWireVersion != 2 {
		t.Fatalf("the wire version: vectors %d, server %d, want 2", v.Constants.WireVersion, DepositWireVersion)
	}
	for _, c := range v.Framing {
		blob, err := base64.StdEncoding.DecodeString(c.Blob)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		k, code, reason := CheckDepositFraming(blob)
		if c.Expect == "ok" {
			if code != "" || k != c.K {
				t.Errorf("%s: want ok k=%d, got (%d, %q, %q)", c.Name, c.K, k, code, reason)
			}
			continue
		}
		if code != c.Expect && !(code == "VALIDATION_FAILED" && reason == c.Reason) {
			t.Errorf("%s: want %s/%s, got %s/%s", c.Name, c.Expect, c.Reason, code, reason)
		}
		if c.Reason != "" && reason != c.Reason {
			t.Errorf("%s: want reason %s, got %s", c.Name, c.Reason, reason)
		}
	}
}

func TestAckUnlessDepositFramed_boundsTheTextBeforeDecoding(t *testing.T) {
	ResetHost()
	out := captureAck(t, func() {
		if _, _, ok := AckUnlessDepositFramed(strings.Repeat("A", DepositMaxBase64+4)); ok {
			t.Fatal("refused")
		}
	})
	if !strings.Contains(out, `"code":"DEPOSIT_MALFORMED"`) || !strings.Contains(out, `"reason":"size"`) {
		t.Fatalf("a text past the bound is a size refusal: %s", out)
	}
	out = captureAck(t, func() { AckUnlessDepositFramed("not base64!") })
	if !strings.Contains(out, `"reason":"blob_encoding"`) {
		t.Fatalf("an encoding fault is its own name: %s", out)
	}
	out = captureAck(t, func() {
		AckUnlessDepositFramed(base64.StdEncoding.EncodeToString(depositOf(1, depositWire, 0)))
	})
	if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"no_suite"`) {
		t.Fatalf("a suite fact is answered as one: %s", out)
	}
	var k int
	captureAck(t, func() {
		_, k, _ = AckUnlessDepositFramed(base64.StdEncoding.EncodeToString(depositOf(2, depositWire, 1)))
	})
	if k != 2 {
		t.Fatalf("a framed deposit passes with its classes: %d", k)
	}
}

func TestCallerCapability_credentialAndUnreadableGrantAreTwoFacts(t *testing.T) {
	ResetHost()
	if _, ok := CallerCapability(); ok {
		t.Fatal("no grant: a credential socket")
	}
	Host.CallerCapability = `{"cap_id":"` + strings.Repeat("a", 32) + `","resource":"d1.` + strings.Repeat("b", 32) + `","issuer_device":"did-x","expires_at":9}`
	g, ok := CallerCapability()
	if !ok || g.CapID != strings.Repeat("a", 32) || DoorIDOfResource(g.Resource) != strings.Repeat("b", 32) {
		t.Fatalf("the grant reads: %+v %v", g, ok)
	}
	// MUTATION: an unreadable grant answered false — the socket would be
	// served as a credential socket.
	Host.CallerCapability = `{"resource":""}`
	if g, ok := CallerCapability(); !ok || g.CapID != "" {
		t.Fatalf("an unreadable grant is still a capability socket: %+v %v", g, ok)
	}
}

func TestCapabilityMint_readsTheGrantAndSaysARefusal(t *testing.T) {
	ResetHost()
	m, ok := CapabilityMint("d1."+strings.Repeat("c", 32), DoorTTLSeconds)
	if !ok || m.Token == "" || !IsHex32(m.CapID) || len(Host.CapabilityMints) != 1 ||
		Host.CapabilityMints[0].TTLSeconds != DoorTTLSeconds {
		t.Fatalf("minted: %+v %v %+v", m, ok, Host.CapabilityMints)
	}
	Host.RejectCapabilityMints = true
	if _, ok := CapabilityMint("d1."+strings.Repeat("c", 32), DoorTTLSeconds); ok {
		t.Fatal("the gateway's 0 is a refusal")
	}
}

func TestDoorIDOfResource_onlyTheDoorFormat(t *testing.T) {
	id := strings.Repeat("0f", 16)
	for res, want := range map[string]string{
		"d1." + id:                  id,
		"d2." + id:                  "",
		"d1." + strings.ToUpper(id): "",
		"d1." + id[:31]:             "",
		"mailbox-" + id:             "",
		"d1." + id + "/x":           "",
	} {
		if got := DoorIDOfResource(res); got != want {
			t.Errorf("%q: got %q want %q", res, got, want)
		}
	}
}

func TestIntroCalendar(t *testing.T) {
	ms := time.Date(2026, 11, 30, 23, 59, 0, 0, time.UTC).UnixMilli()
	if IntroKeyEpoch(ms) != 202611 || PreviousIntroKeyEpoch(202611) != 202610 || PreviousIntroKeyEpoch(202701) != 202612 {
		t.Fatal("YYYYMM, UTC, the year turning")
	}
	jan := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	// MUTATION: only the current epoch redeemable — a token drawn on the 31st
	// fails on the 1st.
	if !IntroRedeemableEpoch(202612, jan) || !IntroRedeemableEpoch(202701, jan) || IntroRedeemableEpoch(202611, jan) {
		t.Fatal("the current and the previous month, no other")
	}
	if SecondsToNextUTCDay(ms) != 60 {
		t.Fatalf("a minute to midnight: %d", SecondsToNextUTCDay(ms))
	}
	if IntroTokensPerDay("FREE") != 20 || IntroTokensPerDay("PREMIUM") != 60 || IntroTokensPerDay("VIP") != 60 {
		t.Fatal("the day's budget by tier")
	}
}

func TestIntroSeed_missingAndMalformedAreTwoFacts(t *testing.T) {
	ResetHost()
	if _, r := IntroSeed(); r != ReasonIntroSeedMissing {
		t.Fatalf("missing: %q", r)
	}
	Host.Secrets[IntroSeedSecret] = strings.Repeat("z", 64)
	if _, r := IntroSeed(); r != ReasonIntroSeedMalformed {
		t.Fatalf("not hex: %q", r)
	}
	Host.Secrets[IntroSeedSecret] = strings.Repeat("ab", 31)
	if _, r := IntroSeed(); r != ReasonIntroSeedMalformed {
		t.Fatalf("short: %q", r)
	}
	Host.Secrets[IntroSeedSecret] = strings.Repeat("ab", 32)
	if s, r := IntroSeed(); r != "" || len(s) != 32 {
		t.Fatalf("well formed: %d %q", len(s), r)
	}
}

func TestDoorMintBudget_aBatchSpendsItsUnitsInOneStatement(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 11, 8, 12, 34, 56, 0, time.UTC).UnixMilli()
	Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":2}]}`}
	out := captureAck(t, func() {
		if !AckDoorMintBudgetSpent("user-1", "contact", 64) {
			t.Fatal("within budget")
		}
	})
	if out != "" {
		t.Fatalf("nothing answered on a spend: %s", out)
	}
	ops := CommitWith(t, "WITH RECURSIVE unit")
	// MUTATION: the stamp to the millisecond — the time at rest is the minute.
	stamp := float64(Host.ClockMs / 60000 * 60000)
	if ops[1].Args[0] != float64(2) || ops[1].Args[1] != "doormint:user-1" || ops[1].Args[2] != stamp ||
		ops[1].Args[6] != float64(ContactDoorBatchesPerDay) {
		t.Fatalf("two units of the contact budget, stamped at the minute: %v", ops[1].Args)
	}

	ResetHost()
	Host.ClockMs = time.Date(2026, 11, 8, 12, 34, 56, 0, time.UTC).UnixMilli()
	Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`}
	Host.QueryResults = []string{`{"rows":[{"looked_up_at":` + jsonInt(Host.ClockMs/60000*60000-3600000) + `},{"looked_up_at":` + jsonInt(Host.ClockMs/60000*60000) + `}]}`}
	out = captureAck(t, func() {
		if AckDoorMintBudgetSpent("user-1", "intro", 1) {
			t.Fatal("over budget")
		}
	})
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"door_mint_budget"`) ||
		!strings.Contains(out, `"retry_after":82800`) {
		t.Fatalf("refused by name with the wait until the older stamp leaves the day: %s", out)
	}
}

func jsonInt(n int64) string { b, _ := json.Marshal(n); return string(b) }

func TestBudgetRetryAfter_manyUnitsWaitForAsManySlots(t *testing.T) {
	now := int64(10 * userLookupDayMs)
	stamps := []int64{now - 23*userLookupHourMs, now - 22*userLookupHourMs, now - 1}
	// Limit 3, holding 3: one unit waits for the oldest, two for the second.
	if got := retryAfterFor(stamps, now, 3-1+1, 3-1+1); got != 3600 {
		t.Fatalf("one unit: %d", got)
	}
	if got := retryAfterFor(stamps, now, 3-2+1, 3-2+1); got != 7200 {
		t.Fatalf("two units: %d", got)
	}
}

// What hangs off a door or a mailbox goes while the door or the mailbox still
// stands to find it by.
func TestMailboxPurgeOps_dependentsBeforeWhatTheyAreFoundBy(t *testing.T) {
	for name, c := range map[string]struct {
		ops     []DBOp
		closing string
	}{
		"device":  {MailboxDevicePurgeOps("user-1", "ios-a"), "DELETE FROM mailbox_doors"},
		"account": {MailboxAccountPurgeOps("user-1"), "UPDATE mailbox_doors"},
	} {
		ops := c.ops
		at := func(fragment string) int {
			for i, op := range ops {
				if strings.Contains(op.SQL, fragment) {
					return i
				}
			}
			t.Fatalf("%s: no statement %q", name, fragment)
			return -1
		}
		// MUTATION: the mailbox deleted first — its deposits are left with no
		// way to find them.
		// MUTATION: the doors' counts not deleted — a mailbox id given again
		//   (none is, but nothing proves it) inherits shut doors, and the rows outlive the device.
		if !(at("DELETE FROM mailbox_door_stored") < at("DELETE FROM mailboxes") &&
			at("DELETE FROM deposits") < at("DELETE FROM mailboxes") &&
			at("DELETE FROM mailbox_seq") < at("DELETE FROM mailboxes") &&
			at("DELETE FROM intro_spent") < at(c.closing) &&
			at("substr(caller_user_id, -32)") < at(c.closing)) {
			t.Fatalf("%s: dependents first: %v", name, ops)
		}
	}
	acct := MailboxAccountPurgeOps("user-1")
	for _, fragment := range []string{"DELETE FROM intro_issued", "DELETE FROM account_records",
		"UPDATE file_claims SET released_min"} {
		found := false
		for _, op := range acct {
			found = found || strings.Contains(op.SQL, fragment)
		}
		// MUTATION: one of them dropped — the account's issuance counts, its
		// sealed records outlive it, or its DM files stay pinned until their
		// retention.
		if !found {
			t.Fatalf("the account's %q goes too", fragment)
		}
	}
}

// A vanished account's doors are closed and marked, never deleted: a
// contact holding one is told ACCOUNT_VANISHED from it. A removed device's
// doors are deleted: its account goes on, and re-hands doors.
func TestMailboxAccountPurgeOps_closesTheDoorsAsVanished(t *testing.T) {
	for _, op := range MailboxAccountPurgeOps("user-1") {
		// MUTATION: the doors deleted with the account — a contact meets
		// DOOR_CLOSED and waits for a hand-over that never comes.
		if strings.Contains(op.SQL, "DELETE FROM mailbox_doors") {
			t.Fatalf("the account's doors are kept: %s", op.SQL)
		}
	}
	var closing []DBOp
	for _, op := range MailboxAccountPurgeOps("user-1") {
		if strings.Contains(op.SQL, "UPDATE mailbox_doors") {
			closing = append(closing, op)
		}
	}
	// MUTATION: `vanished = 1` dropped — the door reads as closed by a block.
	if len(closing) != 1 || !strings.Contains(closing[0].SQL, "vanished = 1") ||
		!strings.Contains(closing[0].SQL, "revoked_min = COALESCE(revoked_min, ?)") {
		t.Fatalf("closed and marked vanished, an earlier closing kept: %v", closing)
	}
	for _, op := range MailboxDevicePurgeOps("user-1", "ios-a") {
		if strings.Contains(op.SQL, "vanished") {
			t.Fatalf("a device's removal marks no vanish: %s", op.SQL)
		}
	}
}

// A vanish releases the account's DM files and queues them for erasure in the
// same commit, after the release.
func TestMailboxAccountPurgeOps_queuesTheReleasedClaimsAfterTheRelease(t *testing.T) {
	release, queue := -1, -1
	for i, op := range MailboxAccountPurgeOps("user-1") {
		if strings.Contains(op.SQL, "UPDATE file_claims SET released_min") {
			release = i
		}
		if strings.Contains(op.SQL, "INSERT INTO file_erasures") {
			queue = i
		}
	}
	// MUTATION: the queue dropped, or before the release — the vanished
	// account's DM files wait for the hourly pass, or are never queued.
	if release < 0 || queue < release {
		t.Fatalf("released, then queued; release %d queue %d", release, queue)
	}
}

// A friend code lives ten minutes and the screen showing it renews it: the
// budget binds by the hour (30) and by the day (120), never the day's figure alone.
func TestDoorMintBudget_qrBindsByTheHourAndTheDay(t *testing.T) {
	if QRDoorsPerHour != 30 || QRDoorsPerDay != 120 {
		t.Fatalf("the friend-code budget: %d an hour, %d a day", QRDoorsPerHour, QRDoorsPerDay)
	}
	ResetHost()
	Host.ClockMs = time.Date(2026, 11, 8, 12, 34, 56, 0, time.UTC).UnixMilli()
	Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`}
	captureAck(t, func() {
		if !AckDoorMintBudgetSpent("user-1", "qr", 1) {
			t.Fatal("within budget")
		}
	})
	ops := CommitWith(t, "WITH RECURSIVE unit")
	// MUTATION: the day's limit passed as the hour's — 120 codes in one hour.
	if ops[1].Args[1] != "doorqr:user-1" || ops[1].Args[6] != float64(QRDoorsPerHour) ||
		ops[1].Args[10] != float64(QRDoorsPerDay) {
		t.Fatalf("one unit of the friend-code budget, the hour's and the day's limits: %v", ops[1].Args)
	}

	// The hour full (its oldest stamp 50 minutes ago): refused, waiting for that stamp to leave
	// the hour, not the day.
	ResetHost()
	Host.ClockMs = time.Date(2026, 11, 8, 12, 34, 56, 0, time.UTC).UnixMilli()
	now := Host.ClockMs / 60000 * 60000
	Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`}
	rows := make([]string, 0, QRDoorsPerHour)
	for i := 0; i < QRDoorsPerHour; i++ {
		rows = append(rows, `{"looked_up_at":`+jsonInt(now-50*60000+int64(i)*60000)+`}`)
	}
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`}
	out := captureAck(t, func() {
		if AckDoorMintBudgetSpent("user-1", "qr", 1) {
			t.Fatal("over the hour's budget")
		}
	})
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"retry_after":600`) {
		t.Fatalf("refused by name with the wait until the oldest stamp leaves the hour: %s", out)
	}
}
