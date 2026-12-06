//go:build !wasip1

// The NFT collections that grant a tier are the secret
// NFT_TIER_COLLECTIONS, read strictly. Fixture addresses only: no real
// collection is named in code.
package oramahost

import (
	"crypto/sha256"
	"strings"
	"testing"
)

func fixtureCollection(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	return encodeBase58(sum[:])
}

var (
	collA = fixtureCollection("collection-a")
	collB = fixtureCollection("collection-b")
)

func TestNftTierCollections_aWellFormedListIsReadInOrder(t *testing.T) {
	raw := `[{"collection":"` + collA + `","tier":"VIP"},{"tier":"PREMIUM","collection":"` + collB + `"}]`
	got, ok := ParseNftTierCollections(raw)
	if !ok || len(got) != 2 || got[0] != (NftTierCollection{collA, "VIP"}) ||
		got[1] != (NftTierCollection{collB, "PREMIUM"}) {
		t.Fatalf("want both entries, in order; got %v %v", got, ok)
	}
}

func TestNftTierCollections_anEmptyListIsValidAndGrantsNothing(t *testing.T) {
	for _, raw := range []string{`[]`, ` [ ] `} {
		got, ok := ParseNftTierCollections(raw)
		// MUTATION: an empty list read as malformed — the owner cannot switch every
		// NFT tier off without a deploy.
		if !ok || got == nil || len(got) != 0 {
			t.Fatalf("%q: want a valid empty list, got %v %v", raw, got, ok)
		}
	}
}

func TestNftTierCollections_anythingElseIsMalformed(t *testing.T) {
	entry := func(coll, tier string) string {
		return `{"collection":"` + coll + `","tier":"` + tier + `"}`
	}
	cases := map[string]string{
		"null":                    `null`,
		"an object":               entry(collA, "VIP"),
		"not JSON":                `[{collection:` + collA + `}]`,
		"a tier outside the enum": `[` + entry(collA, "FREE") + `]`,
		"a lower-case tier":       `[` + entry(collA, "vip") + `]`,
		"not base58":              `[` + entry(collA[:len(collA)-1]+"0", "VIP") + `]`,
		"not 32 bytes":            `[` + entry(encodeBase58(make([]byte, 31)), "VIP") + `]`,
		"a 64-byte key":           `[` + entry(encodeBase58(make([]byte, 64)), "VIP") + `]`,
		// MUTATION: the collection compared as text only — one collection twice,
		// under two tiers, and which wins depends on the order of the scan.
		"a duplicate collection": `[` + entry(collA, "VIP") + `,` + entry(collA, "PREMIUM") + `]`,
		// MUTATION: a struct decode — the last key wins and a differently cased
		// one is read as the same member.
		"a duplicate member":       `[{"collection":"` + collA + `","tier":"PREMIUM","tier":"VIP"}]`,
		"a differently cased key":  `[{"Collection":"` + collA + `","tier":"VIP"}]`,
		"an extra member":          `[{"collection":"` + collA + `","tier":"VIP","note":"x"}]`,
		"a missing tier":           `[{"collection":"` + collA + `"}]`,
		"a missing collection":     `[{"tier":"VIP"}]`,
		"a number value":           `[{"collection":"` + collA + `","tier":1}]`,
		"trailing data":            `[]` + `[]`,
		"an element not an object": `["` + collA + `"]`,
		"too large":                `[` + strings.Repeat(" ", nftTierCollectionsMaxBytes) + `]`,
	}
	for name, raw := range cases {
		if got, ok := ParseNftTierCollections(raw); ok {
			t.Fatalf("%s: want malformed, got %v", name, got)
		}
	}
}

func TestNftTierCollections_absentAndMalformedAreTwoReasons(t *testing.T) {
	ResetHost()
	// MUTATION: an unset secret read as an empty list — a namespace the owner
	// never configured silently drops every NFT holder to Free.
	if _, reason := NftTierCollections(); reason != ReasonNftTierCollectionsMissing {
		t.Fatalf("unset: want %s, got %q", ReasonNftTierCollectionsMissing, reason)
	}
	Host.Secrets["NFT_TIER_COLLECTIONS"] = `[{"collection":"x","tier":"VIP"}]`
	if _, reason := NftTierCollections(); reason != ReasonNftTierCollectionsMalformed {
		t.Fatalf("malformed: want %s, got %q", ReasonNftTierCollectionsMalformed, reason)
	}
	Host.Secrets["NFT_TIER_COLLECTIONS"] = `[]`
	if list, reason := NftTierCollections(); reason != "" || len(list) != 0 {
		t.Fatalf("empty: want a valid empty list, got %v %q", list, reason)
	}
}

func TestNftTierCode_namesTheTierNftTierReadsBack(t *testing.T) {
	for _, tier := range []string{"VIP", "PREMIUM"} {
		code := NftTierCode(tier)
		prefs := NftGrantPreferences("", code, FakeNowMs())
		if code == "" || NftTierAt(prefs, FakeNowMs()) != tier {
			t.Fatalf("%s: code %q reads back as %q", tier, code, NftTierAt(prefs, FakeNowMs()))
		}
	}
	if NftTierCode("FREE") != "" || NftTierCode("") != "" {
		t.Fatal("no code for no tier")
	}
}
