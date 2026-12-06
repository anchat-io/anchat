//go:build !wasip1

// tier-cert-issue: the caller's tier signed for seven days.
//
// RULE FOR THIS FILE: every assertion traces to a byte the spec pins or to a
// refusal that keeps a wrong certificate from existing. The vector file
// (tests/vectors/tier-cert.json) is read by this file and by
// tests/specs/tier-cert-vectors.test.ts; regenerate it only when the format
// itself changes, deliberately:
//
//	WRITE_TIER_CERT_VECTORS=1 go test ./...
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

// A seed that exists to be committed: it signs only test vectors and no
// namespace has ever held it. A real seed is never written to the repo.
const testOnlySeedHex = "7e57" + "0a1e" + "7e57" + "0a1e" + "7e57" + "0a1e" + "7e57" + "0a1e" +
	"7e57" + "0a1e" + "7e57" + "0a1e" + "7e57" + "0a1e" + "7e57" + "0a1e"

const vectorFile = "../../tests/vectors/tier-cert.json"

var clockMs = time.Date(2026, 11, 12, 9, 30, 15, 123_000_000, time.UTC).UnixMilli()

func testSeed(t *testing.T) []byte {
	t.Helper()
	s, ok := decodeHex(testOnlySeedHex)
	if !ok {
		t.Fatal("test seed")
	}
	return s
}

func decodeHex(h string) ([]byte, bool) {
	out := make([]byte, len(h)/2)
	for i := range out {
		var b byte
		for _, c := range h[2*i : 2*i+2] {
			b <<= 4
			switch {
			case c >= '0' && c <= '9':
				b |= byte(c - '0')
			case c >= 'a' && c <= 'f':
				b |= byte(c-'a') + 10
			default:
				return nil, false
			}
		}
		out[i] = b
	}
	return out, true
}

// caller scripts a finished caller whose strict tier is `tier`, a key in place.
func caller(tier string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.ClockMs = clockMs
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	subs := `{"rows":[]}`
	if tier != "FREE" {
		subs = `{"rows":[{"tier":"` + tier + `"}]}`
	}
	oh.Host.QueryResults = []string{`[{"user_id":"carol","is_active":1}]`, `{"rows":[{"preferences":""}]}`, subs}
}

type answer struct {
	Result struct {
		Cert       string `json:"cert"`
		ValidUntil string `json:"valid_until"`
	} `json:"result"`
	Error struct {
		Code string `json:"code"`
	} `json:"error"`
}

func run(t *testing.T) (answer, string) {
	t.Helper()
	out := oh.RunMain(t, main, `{}`)
	var a answer
	_ = json.Unmarshal([]byte(out), &a)
	return a, out
}

func publicKey(t *testing.T) ed25519.PublicKey {
	return ed25519.NewKeyFromSeed(testSeed(t)).Public().(ed25519.PublicKey)
}

func TestIssue_signsTheCallersTier_forSevenDaysExactly_overTheSpecsBytes(t *testing.T) {
	for _, tier := range []string{"FREE", "PREMIUM", "VIP"} {
		caller(tier)
		a, out := run(t)
		raw, err := base64.RawURLEncoding.DecodeString(a.Result.Cert)
		if err != nil || len(raw) <= 64 || strings.Contains(a.Result.Cert, "=") {
			t.Fatalf("%s: base64url without padding, M then 64 bytes: %s", tier, out)
		}
		m, sig := raw[:len(raw)-64], raw[len(raw)-64:]
		// MUTATION: the signature over anything but M (a label prefix, the
		// hash of M, the cert string): every member's verifier refuses it.
		if !ed25519.Verify(publicKey(t), m, sig) {
			t.Fatalf("%s: Ed25519 over M directly", tier)
		}
		if a.Result.ValidUntil != "2026-11-19T09:30:15.123Z" {
			t.Fatalf("valid_until = valid_from + 7 days exactly: %s", a.Result.ValidUntil)
		}
		exp := signedBytes("carol", tier, "2026-11-12T09:30:15.123Z", "2026-11-19T09:30:15.123Z")
		// MUTATION: the suite, the label, the field order or the time format
		// changed: C1's verifier reads other bytes.
		if string(m) != string(exp) {
			t.Fatalf("%s: M is the pinned canonical bytes", tier)
		}
	}
}

func TestIssue_theTierIsTheServersAtIssueTime_neverTheRequests(t *testing.T) {
	// A request that names a tier is not read: the type has no such field.
	caller("VIP")
	out := oh.RunMain(t, main, `{"tier":"FREE","user_id":"mallory"}`)
	var a answer
	_ = json.Unmarshal([]byte(out), &a)
	raw, _ := base64.RawURLEncoding.DecodeString(a.Result.Cert)
	// MUTATION: the subject or tier taken from the request.
	if string(raw[:len(raw)-64]) != string(signedBytes("carol", "VIP", "2026-11-12T09:30:15.123Z", "2026-11-19T09:30:15.123Z")) {
		t.Fatalf("the caller's own id and strict tier: %s", out)
	}
}

func TestIssue_refusals_signNothing(t *testing.T) {
	// MUTATION: the finished-caller check dropped — an unfinished account
	// holds a certificate for a group it has no standing in.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.ClockMs = clockMs
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{`[{"user_id":"carol","is_active":0}]`}
	if a, out := run(t); a.Result.Cert != "" || a.Error.Code == "" {
		t.Fatalf("an unfinished account is refused: %s", out)
	}
	oh.ResetHost()
	if a, out := run(t); a.Result.Cert != "" || a.Error.Code == "" {
		t.Fatalf("no caller, no certificate: %s", out)
	}
	for name, seed := range map[string]string{"": "tier_cert_seed_missing", "ab": "tier_cert_seed_malformed",
		strings.Repeat("zz", 32): "tier_cert_seed_malformed"} {
		caller("PREMIUM")
		delete(oh.Host.Secrets, "TIER_CERT_SEED")
		if name != "" {
			oh.Host.Secrets["TIER_CERT_SEED"] = name
		}
		// MUTATION: a short or non-hex seed used anyway (NewKeyFromSeed
		// panics, or signs under a key nobody pinned).
		a, out := run(t)
		if a.Result.Cert != "" || a.Error.Code != "NAMESPACE_MISCONFIGURED" || !strings.Contains(out, seed) {
			t.Fatalf("%q: %s named, nothing signed: %s", name, seed, out)
		}
	}
}

func TestIssue_aFailedTierRead_isNeverFree(t *testing.T) {
	// MUTATION: an unreadable tier answered FREE — a paid account would be
	// capped at 5 members by every member's rule until the next renewal.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.Secrets["TIER_CERT_SEED"] = testOnlySeedHex
	oh.Host.QueryResults = []string{`[{"user_id":"carol","is_active":1}]`, `{"rows":[]}`}
	a, out := run(t)
	if a.Result.Cert != "" || a.Error.Code != "STORAGE_ERROR" || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("retryable, nothing signed: %s", out)
	}
}

// vectors are the cases the TypeScript verifier reads: each a certificate this
// function would issue under the committed test seed, with every part named.
type vector struct {
	Name       string `json:"name"`
	UserID     string `json:"user_id"`
	Tier       string `json:"tier"`
	ValidFrom  string `json:"valid_from"`
	ValidUntil string `json:"valid_until"`
	SignedHex  string `json:"signed_bytes_hex"`
	Cert       string `json:"cert"`
}

type vectorFileShape struct {
	Note              string   `json:"note"`
	TestOnlySeedHex   string   `json:"TEST_ONLY_seed_hex"`
	TestOnlyPublicKey string   `json:"TEST_ONLY_public_key_base64"`
	Suite             int      `json:"suite"`
	Vectors           []vector `json:"vectors"`
}

func buildVectors(t *testing.T) vectorFileShape {
	seed := testSeed(t)
	f := vectorFileShape{
		Note: "Written by serverless/tier-cert-issue/function_test.go (WRITE_TIER_CERT_VECTORS=1). " +
			"The seed below signs these vectors only: it is not any namespace's key.",
		TestOnlySeedHex:   testOnlySeedHex,
		TestOnlyPublicKey: base64.StdEncoding.EncodeToString(publicKey(t)),
		Suite:             certSuite,
	}
	// Ids and times chosen to catch the usual drifts: a non-ASCII id (UTF-8
	// length, not characters), a time at a millisecond boundary of zeros, a
	// month end.
	for _, c := range []struct {
		name, user, tier string
		at               time.Time
	}{
		{"free", "carol", "FREE", time.Date(2026, 11, 12, 9, 30, 15, 123_000_000, time.UTC)},
		{"premium", "user-premium-1", "PREMIUM", time.Date(2026, 12, 28, 23, 59, 59, 999_000_000, time.UTC)},
		{"vip, a round millisecond", "user-vip-2", "VIP", time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)},
		{"a non-ASCII id", "Διονυσιος-\U0001F600", "PREMIUM", time.Date(2026, 11, 12, 9, 30, 15, 7_000_000, time.UTC)},
	} {
		cert, until := issue(seed, c.user, c.tier, c.at.UnixMilli())
		from := c.at.Format(certTime)
		f.Vectors = append(f.Vectors, vector{c.name, c.user, c.tier, from, until,
			hexOf(signedBytes(c.user, c.tier, from, until)), cert})
	}
	return f
}

func hexOf(b []byte) string {
	const d = "0123456789abcdef"
	out := make([]byte, 0, 2*len(b))
	for _, x := range b {
		out = append(out, d[x>>4], d[x&15])
	}
	return string(out)
}

func TestVectors_theCommittedFileIsWhatTheFunctionIssues(t *testing.T) {
	want, _ := json.MarshalIndent(buildVectors(t), "", "  ")
	want = append(want, '\n')
	if os.Getenv("WRITE_TIER_CERT_VECTORS") == "1" {
		if err := os.WriteFile(vectorFile, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vectorFile)
	// MUTATION: any byte of the format changed without the vectors: the
	// client's verifier and this signer have parted ways.
	if err != nil || string(got) != string(want) {
		t.Fatalf("tests/vectors/tier-cert.json differs from what the function issues (%v); regenerate deliberately", err)
	}
}
