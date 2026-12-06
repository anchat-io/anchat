//go:build !wasip1

// door.profile: a contact door serves the
// profile, the tier and the username tag; an intro door the tier alone.
package main

import (
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"

	oh "anchat/serverless/oramahost"
)

var (
	door  = strings.Repeat("d", 32)
	capID = strings.Repeat("c", 32)
)

// A seed that exists to be committed: it signs only tests (the one tier-cert-issue's
// vectors use) and no namespace has held it.
const testOnlySeedHex = "7e570a1e7e570a1e7e570a1e7e570a1e7e570a1e7e570a1e7e570a1e7e570a1e"

const spent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`

func body(extra string) string {
	return `{"__cap":{"cap_id":"` + capID + `","resource":"d1.` + door + `"}` + extra + `}`
}

func doorRow(kind string) string {
	return `{"rows":[{"user_id":"user-r","kind":"` + kind + `","cap_id":"` + capID + `","expires_min":99999999999,"revoked_min":null}]}`
}

func TestProfile_aContactDoorServesProfileTierAndTag(t *testing.T) {
	oh.ResetHost()
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{doorRow("contact"), `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`, `[]`}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]interface{}{map[string]interface{}{"epoch": 2, "version": 5, "full_blob": "F", "card_blob": "C"}},
		[]interface{}{map[string]interface{}{"username_tag": "tag-r"}},
	)}
	out := oh.RunMain(t, main, body(""))
	// MUTATION: the tag left out — a contact cannot check a handle privately.
	if !strings.Contains(out, `"status":"ok"`) || !strings.Contains(out, `"full_blob":"F"`) ||
		!strings.Contains(out, `"tier":"VIP"`) || !strings.Contains(out, `"username_tag":"tag-r"`) {
		t.Fatalf("profile, tier, tag: %s", out)
	}
	if !strings.Contains(oh.Host.TxOps[0], `"dep:prof:`+door+`"`) {
		t.Fatalf("the door's profile budget: %s", oh.Host.TxOps[0])
	}

	oh.ResetHost()
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{doorRow("contact"), `{"rows":[{"preferences":""}]}`, `{"rows":[]}`}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{map[string]interface{}{"username_tag": nil}})}
	out = oh.RunMain(t, main, body(""))
	// MUTATION: an unpublished profile served as an empty one — two facts, one shape.
	if !strings.Contains(out, `"status":"not_published"`) || !strings.Contains(out, `"username_tag":null`) ||
		!strings.Contains(out, `"tier":"FREE"`) {
		t.Fatalf("not published, no name, FREE: %s", out)
	}
}

// The certificate rides with the profile: signed under the namespace's key, for THIS door's
// account and the tier the answer states.
func TestProfile_aContactDoorCarriesTheTiersCertificate(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1_700_000_000_000
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{doorRow("contact"), `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`, `[]`}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{})}
	out := oh.RunMain(t, main, body(""))
	var a struct {
		Result struct {
			TierCert string `json:"tier_cert"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || a.Result.TierCert == "" {
		t.Fatalf("no certificate: %s", out)
	}
	raw, err := base64.RawURLEncoding.DecodeString(a.Result.TierCert)
	if err != nil || len(raw) < 64 {
		t.Fatalf("certificate bytes: %v", err)
	}
	m, sig := raw[:len(raw)-64], raw[len(raw)-64:]
	pub := ed25519.NewKeyFromSeed(mustSeed(t)).Public().(ed25519.PublicKey)
	// MUTATION: the signature over other bytes — every receiver refuses the certificate.
	if !ed25519.Verify(pub, m, sig) {
		t.Fatal("the certificate is not signed under the namespace key")
	}
	// MUTATION: the caller's id in place of the door's account — a certificate of another account.
	from := time.UnixMilli(1_700_000_000_000).UTC().Format(oh.TierCertTime)
	until := time.UnixMilli(1_700_000_000_000).UTC().Add(oh.TierCertLife).Format(oh.TierCertTime)
	if string(m) != string(oh.TierCertBytes("user-r", "VIP", from, until)) {
		t.Fatal("the certificate names another account, tier or time")
	}
}

func TestProfile_anIntroDoorCarriesNoCertificate(t *testing.T) {
	oh.ResetHost()
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{doorRow("intro")}
	// MUTATION: the certificate on an intro door — a stranger learns more than the tier.
	if out := oh.RunMain(t, main, body("")); strings.Contains(out, "tier_cert") {
		t.Fatalf("an intro door states no certificate: %s", out)
	}
}

func TestProfile_noSeedIsSaidNeverAProfileWithoutItsProof(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact"), `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`, `[]`}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{})}
	// MUTATION: a missing seed answered with the profile and no certificate.
	if out := oh.RunMain(t, main, body("")); !strings.Contains(out, "NAMESPACE_MISCONFIGURED") ||
		!strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a missing seed is said: %s", out)
	}
}

func mustSeed(t *testing.T) []byte {
	t.Helper()
	b, err := hex.DecodeString(testOnlySeedHex)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestProfile_aTierNotReadIsSaidNeverFree(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("contact"), `{"error":"leader lost"}`}
	oh.Host.TxResults = []string{spent}
	// MUTATION: a failed tier read answered FREE — a paying account drawn Free.
	if out := oh.RunMain(t, main, body("")); !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("retryable: %s", out)
	}
}

func TestProfile_anIntroDoorWithoutATokenIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{doorRow("intro")}
	if out := oh.RunMain(t, main, body("")); !strings.Contains(out, "INTRO_TOKEN_REQUIRED") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an intro door takes a token: %s", out)
	}
}

func TestProfile_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-profile-ops.json", []oh.OpsVectorEntry{
		{Name: "door", Kind: "query", SQL: oh.DoorRowSQL},
		{Name: "intro bind", Kind: "exec", SQL: oh.IntroBindSQL},
		{Name: "profile", Kind: "query", SQL: profileSQL},
		{Name: "username tag", Kind: "query", SQL: tagSQL},
	})
}

// One intro token reads a door's profile a few times, no more: counted against the token before the door's 60 an hour, so one
// stranger cannot spend every stranger's profile reads.
func TestProfile_anIntroTokenReadsTheProfileAFewTimes(t *testing.T) {
	clock := time.Date(2026, 11, 8, 12, 0, 0, 0, time.UTC).UnixMilli()
	epoch := oh.IntroKeyEpoch(clock)
	nonce := make([]byte, introvoprf.NonceBytes)
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = 0x5a
	}
	stub := func(s []byte, e uint32, input []byte) ([]byte, error) {
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], e)
		sum := sha512.Sum512(append(append(append([]byte{}, s...), b[:]...), input...))
		return sum[:], nil
	}
	evaluateIntro = stub
	y, _ := stub(seed, epoch, introvoprf.TokenInput(epoch, nonce))
	hash := introvoprf.TokenHash(introvoprf.TokenInput(epoch, nonce))
	tok := fmt.Sprintf(`,"intro_token":{"e":%d,"t":"%s","y":"%s"}`, epoch,
		base64.StdEncoding.EncodeToString(nonce), base64.StdEncoding.EncodeToString(y))
	bound := fmt.Sprintf(`{"rows":[{"door_id":"%s","uses":0,"first_spent_min":%d}]}`, strings.Repeat("d", 32), clock/60000)
	setup := func(charge string) {
		oh.ResetHost()
		oh.Host.ClockMs = clock
		oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("5a", 32)
		oh.Host.QueryResults = []string{doorRow("intro"), bound, `{"rows":[]}`}
		oh.Host.TxResults = []string{oh.TxAuto, charge, spent}
	}

	setup(spent)
	oh.Host.QueryResults = []string{doorRow("intro"), bound, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`, `[]`}
	if out := oh.RunMain(t, main, body(tok)); !strings.Contains(out, `"tier":"VIP"`) {
		t.Fatalf("a token's read: %s", out)
	}
	if !strings.Contains(oh.Host.TxOps[1], `"dep:tokp:`+hash+`"`) || !strings.Contains(oh.Host.TxOps[1], fmt.Sprintf(`,1,%d,`, oh.IntroTokenProfileReads)) ||
		!strings.Contains(oh.Host.TxOps[2], `"dep:prof:`) {
		t.Fatalf("the token's read, then the door's: %v", oh.Host.TxOps)
	}

	setup(`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`)
	out := oh.RunMain(t, main, body(tok))
	// MUTATION: the token's count dropped — one token spends the door's hour.
	if !strings.Contains(out, `"code":"INTRO_TOKEN_SPENT"`) || !strings.Contains(out, `"reason":"intro_token_reads"`) ||
		strings.Contains(strings.Join(oh.Host.TxOps, "\n"), `"dep:prof:`) {
		t.Fatalf("past the token's reads, nothing of the door's spent: %s %v", out, oh.Host.TxOps)
	}
}

// A contact reading through the door gets the evidence of a listed but LAPSED
// signer too: its credential is served to nobody, so the evidence is the only way to judge it.
func TestProfile_aLapsedSignersProfileCarriesItsEvidence(t *testing.T) {
	oh.ResetHost()
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	blob := oh.FakeProfileBlob("drawer-phone", 3)
	oh.Host.QueryResults = []string{doorRow("contact"), `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`,
		`[{"user_id":"user-r","device_id":"drawer-phone","suite":1,"ed25519_pub":"ED","x25519_pub":"X","mlkem_pub":"M"}]`,
		`[{"roster_version":3,"roster_blob":"b3","account_sig":"s3","cosig":"c3"}]`,
	}
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]interface{}{map[string]interface{}{"epoch": 1, "version": 4, "full_blob": blob, "card_blob": "C"}},
		[]interface{}{map[string]interface{}{"username_tag": "tag-r"}},
	)}
	out := oh.RunMain(t, main, body(""))
	// MUTATION: the evidence left off — a contact cannot read a profile whose signer lapsed.
	if !strings.Contains(out, `"signer_evidence":{`) || !strings.Contains(out, `"device_id":"drawer-phone"`) {
		t.Fatalf("the lapsed signer's evidence rides with the profile; got %s", out)
	}
}
