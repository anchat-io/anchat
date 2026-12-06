//go:build !wasip1

package oramahost

import (
	"strconv"
	"strings"
	"testing"
)

func grantAt(code string, verifiedAt int64) string {
	return `{"nft_collection_type":"` + code + `","nft_verified_at":` + strconv.FormatInt(verifiedAt, 10) + `}`
}

// The grant counts while its proof is younger than 8 days, and not one
// millisecond longer.
func TestNftTierAt_theGrantCountsEightDaysFromItsProof(t *testing.T) {
	now := FakeNowMs()
	cases := []struct {
		name  string
		prefs string
		want  string
	}{
		{"proved now", grantAt("100", now), "VIP"},
		{"premium", grantAt("700", now), "PREMIUM"},
		{"one ms short of 8 days", grantAt("100", now-NftVerifiedForMs+1), "VIP"},
		// MUTATION: `>` for `>=` — the grant outlives its bound by a tick.
		{"exactly 8 days", grantAt("100", now-NftVerifiedForMs), ""},
		{"older", grantAt("700", now-NftVerifiedForMs-1), ""},
		// MUTATION: a missing proof read as fresh — every grant written before
		// the bound keeps its tier for ever.
		{"no proof time", `{"nft_collection_type":"100"}`, ""},
		{"a proof time that is not a number", `{"nft_collection_type":"100","nft_verified_at":"now"}`, ""},
		{"a fractional proof time", `{"nft_collection_type":"100","nft_verified_at":1.5}`, ""},
		{"no grant", `{"nft_verified_at":` + strconv.FormatInt(now, 10) + `}`, ""},
		{"an unknown code", grantAt("300", now), ""},
		{"not JSON", `{`, ""},
		{"empty", ``, ""},
	}
	for _, c := range cases {
		if got := NftTierAt(c.prefs, now); got != c.want {
			t.Errorf("%s: NftTierAt = %q, want %q", c.name, got, c.want)
		}
	}
}

// Every tier read goes through the one rule: an expired grant gives FREE to
// ResolveTiersStrict as it does to NftTierAt.
func TestNftTierAt_everyTierReadAppliesIt(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	stale := grantAt("100", FakeNowMs()-NftVerifiedForMs)
	fresh := grantAt("100", FakeNowMs()-1000)
	Host.QueryResults = []string{`{"rows":[` +
		`{"user_id":"a","preferences":` + strconv.Quote(stale) + `,"sub_tier":"","override_tier":""},` +
		`{"user_id":"b","preferences":` + strconv.Quote(fresh) + `,"sub_tier":"","override_tier":""}]}`}
	got, err := ResolveTiersStrict([]string{"a", "b"})
	if err != nil {
		t.Fatal(err)
	}
	if got["a"] != "FREE" || got["b"] != "VIP" {
		t.Fatalf("want a FREE (proof ran out), b VIP; got %v", got)
	}
}

func TestNftGrantPreferences_writesTheGrantWithItsProofAndKeepsTheRest(t *testing.T) {
	out := NftGrantPreferences(`{"other":1,"nft_collection_type":"700","nft_verified_at":5}`, "100", 42)
	if !strings.Contains(out, `"nft_collection_type":"100"`) || !strings.Contains(out, `"nft_verified_at":42`) ||
		!strings.Contains(out, `"other":1`) {
		t.Fatalf("got %s", out)
	}
	// MUTATION: the proof time left behind on a removal — a later grant of the
	// same blob reads an old proof.
	cleared := NftGrantPreferences(out, "", 99)
	if strings.Contains(cleared, "nft_") || !strings.Contains(cleared, `"other":1`) {
		t.Fatalf("a removed grant leaves neither key; got %s", cleared)
	}
}

func TestScanNftTier_anUnreadableHigherCollectionIsUnknown(t *testing.T) {
	ResetHost()
	vip := NftTierCollection{Collection: "V", Tier: "VIP"}
	prem := NftTierCollection{Collection: "P", Tier: "PREMIUM"}
	Host.HTTPResponder = func(body string) string {
		if strings.Contains(body, `"collection","V"`) {
			return `{"status":502,"body":""}`
		}
		return `{"status":200,"body":"{\"result\":{\"items\":[{}]}}"}`
	}
	scan := ScanNftTier("u", "w", []NftTierCollection{prem, vip})
	// MUTATION: the PREMIUM held taken as the answer — a Helius blip demotes a VIP.
	if scan.Known || scan.Tier != "" || scan.Calls != 2 {
		t.Fatalf("want unknown after two calls; got %+v", scan)
	}
	// An empty list asks nothing and is known.
	ResetHost()
	if s := ScanNftTier("u", "w", nil); !s.Known || s.Tier != "" || len(Host.HTTPCalls) != 0 {
		t.Fatalf("empty list: %+v", s)
	}
}
