//go:build !wasip1

// The roster chain's shared test vectors: the Go server and the TS
// client must compute the SAME bytes, the SAME hashes and the SAME verdicts.
// `tests/vectors/roster-chain.json` is written by the TS suite
// (tests/specs/roster-vectors.test.ts) and read, unchanged, by both.
package oramahost

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type wireLink struct {
	RosterBlob string `json:"roster_blob"`
	AccountSig string `json:"account_sig"`
	Cosig      string `json:"cosig"`
}

type rosterVectors struct {
	UserID           string `json:"user_id"`
	AccountPublicKey string `json:"account_public_key"`
	Links            []struct {
		wireLink
		BaseHex          string `json:"base_hex"`
		CosignedHex      string `json:"cosigned_hex"`
		AccountSignedHex string `json:"account_signed_hex"`
		HashHex          string `json:"hash_hex"`
	} `json:"links"`
	Accepted []struct {
		Name    string     `json:"name"`
		Links   []wireLink `json:"links"`
		Primary string     `json:"primary"`
	} `json:"accepted"`
	Refused []struct {
		Name        string     `json:"name"`
		Links       []wireLink `json:"links"`
		StopVersion int64      `json:"stop_version"`
		Reason      string     `json:"reason"`
	} `json:"refused"`
	Unparseable []struct {
		Name string   `json:"name"`
		Link wireLink `json:"link"`
		// Set when the refusal is the cipher suite's own fact: no_suite or
		// unsupported_suite. Empty for anything else.
		SuiteReason string `json:"suite_reason"`
	} `json:"unparseable"`
	Times []struct {
		Value string `json:"value"`
		Valid bool   `json:"valid"`
	} `json:"times"`
	Ed25519 []struct {
		Name      string `json:"name"`
		PublicKey string `json:"public_key"`
		Message   string `json:"message"`
		Signature string `json:"signature"`
		Valid     bool   `json:"valid"`
	} `json:"ed25519"`
}

func loadVectors(t *testing.T) rosterVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "roster-chain.json"))
	if err != nil {
		t.Fatalf("read shared vectors: %v", err)
	}
	var v rosterVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode shared vectors: %v", err)
	}
	return v
}

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		t.Fatalf("base64: %v", err)
	}
	return b
}

func parseWire(t *testing.T, l wireLink) RosterLink {
	t.Helper()
	link, err := ParseRosterBlob(l.RosterBlob, l.AccountSig, l.Cosig)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return link
}

func TestVectors_rebuildToTheSameBytesAndHashes(t *testing.T) {
	v := loadVectors(t)
	if len(v.Links) == 0 {
		t.Fatal("the vectors hold no links")
	}
	for i, l := range v.Links {
		link := parseWire(t, l.wireLink)
		if got := hex.EncodeToString(CanonicalRosterBase(link)); got != l.BaseHex {
			t.Fatalf("link %d: base form differs\n got %s\nwant %s", i, got, l.BaseHex)
		}
		if got := hex.EncodeToString(CosignedBytes(link)); got != l.CosignedHex {
			t.Fatalf("link %d: co-signed bytes differ", i)
		}
		if got := hex.EncodeToString(AccountSignedBytes(link, link.Cosig)); got != l.AccountSignedHex {
			t.Fatalf("link %d: account-signed bytes differ", i)
		}
		if got := hex.EncodeToString(RosterLinkHash(link)); got != l.HashHex {
			t.Fatalf("link %d: hash differs", i)
		}
	}
}

func TestVectors_walkAsOneAcceptedChain(t *testing.T) {
	v := loadVectors(t)
	links := make([]RosterLink, 0, len(v.Links))
	for _, l := range v.Links {
		links = append(links, parseWire(t, l.wireLink))
	}
	walk := WalkChain(nil, links, v.UserID, mustB64(t, v.AccountPublicKey), nil)
	if walk.Kind != WalkAccepted {
		t.Fatalf("want accepted, got %s (%s at %d)", walk.Kind, walk.At.Reason, walk.At.Version)
	}
	if walk.Head.Roster.RosterVersion != int64(len(v.Links)) {
		t.Fatalf("head at %d, want %d", walk.Head.Roster.RosterVersion, len(v.Links))
	}
}

func TestVectors_acceptTheRoleMoves(t *testing.T) {
	v := loadVectors(t)
	if len(v.Accepted) == 0 {
		t.Fatal("the vectors hold no further accepted chains")
	}
	for _, c := range v.Accepted {
		links := make([]RosterLink, 0, len(c.Links))
		for _, l := range c.Links {
			links = append(links, parseWire(t, l))
		}
		walk := WalkChain(nil, links, v.UserID, mustB64(t, v.AccountPublicKey), nil)
		if walk.Kind != WalkAccepted {
			t.Fatalf("%s: want accepted, got %s (%s at %d)", c.Name, walk.Kind, walk.At.Reason, walk.At.Version)
		}
		if walk.Head.Roster.PrimaryDeviceID != c.Primary {
			t.Fatalf("%s: primary %q, want %q", c.Name, walk.Head.Roster.PrimaryDeviceID, c.Primary)
		}
	}
}

func TestVectors_refuseToParseWhatTheClientCannotParse(t *testing.T) {
	v := loadVectors(t)
	if len(v.Unparseable) == 0 {
		t.Fatal("the vectors hold no unparseable blobs")
	}
	for _, c := range v.Unparseable {
		_, err := ParseRosterBlob(c.Link.RosterBlob, c.Link.AccountSig, c.Link.Cosig)
		if err == nil {
			t.Fatalf("%s: parsed, want an error", c.Name)
		}
		// A suite fact is named as one, and nothing else is dressed as one: the
		// two facts never share a representation.
		got := ""
		if se := AsSuiteError(err); se != nil {
			got = se.Reason
		}
		if got != c.SuiteReason {
			t.Fatalf("%s: refused as %q (%v), want suite reason %q", c.Name, got, err, c.SuiteReason)
		}
	}
}

func TestVectors_strictTimesAgreeWithTheClient(t *testing.T) {
	v := loadVectors(t)
	if len(v.Times) == 0 {
		t.Fatal("the vectors hold no times")
	}
	for _, c := range v.Times {
		_, err := ParseStrictTime(c.Value)
		if (err == nil) != c.Valid {
			t.Fatalf("%q: valid=%v, want %v", c.Value, err == nil, c.Valid)
		}
	}
}

func TestVectors_refuseWhereTheClientRefuses(t *testing.T) {
	// A swapped suite needs a second one that is known (the TS side registers
	// the same): refused as a signature over other bytes, which is the binding.
	defer RegisterOtherTestSuite()()
	v := loadVectors(t)
	if len(v.Refused) == 0 {
		t.Fatal("the vectors hold no refused chains")
	}
	for _, c := range v.Refused {
		links := make([]RosterLink, 0, len(c.Links))
		for _, l := range c.Links {
			links = append(links, parseWire(t, l))
		}
		walk := WalkChain(nil, links, v.UserID, mustB64(t, v.AccountPublicKey), nil)
		if walk.Kind != WalkStopped || walk.At.Kind != StepRefused ||
			walk.At.Reason != c.Reason || walk.At.Version != c.StopVersion {
			t.Fatalf("%s: got %s/%s %q at %d, want refused %q at %d",
				c.Name, walk.Kind, walk.At.Kind, walk.At.Reason, walk.At.Version, c.Reason, c.StopVersion)
		}
	}
}

func TestVectors_ed25519StrictAgreesWithTheClient(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.Ed25519 {
		got := VerifyEd25519Strict(mustB64(t, c.Signature), mustB64(t, c.Message), mustB64(t, c.PublicKey))
		if got != c.Valid {
			t.Fatalf("%s: got %v, want %v", c.Name, got, c.Valid)
		}
	}
}

// The Go builders are the TS builders: the same seeds sign the same bytes, and
// serialize to the same JSON. What the function tests build is therefore what
// a device publishes.
func TestBuilders_reproduceTheVectorChain(t *testing.T) {
	v := loadVectors(t)
	alice := NewFakeAccount("11111111-1111-4111-8111-111111111111", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	tablet := NewFakeDevice(alice, "android-tablet", 0x22)
	newPhone := NewFakeDevice(alice, "ios-newphone", 0x23)

	g := BuildGenesis(alice, phone)
	v2 := BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}, By: &phone})
	v3 := BuildNext(alice, v2, NextLink{Remove: []string{phone.DeviceID}, By: &tablet})
	v4 := BuildNext(alice, v3, NextLink{Add: []FakeDevice{newPhone}, Remove: []string{tablet.DeviceID}})

	if B64(alice.AccountPublicKey()) != v.AccountPublicKey {
		t.Fatal("account key differs from the vectors")
	}
	for i, link := range []RosterLink{g, v2, v3, v4} {
		w := Wire(link)
		if w.Blob != v.Links[i].RosterBlob || w.AccountSig != v.Links[i].AccountSig || w.Cosig != v.Links[i].Cosig {
			t.Fatalf("link %d: the Go builder does not reproduce the client's bytes", i)
		}
	}
}

func TestCredentialWire_roundTripsAndRefusesAnythingElse(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	signed := phone.Signed(alice)
	wire := EncodeCredential(signed)

	got, err := DecodeCredential(wire)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !ctEqual(CredentialHash(got.DeviceCredential), CredentialHash(phone.Credential)) {
		t.Fatal("round trip changed the credential")
	}
	if !VerifyCredentialSignature(got, alice.AccountPublicKey()) {
		t.Fatal("the account signature must verify")
	}
	other := NewFakeAccount("user-1", 0x12)
	if VerifyCredentialSignature(got, other.AccountPublicKey()) {
		t.Fatal("another account's key must not verify it")
	}

	for name, bad := range map[string][]byte{
		"trailing byte": append(append([]byte(nil), wire...), 0),
		"truncated":     wire[:len(wire)-1],
		"wrong version": append([]byte{4}, wire[1:]...),
		// The 4.4 shape (retired it): no delivery-key commitment. The
		// version byte alone refuses it, whatever follows.
		// MUTATION: accept credentialWireVersion-1 in DecodeCredential.
		"version 2": append([]byte{2}, wire[1:]...),
		// The older shape, with no suite byte after the version.
		"version 1": append([]byte{1}, wire[2:]...),
		"empty":     {},
	} {
		if _, err := DecodeCredential(bad); err == nil {
			t.Fatalf("%s: must be refused", name)
		}
	}
}

func TestParseRosterBlob_refusesAnythingButV3(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	w := Wire(BuildGenesis(alice, phone))
	if _, err := ParseRosterBlob(w.Blob, w.AccountSig, w.Cosig); err != nil {
		t.Fatalf("a well-formed link must parse: %v", err)
	}
	for name, blob := range map[string]string{
		"v2":           `{"user_id":"user-1","roster_version":1,"devices":[],"revoked":[]}`,
		"not json":     `not json`,
		"fractional":   `{"format":"v3","user_id":"user-1","roster_version":1.5}`,
		"string ver":   `{"format":"v3","user_id":"user-1","roster_version":"1"}`,
		"null devices": `{"format":"v3","user_id":"user-1","roster_version":1,"devices":null,"revoked":[]}`,
	} {
		if _, err := ParseRosterBlob(blob, w.AccountSig, w.Cosig); err == nil {
			t.Fatalf("%s: must be refused", name)
		}
	}
	if _, err := ParseRosterBlob(w.Blob, w.AccountSig, ""); err == nil {
		t.Fatal("a link without its co-signature must be refused")
	}
}

// Strictness beyond the shared S vector: the public key. Go's decoder accepts
// both of these; noble with zip215:false refuses both (checked with noble
// 1.9.7 when this was written: `isSmallOrder()` is true for exactly the eight
// encodings in smallOrderY with either sign, and `verify` of the forgery below
// is false with zip215:false, true with zip215:true).
func TestVerifyEd25519Strict_refusesSmallOrderAndNonCanonicalKeys(t *testing.T) {
	// The identity as a public key: [S]B - [k]A = [S]B for every message, so
	// R = B, S = 1 "verifies" anything under a lax verifier.
	identity, _ := hex.DecodeString("0100000000000000000000000000000000000000000000000000000000000000")
	forged, _ := hex.DecodeString("5866666666666666666666666666666666666666666666666666666666666666" +
		"0100000000000000000000000000000000000000000000000000000000000000")
	if VerifyEd25519Strict(forged, []byte("anything"), identity) {
		t.Fatal("a small-order key must never verify")
	}

	for _, y := range smallOrderY {
		for _, sign := range []byte{0, 0x80} {
			enc := y
			enc[31] |= sign
			if !smallOrderEncoding(enc[:]) {
				t.Fatalf("%x must be recognised as small order", enc)
			}
		}
	}

	// y in [p, 2^255): the 19 non-canonical encodings, with either sign.
	for k := 0; k < 19; k++ {
		enc := make([]byte, 32)
		for i := range enc {
			enc[i] = 0xff
		}
		enc[0] = byte(0xed + k)
		enc[31] = 0x7f
		for _, sign := range []byte{0, 0x80} {
			e := append([]byte(nil), enc...)
			e[31] |= sign
			if canonicalPointEncoding(e) {
				t.Fatalf("y = p + %d must be refused as non-canonical", k)
			}
		}
	}
	pMinus1, _ := hex.DecodeString("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	if !canonicalPointEncoding(pMinus1) {
		t.Fatal("y = p - 1 is canonical")
	}
}

// Every key is read exactly. `encoding/json` matches
// struct fields case-insensitively, so each of these used to parse — as a
// roster the TS parser, reading exact keys, does not see in the same bytes.
func TestParseRosterBlob_readsKeysExactlyAndRefusesUnknownOnes(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	tablet := NewFakeDevice(alice, "android-tablet", 0x22)
	g := BuildGenesis(alice, phone)
	w := Wire(BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}, Remove: nil, By: &phone}))
	revoking := Wire(BuildNext(alice, g, NextLink{Remove: []string{"ios-phone"}, Add: []FakeDevice{tablet}, By: &phone}))
	for name, c := range map[string]struct{ blob, from, to string }{
		"miscased top-level key":    {w.Blob, `"user_id":`, `"User_Id":`},
		"miscased revoked":          {revoking.Blob, `"revoked":`, `"REVOKED":`},
		"unknown top-level key":     {w.Blob, `"format":"v6"`, `"format":"v6","extra":1`},
		"miscased removal profile":  {revoking.Blob, `"profile_at_removal":`, `"Profile_At_Removal":`},
		"key on a 'none' removal":   {revoking.Blob, `{"state":"none"}`, `{"state":"none","version":0}`},
		"unknown removal state":     {revoking.Blob, `{"state":"none"}`, `{"state":"later"}`},
		"miscased primary":          {w.Blob, `"primary_device_id":`, `"Primary_Device_Id":`},
		"miscased entry window":     {w.Blob, `"cred_expires_at":`, `"Cred_Expires_At":`},
		"miscased renewal":          {w.Blob, `"renewed_credential":`, `"Renewed_Credential":`},
		"miscased device entry key": {w.Blob, `"cred_hash":`, `"Cred_Hash":`},
		"unknown device entry key":  {w.Blob, `"cred_hash":`, `"x":1,"cred_hash":`},
		"miscased revoked entry":    {revoking.Blob, `"revoked_at":`, `"Revoked_At":`},
		"unknown credential key":    {w.Blob, `"mlkem_pub":`, `"extra":"a","mlkem_pub":`},
		"miscased authorization":    {w.Blob, `"authorization":`, `"Authorization":`},
		"device key on recovery":    {Wire(BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}})).Blob, `{"kind":"recovery"}`, `{"kind":"recovery","device_id":"x"}`},
		"miscased kind":             {w.Blob, `"kind":"device"`, `"Kind":"device"`},
	} {
		bad := strings.Replace(c.blob, c.from, c.to, 1)
		if bad == c.blob {
			t.Fatalf("%s: the fixture did not change the blob", name)
		}
		if _, err := ParseRosterBlob(bad, w.AccountSig, w.Cosig); err == nil {
			t.Fatalf("%s: must be refused", name)
		}
		if _, err := RevokedEntriesFromBlob(bad); err == nil {
			t.Fatalf("%s: the stored-blob reader must refuse it too", name)
		}
	}
	if _, err := ParseRosterBlob(w.Blob, w.AccountSig, w.Cosig); err != nil {
		t.Fatalf("the unmodified blob must parse: %v", err)
	}
}

// The same id twice in either set.
func TestExtendChain_refusesADeviceListedTwice(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	tablet := NewFakeDevice(alice, "android-tablet", 0x22)
	g := BuildGenesis(alice, phone)
	head := AcceptGenesis(g, alice.UserID, alice.AccountPublicKey(), nil).Head

	twiceActive := BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}, By: &phone})
	twiceActive.Devices = append(twiceActive.Devices, EntryOf(phone.Credential))
	twiceActive.Devices[len(twiceActive.Devices)-1].DeviceID = tablet.DeviceID
	twiceActive = SignLink(alice, twiceActive, phone.Key)

	v2 := BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}, By: &phone})
	v2Head := ExtendChain(head, v2, alice.AccountPublicKey()).Head
	twiceRevoked := BuildNext(alice, v2, NextLink{Remove: []string{tablet.DeviceID}, By: &phone})
	twiceRevoked.Revoked = append(twiceRevoked.Revoked, RevokedEntry{DeviceID: tablet.DeviceID, RevokedAt: "2026-09-25T13:00:00.000Z"})
	twiceRevoked = SignLink(alice, twiceRevoked, phone.Key)

	for name, c := range map[string]struct {
		head *ChainHead
		link RosterLink
	}{"twice in devices": {head, twiceActive}, "twice in revoked": {v2Head, twiceRevoked}} {
		step := ExtendChain(c.head, c.link, alice.AccountPublicKey())
		if step.Kind != StepRefused || step.Reason != RefuseDuplicateDevice {
			t.Fatalf("%s: want refused %s, got %s %s", name, RefuseDuplicateDevice, step.Kind, step.Reason)
		}
	}
}

// A credential signed under the retired label (moved it to v4) is not a
// credential any build verifies: the label is the first signed field.
// MUTATION: LabelDeviceCredential back to "anchat-device-cred-v3".
func TestCredentialSignedUnderTheV3Label_doesNotVerify(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	c := phone.Credential
	v3 := CanonicalBytes("anchat-device-cred-v3", c.Suite, c.UserID, c.DeviceID,
		c.Ed25519Pub, c.X25519Pub, c.MlkemPub, c.DeliveryKeysHash, c.CreatedAt, c.ExpiresAt)
	signed := SignedDeviceCredential{DeviceCredential: c, AccountSig: ed25519.Sign(alice.Identity, v3)}
	if VerifyCredentialSignature(signed, alice.AccountPublicKey()) {
		t.Fatal("a v3-labelled signature must not verify as a v4 credential")
	}
}

// The delivery keys a request carries beside a credential are the ones it
// commits to, or refused by name.
// MUTATION: return "" from ReadDeliveryKeys without DeliveryKeysMatch.
func TestReadDeliveryKeys_holdsTheKeysToTheCommitment(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	b64 := base64.StdEncoding.EncodeToString
	keys, reason := ReadDeliveryKeys(b64(phone.DeliveryX25519Pub), b64(phone.DeliveryMlkemPub), phone.Credential)
	if reason != "" || !ctEqual(keys.X25519Pub, phone.DeliveryX25519Pub) {
		t.Fatalf("the committed keys are read: %q", reason)
	}
	other := NewFakeDevice(alice, "ios-other", 0x31)
	if _, reason := ReadDeliveryKeys(b64(other.DeliveryX25519Pub), b64(other.DeliveryMlkemPub), phone.Credential); reason != ReasonDeliveryKeysMismatch {
		t.Fatalf("another device's keys: %q", reason)
	}
	if _, reason := ReadDeliveryKeys(b64(phone.DeliveryX25519Pub[:31]), b64(phone.DeliveryMlkemPub), phone.Credential); reason != ReasonDeliveryKeysMismatch {
		t.Fatalf("a short key: %q", reason)
	}
	if _, reason := ReadDeliveryKeys("", b64(phone.DeliveryMlkemPub), phone.Credential); reason != ReasonDeliveryKeysMissing {
		t.Fatalf("no key: %q", reason)
	}
	if got := ServedDeliveryKeysHash(phone.Credential.Suite, b64(phone.DeliveryX25519Pub), b64(phone.DeliveryMlkemPub)); got != b64(phone.Credential.DeliveryKeysHash) {
		t.Fatalf("the served commitment is the credential's: %s", got)
	}
	if got := ServedDeliveryKeysHash(phone.Credential.Suite, "", ""); got != "" {
		t.Fatalf("a row with no delivery key serves none: %s", got)
	}
}
