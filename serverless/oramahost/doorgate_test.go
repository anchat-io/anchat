//go:build !wasip1

// THE DOOR GATE: one judgement of a door for
// every door-socket op; a vanished account's door told apart; an intro token
// bound to the door a read came through.
package oramahost

import (
	"crypto/sha512"
	"encoding/base64"
	"strconv"
	"strings"
	"testing"
)

var (
	gateDoor = strings.Repeat("d", 32)
	gateCap  = strings.Repeat("c", 32)
)

func gateGrant() *DoorGrant {
	return &DoorGrant{CapID: gateCap, Resource: DoorResourcePrefix + gateDoor}
}

func doorRowJSON(extra string) string {
	return `{"rows":[{"user_id":"user-r","kind":"contact","cap_id":"` + gateCap +
		`","expires_min":1000,"revoked_min":null` + extra + `}]}`
}

func runGate(t *testing.T, grant *DoorGrant, after *int64) (string, DoorRow, bool) {
	t.Helper()
	var row DoorRow
	var ok bool
	out := captureAck(t, func() { _, row, ok = DoorGate(grant, 500, after, "test") })
	return out, row, ok
}

func TestDoorGate_everyClosedDoorIsOneName(t *testing.T) {
	cases := map[string]string{
		"unknown":     `{"rows":[]}`,
		"expired":     strings.Replace(doorRowJSON(""), `"expires_min":1000`, `"expires_min":500`, 1),
		"revoked":     strings.Replace(doorRowJSON(""), `"revoked_min":null`, `"revoked_min":7`, 1),
		"another cap": strings.Replace(doorRowJSON(""), gateCap, strings.Repeat("f", 32), 1),
	}
	for name, row := range cases {
		ResetHost()
		Host.QueryResults = []string{row}
		out, _, ok := runGate(t, gateGrant(), nil)
		// MUTATION: a revoked door named apart — a blocked holder learns the block.
		if ok || !strings.Contains(out, `"code":"DOOR_CLOSED"`) {
			t.Fatalf("%s: DOOR_CLOSED, got %s", name, out)
		}
	}
	ResetHost()
	Host.QueryResults = []string{doorRowJSON("")}
	if _, row, ok := runGate(t, gateGrant(), nil); !ok || row.UserID != "user-r" || row.Kind != DoorKindContact {
		t.Fatalf("an open door opens: %+v", row)
	}
	ResetHost()
	// MUTATION: a grant of another form read as a door.
	if out, _, ok := runGate(t, &DoorGrant{CapID: gateCap, Resource: "mailbox-7"}, nil); ok ||
		!strings.Contains(out, "DOOR_CLOSED") || len(Host.Queries) != 0 {
		t.Fatalf("a grant naming no door is closed, nothing read: %s", out)
	}
	ResetHost()
	// MUTATION: a door op on a credential socket served — an account beside a door.
	if out, _, ok := runGate(t, nil, nil); ok || !strings.Contains(out, "DOOR_OP_NEEDS_CAP_SOCKET") {
		t.Fatalf("no grant: refused by name, got %s", out)
	}
}

const vanishStatementFixture = `{"rows":[{"device_id":"ios-r","roster_version":3,"nonce":"n","signed_at":"t","device_sig":"s",` +
	`"vanished_at":"v","cred_ed25519_pub":"e","cred_x25519_pub":"x","cred_mlkem_pub":"m","cred_account_sig":"a",` +
	`"cred_created_at":"c","cred_expires_at":"x2","cred_suite":1,"cred_delivery_keys_hash":"h"}]}`

func TestDoorGate_aVanishedAccountsDoorIsAccountVanishedWithItsProof(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{strings.Replace(doorRowJSON(`,"vanished":1`), `"revoked_min":null`, `"revoked_min":7`, 1)}
	Host.BatchResults = []string{`{"results":[` + vanishStatementFixture + `,{"rows":[{"roster_version":3,"roster_blob":"b","account_sig":"as","cosig":"cs"}]}]}`}
	after := int64(2)
	out, _, ok := runGate(t, gateGrant(), &after)
	// MUTATION: `vanished` ignored — DOOR_CLOSED, and the contact waits for a
	// hand-over from an account that is gone.
	if ok || !strings.Contains(out, `"code":"ACCOUNT_VANISHED"`) || !strings.Contains(out, `"device_sig":"s"`) ||
		!strings.Contains(out, `"delivery_keys_hash":"h"`) || !strings.Contains(out, `"cosig":"cs"`) {
		t.Fatalf("ACCOUNT_VANISHED with the statement and the links: %s", out)
	}
	// The links after the version the asker verified, up to the signed one.
	if !strings.Contains(Host.TxOps[0], `"sql":"`) || !strings.Contains(Host.TxOps[0], `["user-r",2,50]`) {
		t.Fatalf("links after the asker's head: %s", Host.TxOps[0])
	}
	// A vanish with no statement on record is a broken row, never a bare
	// ACCOUNT_VANISHED a device could not verify.
	ResetHost()
	Host.QueryResults = []string{doorRowJSON(`,"vanished":1`)}
	Host.BatchResults = []string{`{"results":[{"rows":[]}]}`}
	if out, _, _ := runGate(t, gateGrant(), nil); !strings.Contains(out, "SERVER_ERROR") {
		t.Fatalf("no statement: SERVER_ERROR, got %s", out)
	}
	// Another capability: closed, never the vanish (a guesser learns nothing).
	ResetHost()
	Host.QueryResults = []string{strings.Replace(doorRowJSON(`,"vanished":1`), gateCap, strings.Repeat("f", 32), 1)}
	if out, _, _ := runGate(t, gateGrant(), nil); !strings.Contains(out, "DOOR_CLOSED") {
		t.Fatalf("another capability: DOOR_CLOSED, got %s", out)
	}
}

func stubCodec() IntroCodec {
	return IntroCodec{
		Input: func(e uint32, t []byte) []byte { return append([]byte{byte(e)}, t...) },
		Hash:  func(in []byte) string { return base64.StdEncoding.EncodeToString(in)[:8] },
		Evaluate: func(seed []byte, e uint32, in []byte) ([]byte, error) {
			s := sha512.Sum512(append(append([]byte{}, seed...), in...))
			return s[:], nil
		},
		NonceBytes: 32, OutputBytes: 64,
	}
}

func stubToken(c IntroCodec, seed []byte, epoch uint32, valid bool) *IntroTokenWire {
	t := make([]byte, 32)
	y, _ := c.Evaluate(seed, epoch, c.Input(epoch, t))
	if !valid {
		y[0] ^= 1
	}
	return &IntroTokenWire{E: int64(epoch), T: base64.StdEncoding.EncodeToString(t), Y: base64.StdEncoding.EncodeToString(y)}
}

func TestIntroTokenOpensRead_bindsTheTokenToTheDoorWithNoUse(t *testing.T) {
	c := stubCodec()
	seed := make([]byte, 32)
	const nowMs = int64(1794139200000) // 2026-11-13
	epoch := IntroKeyEpoch(nowMs)
	setup := func(spend string) {
		ResetHost()
		Host.Secrets[IntroSeedSecret] = strings.Repeat("00", 32)
		Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1}]}`}
		Host.QueryResults = []string{spend}
	}
	run := func(tok *IntroTokenWire) (string, bool) {
		var ok bool
		out := captureAck(t, func() { ok = AckUnlessIntroTokenOpensRead(tok, gateDoor, c, nowMs, "test") })
		return out, ok
	}
	setup(`{"rows":[{"door_id":"` + gateDoor + `","uses":0,"first_spent_min":` + itoa(nowMs/60000) + `}]}`)
	if out, ok := run(stubToken(c, seed, epoch, true)); !ok {
		t.Fatalf("a genuine token opens the read: %s", out)
	}
	ops := CommitWith(t, "INSERT INTO intro_spent")
	// MUTATION: the read counted as a use, or the bind unconditioned — a read
	// spends the deposit the token is for, or rebinds a token spent elsewhere.
	if !strings.Contains(ops[0].SQL, "VALUES (?, ?, ?, 0, ?) ON CONFLICT(token_hash) DO NOTHING") ||
		ops[0].Args[2] != gateDoor {
		t.Fatalf("bound to this door with no use counted: %+v", ops[0])
	}
	setup(`{"rows":[{"door_id":"` + strings.Repeat("e", 32) + `","uses":1,"first_spent_min":` + itoa(nowMs/60000) + `}]}`)
	// MUTATION: the spend's door not compared — one token reads every door.
	if out, ok := run(stubToken(c, seed, epoch, true)); ok || !strings.Contains(out, "INTRO_TOKEN_SPENT") {
		t.Fatalf("a token spent on another door: %s", out)
	}
	setup(`{"rows":[{"door_id":"` + gateDoor + `","uses":0,"first_spent_min":` + itoa(nowMs/60000-IntroTokenWindowMin) + `}]}`)
	if out, ok := run(stubToken(c, seed, epoch, true)); ok || !strings.Contains(out, "INTRO_TOKEN_SPENT") {
		t.Fatalf("past its window: %s", out)
	}
	setup("")
	if out, ok := run(stubToken(c, seed, epoch, false)); ok || !strings.Contains(out, "INTRO_TOKEN_INVALID") || len(Host.TxOps) != 0 {
		t.Fatalf("a forged token binds nothing: %s", out)
	}
	if out, ok := run(nil); ok || !strings.Contains(out, "INTRO_TOKEN_REQUIRED") {
		t.Fatalf("no token: %s", out)
	}
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
