//go:build !wasip1

package oramahost

// The cipher suite on every object the server reads:
// stripped, unknown and swapped are three facts, and each has its own answer.
// The shared vectors (tests/vectors/roster-chain.json, group-state-chain.json)
// hold the same cases against the TS client; this holds the Go-only ones.

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestRequireKnownSuite_namesEachFactApart(t *testing.T) {
	if err := RequireKnownSuite(SuiteCurrent, "x"); err != nil {
		t.Fatalf("the current suite is known: %v", err)
	}
	// Zero is not a suite: an absent key, a zeroed column and an uninitialised
	// integer all read as 0.
	for _, s := range []int64{0, -1} {
		se := AsSuiteError(RequireKnownSuite(s, "x"))
		if se == nil || se.Reason != ReasonNoSuite {
			t.Fatalf("suite %d: want %s, got %v", s, ReasonNoSuite, se)
		}
	}
	se := AsSuiteError(RequireKnownSuite(9, "x"))
	if se == nil || se.Reason != ReasonUnsupportedSuite || se.Suite != 9 {
		t.Fatalf("an unknown suite is unsupported_suite, got %v", se)
	}
	if !strings.Contains(se.Error(), "[unsupported_suite]") {
		t.Fatalf("the message carries the name, got %q", se.Error())
	}
}

func TestJsonSuite_readsOnlyAWholeKnownNumber(t *testing.T) {
	cases := map[string]string{
		``:     ReasonNoSuite,
		`null`: ReasonNoSuite,
		`"1"`:  ReasonNoSuite,
		`1.5`:  ReasonNoSuite,
		`0`:    ReasonNoSuite,
		`true`: ReasonNoSuite,
		`9`:    ReasonUnsupportedSuite,
	}
	for raw, want := range cases {
		_, err := jsonSuite(json.RawMessage(raw), "x")
		se := AsSuiteError(err)
		if se == nil || se.Reason != want {
			t.Fatalf("%q: want %s, got %v", raw, want, err)
		}
	}
	if s, err := jsonSuite(json.RawMessage(`1`), "x"); err != nil || s != SuiteCurrent {
		t.Fatalf("1 is the current suite: %d %v", s, err)
	}
}

func TestCredentialWire_namesItsSuiteAndRefusesUnknownOrAbsent(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	wire := EncodeCredential(phone.Signed(alice))
	if wire[1] != SuiteCurrent {
		t.Fatalf("the byte after the version is the suite, got %d", wire[1])
	}
	for byteValue, want := range map[byte]string{0: ReasonNoSuite, 9: ReasonUnsupportedSuite} {
		bad := append([]byte(nil), wire...)
		bad[1] = byteValue
		_, err := DecodeCredential(bad)
		if se := AsSuiteError(err); se == nil || se.Reason != want {
			t.Fatalf("suite byte %d: want %s, got %v", byteValue, want, err)
		}
	}
}

func TestSuite_isAFieldOfEverySignedByteString(t *testing.T) {
	defer RegisterOtherTestSuite()()
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	g := BuildGenesis(alice, phone)

	other := phone.Credential
	other.Suite = OtherTestSuite
	for name, pair := range map[string][2][]byte{
		"credential": {CanonicalDeviceCredential(phone.Credential), CanonicalDeviceCredential(other)},
		"keys hash":  {DeviceKeysHash(phone.Credential), DeviceKeysHash(other)},
		"group-state link": {
			CanonicalGroupStateLink(GroupStateFields{Suite: SuiteCurrent, ConversationID: "c", PrevStateHash: make([]byte, 32)}),
			CanonicalGroupStateLink(GroupStateFields{Suite: OtherTestSuite, ConversationID: "c", PrevStateHash: make([]byte, 32)}),
		},
	} {
		// MUTATION: the suite left out of the bytes — a swap verifies.
		if bytes.Equal(pair[0], pair[1]) {
			t.Fatalf("%s: the bytes under suite 2 are the bytes under suite 1", name)
		}
	}
	swapped := g
	swapped.Suite = OtherTestSuite
	if bytes.Equal(CanonicalRosterBase(g), CanonicalRosterBase(swapped)) {
		t.Fatal("roster link: the bytes under suite 2 are the bytes under suite 1")
	}
	// The chain says so as a signature that fails, not as anything about suites.
	step := AcceptGenesis(swapped, alice.UserID, alice.AccountPublicKey(), nil)
	if step.Kind != StepRefused || step.Reason != RefuseBadCosignature {
		t.Fatalf("a swapped suite is a signature over other bytes, got %s %q", step.Kind, step.Reason)
	}
}

func TestAckSuiteRefusal_namesTheFact(t *testing.T) {
	for suite, want := range map[int64]string{0: ReasonNoSuite, 9: ReasonUnsupportedSuite} {
		ResetHost()
		err := RequireKnownSuite(suite, "signed_prekey")
		out := RunMain(t, func() { AckSuiteRefusal(err) }, "")
		if !strings.Contains(out, `"reason":"`+want+`"`) || !strings.Contains(out, "VALIDATION_FAILED") {
			t.Fatalf("suite %d: want a final refusal named %s, got %s", suite, want, out)
		}
	}
}

func TestGroupStateLink_aSuiteFactIsNamedNotWordedAsMalformed(t *testing.T) {
	alice := NewTestGroupAccount("user-1", 0x11)
	good := SignTestGroupLink("c-1", nil, alice, "2026-10-01T00:00:00.000Z", alice)
	var blob map[string]interface{}
	if err := json.Unmarshal([]byte(good.Link.LinkBlob), &blob); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(map[string]interface{}){
		ReasonNoSuite:          func(b map[string]interface{}) { delete(b, "suite") },
		ReasonUnsupportedSuite: func(b map[string]interface{}) { b["suite"] = 9 },
	} {
		copyBlob := map[string]interface{}{}
		for k, v := range blob {
			copyBlob[k] = v
		}
		mutate(copyBlob)
		raw, _ := json.Marshal(copyBlob)
		c := GroupStateCandidate{
			ConversationID: "c-1", CallerUserID: alice.UserID, Seq: 0,
			LinkBlob: string(raw), AuthorSig: good.Link.AuthorSig, CreatedAt: good.Link.CreatedAt,
		}
		if _, _, reason := ReadGroupStateCandidate(c); reason != name {
			t.Fatalf("want %s, got %q", name, reason)
		}
	}
}

func TestActiveDeviceKey_aCredentialRowWithoutASuiteIsACorruptStoreNotTheCurrentSuite(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	head := &ChainHead{Roster: BuildGenesis(alice, phone)}
	key := base64Of(phone.Credential.Ed25519Pub)
	row := func(suiteJSON string) string {
		return `{"rows":[{` + suiteJSON + `"ed25519_pub":"` + key + `","registered_at_ms":1,"lapsed":0}]}`
	}
	// The signing device's suite is read from its credential row, and from
	// nothing a request carried (migration 0172).
	ResetHost()
	Host.QueryResults = []string{row(`"suite":1,`)}
	_, suite, _, standing, err := ActiveDeviceKey(head, alice.UserID, phone.DeviceID)
	if err != nil || standing != "active" || suite != SuiteCurrent {
		t.Fatalf("want an active device under suite 1, got %d %q %v", suite, standing, err)
	}
	// MUTATION: the row's suite not checked — a row written with none (0) is
	// read as the current suite, and the action it signs verifies under it.
	for _, bad := range []string{`"suite":0,`, ``, `"suite":9,`} {
		ResetHost()
		Host.QueryResults = []string{row(bad)}
		_, _, _, _, err := ActiveDeviceKey(head, alice.UserID, phone.DeviceID)
		if _, corrupt := err.(*CorruptChainError); !corrupt {
			t.Fatalf("%q: a credential row that names no known suite is a corrupt store, got %v", bad, err)
		}
	}
}

func base64Of(b []byte) string { return B64(b) }

func TestRenewal_movesTheWindowAndNothingElse_notTheSuite(t *testing.T) {
	defer RegisterOtherTestSuite()()
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	g := BuildGenesis(alice, phone)
	head := AcceptGenesis(g, alice.UserID, alice.AccountPublicKey(), nil).Head
	later := "2026-09-26T00:00:00.000Z"

	honest := phone.Renewed(later)
	step := ExtendChain(head, BuildNext(alice, g, NextLink{Renew: &honest, By: &phone, IssuedAt: later}), alice.AccountPublicKey())
	if step.Kind != StepExtended {
		t.Fatalf("an honest renewal extends the chain, got %s %q", step.Kind, step.Reason)
	}
	// MUTATION: the suite left out of the renewal rule — a renewal that changes
	// the primitives the keys are for is read as the same device.
	other := honest
	other.Credential.Suite = OtherTestSuite
	step = ExtendChain(head, BuildNext(alice, g, NextLink{Renew: &other, By: &phone, IssuedAt: later}), alice.AccountPublicKey())
	if step.Kind != StepRefused || step.Reason != RefuseRenewalMalformed {
		t.Fatalf("a renewal that changes the suite is refused, got %s %q", step.Kind, step.Reason)
	}
}

func TestCredentialRowOps_writeAndHoldTheSuiteOfTheCredentialNotTheCurrentOne(t *testing.T) {
	defer RegisterOtherTestSuite()()
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	g := BuildGenesis(alice, phone)
	other := phone.Credential
	other.Suite = OtherTestSuite
	signed := SignedDeviceCredential{DeviceCredential: other, AccountSig: make([]byte, 64)}

	keys := DeliveryKeys{X25519Pub: phone.DeliveryX25519Pub, MlkemPub: phone.DeliveryMlkemPub}
	insert := CredentialRowOp("user-1", signed, keys, "Pixel", g)
	if !strings.Contains(insert.SQL, "device_name, suite, delivery_x25519_pub, delivery_mlkem_pub") {
		t.Fatalf("the credential is written with its suite, got %s", insert.SQL)
	}
	// MUTATION: the constant written instead of the credential's own.
	found := false
	for _, a := range insert.Args {
		if v, ok := a.(int64); ok && v == OtherTestSuite {
			found = true
		}
	}
	if !found {
		t.Fatalf("the insert carries the credential's suite, got %v", insert.Args)
	}
	update := CredentialRowUpdate("user-1", signed, keys, g)
	if !strings.Contains(update.SQL, "AND suite = ?") {
		t.Fatalf("a renewal is held to the suite of the row it replaces, got %s", update.SQL)
	}
}

// Suite 2 is a session suite: known, and named only by the
// objects of a pairwise session, none of which a function reads. On an
// object the server reads it is the fourth fact, wrong_scope — never "unknown"
// (the build knows it), never "no suite", never a signature that fails.
func TestSuite2_isKnownAndRefusedOnEveryObjectTheServerReadsAsWrongScope(t *testing.T) {
	if !IsKnownSuite(SuiteSparsePQ) || knownSuites[SuiteSparsePQ] != ScopeSession {
		t.Fatalf("suite 2 is known, as a session suite: %q", knownSuites[SuiteSparsePQ])
	}
	if knownSuites[SuiteCurrent] != ScopeEveryObject {
		t.Fatalf("suite 1 names every object: %q", knownSuites[SuiteCurrent])
	}
	// MUTATION: the scope not checked — a credential, a roster link or a
	// deposit under suite 2 would be read as suite 1's bytes under another number.
	se := AsSuiteError(RequireKnownSuite(SuiteSparsePQ, "x"))
	if se == nil || se.Reason != ReasonWrongScope || se.Suite != SuiteSparsePQ {
		t.Fatalf("suite 2 on an object is wrong_scope, got %v", se)
	}
	if !strings.Contains(se.Error(), "[wrong_scope]") {
		t.Fatalf("the message carries the name, got %q", se.Error())
	}
	if _, err := jsonSuite(json.RawMessage(`2`), "x"); AsSuiteError(err) == nil || AsSuiteError(err).Reason != ReasonWrongScope {
		t.Fatalf("a JSON suite 2 is wrong_scope, got %v", err)
	}

	// A credential's suite byte.
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	wire := EncodeCredential(phone.Signed(alice))
	wire[1] = SuiteSparsePQ
	if _, err := DecodeCredential(wire); AsSuiteError(err) == nil || AsSuiteError(err).Reason != ReasonWrongScope {
		t.Fatalf("a credential under suite 2 is wrong_scope, got %v", err)
	}

	// A deposit's suite byte: the reason the mailbox answers with.
	blob := depositOf(1, depositWire, SuiteSparsePQ)
	if _, code, reason := CheckDepositFraming(blob); code != "VALIDATION_FAILED" || reason != ReasonWrongScope {
		t.Fatalf("a deposit under suite 2 is VALIDATION_FAILED wrong_scope, got %s %s", code, reason)
	}

	// The answer a function gives: a final refusal by that name.
	ResetHost()
	out := RunMain(t, func() { AckSuiteRefusal(RequireKnownSuite(SuiteSparsePQ, "signed_prekey")) }, "")
	if !strings.Contains(out, `"reason":"wrong_scope"`) || !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("want a final refusal named wrong_scope, got %s", out)
	}
}

func TestGroupStateLink_suite2IsWrongScopeNotUnsupported(t *testing.T) {
	alice := NewTestGroupAccount("user-1", 0x11)
	good := SignTestGroupLink("c-1", nil, alice, "2026-10-01T00:00:00.000Z", alice)
	var blob map[string]interface{}
	if err := json.Unmarshal([]byte(good.Link.LinkBlob), &blob); err != nil {
		t.Fatal(err)
	}
	blob["suite"] = SuiteSparsePQ
	raw, _ := json.Marshal(blob)
	c := GroupStateCandidate{
		ConversationID: "c-1", CallerUserID: alice.UserID, Seq: 0,
		LinkBlob: string(raw), AuthorSig: good.Link.AuthorSig, CreatedAt: good.Link.CreatedAt,
	}
	// MUTATION: the guard folding every suite fact into unsupported_suite.
	if _, _, reason := ReadGroupStateCandidate(c); reason != ReasonWrongScope {
		t.Fatalf("want %s, got %q", ReasonWrongScope, reason)
	}
}

// V10: the facts of each suite, and every limit at the
// largest envelope any suite gives — so no limit moved when suite 2's facts
// arrived, while suite 1 is sealed.
func TestWireSizes_perSuiteFactsAndTheLimitsAtTheLargestSuite(t *testing.T) {
	if WireSealedHeaderBytesSuite2 != 24+326+16 {
		t.Fatalf("suite 2's sealed header is nonce + 326 + tag, got %d", WireSealedHeaderBytesSuite2)
	}
	if WireSealedHandshakeBytesSuite2 != WireSealedHandshakeBytesSuite1+2 {
		t.Fatalf("suite 2's handshake front is suite 1's and the initiator's u16 set, got %d", WireSealedHandshakeBytesSuite2)
	}
	// Suite 2's control size is its own: 1408, so a control carrying its
	// handshake and certificate is one 8192 deposit class.
	if WireControlBytesSuite1 != 2048 || WireControlBytesSuite2 != 1408 {
		t.Fatalf("control sizes 2048 / 1408, got %d / %d", WireControlBytesSuite1, WireControlBytesSuite2)
	}
	envelope := func(header, handshake, control int) int {
		ratchet := WireEnvelopeFramingBytes + header + control + WireAeadOverheadBytes
		return WireEnvelopeFramingBytes + handshake + ratchet
	}
	s1 := envelope(WireSealedHeaderBytesSuite1, WireSealedHandshakeBytesSuite1, WireControlBytesSuite1)
	s2 := envelope(WireSealedHeaderBytesSuite2, WireSealedHandshakeBytesSuite2, WireControlBytesSuite2)
	// MUTATION: the limit taken at one suite's sizes, or at the smaller — the
	// mailbox would refuse suite 1's handshake-carrying envelope.
	if LargestEnvelope != s1 || s2 >= s1 {
		t.Fatalf("the largest envelope is suite 1's (%d), suite 2's is smaller (%d); generated %d", s1, s2, LargestEnvelope)
	}
	if s1-s2 != 2072-2+(2048-1408) {
		t.Fatalf("a suite-2 envelope: header 2072 smaller, front 2 larger, control 640 smaller, got %d", s1-s2)
	}
}

// The set a signed prekey advertises (anchat-prekey-v5):
// a u16 bitmap, bit n-1 for suite n. Zero is not a set, and a set naming no
// suite this build knows is nothing it can select; each is refused by its own
// name. Every set naming a known suite passes, an unknown bit beside it included
// (a later build's {2, 3}).
func TestRequireSessionSuites_zeroAndNoKnownSuiteAreRefusedByName(t *testing.T) {
	for _, set := range []int64{
		SessionSuiteBit(SuiteCurrent),
		SessionSuiteBit(SuiteSparsePQ),
		SessionSuiteBit(SuiteCurrent) | SessionSuiteBit(SuiteSparsePQ),
		// MUTATION (an unknown bit refused): a later build's set is refused.
		SessionSuiteBit(SuiteSparsePQ) | SessionSuiteBit(3),
		SessionSuiteBit(SuiteCurrent) | SessionSuiteBit(16),
	} {
		if err := RequireSessionSuites(set, "signed_prekey"); err != nil {
			t.Fatalf("set %#x names a known suite: %v", set, err)
		}
	}
	// MUTATION: dropping the zero check lets 0 through (0 &^ mask == 0).
	se := AsSuiteError(RequireSessionSuites(0, "signed_prekey"))
	if se == nil || se.Reason != ReasonNoSessionSuites {
		t.Fatalf("0 is no set: want %s, got %v", ReasonNoSessionSuites, se)
	}
	if !strings.Contains(se.Error(), "[no_session_suites]") {
		t.Fatalf("the message carries the name, got %q", se.Error())
	}
	// MUTATION: a mask of every bit (or no mask check) lets these through.
	for _, set := range []int64{
		SessionSuiteBit(3),                       // suite 3 alone: not known
		SessionSuiteBit(3) | SessionSuiteBit(16), // unknown suites only
		1 << 16,                                  // past the u16
		SessionSuiteBit(SuiteSparsePQ) | 1<<16,   // a known bit, and one past the u16
		-1,
	} {
		se := AsSuiteError(RequireSessionSuites(set, "signed_prekey"))
		if se == nil || se.Reason != ReasonUnsupportedSessionSuites {
			t.Fatalf("set %#x: want %s, got %v", set, ReasonUnsupportedSessionSuites, se)
		}
	}
	// A suite registered for a test past the u16 never widens the set.
	defer RegisterOtherTestSuite()()
	if se := AsSuiteError(RequireSessionSuites(-1, "x")); se == nil || se.Reason != ReasonUnsupportedSessionSuites {
		t.Fatalf("a suite past the u16 adds no bit: got %v", se)
	}
	ResetHost()
	out := RunMain(t, func() { AckSuiteRefusal(RequireSessionSuites(0, "signed_prekey")) }, "")
	if !strings.Contains(out, `"reason":"no_session_suites"`) || !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("a refused set is answered by its name, final: %s", out)
	}
}
