//go:build !wasip1

// A cached price is usable only until the expiry carried inside it.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The host stores
// cache entries with no expiry of its own (cache_set drops the TTL), so a price
// the cache layer never evicts would be served forever — which is exactly how
// testnet came to show a nine-day-old price while the market had moved 2.6x.
package oramahost

import (
	"encoding/json"
	"fmt"
	"testing"
)

// A real Solana mint: isSafeMint refuses anything that is not one.
const testPriceMint = "EZGb7aaSbCHbE6DcfynezKRc9Bkzxs8stP97H6WEpump"

func testPriceKey() string { return priceCacheKey("solana", testPriceMint) }

// scriptJupiter makes the one upstream call return `price` for the test mint.
func scriptJupiter(t *testing.T, price float64) {
	t.Helper()
	body, err := json.Marshal(map[string]map[string]float64{
		testPriceMint: {"usdPrice": price, "priceChange24h": 55.76},
	})
	if err != nil {
		t.Fatalf("script body: %v", err)
	}
	resp, err := json.Marshal(HTTPResponse{Status: 200, Body: string(body)})
	if err != nil {
		t.Fatalf("script response: %v", err)
	}
	Host.HTTPResults = []string{string(resp)}
}

func TestFetchTokenPrices_servesACachedPriceInsideItsWindow(t *testing.T) {
	ResetHost()
	entry, err := json.Marshal(cachedPrice{
		PriceInfo:     PriceInfo{PriceUsd: 1.5, PriceChange24h: -3},
		ExpiresAtUnix: NowMillis()/1000 + priceCacheTTLSeconds,
	})
	if err != nil {
		t.Fatalf("marshal entry: %v", err)
	}
	Host.CacheSets[testPriceKey()] = string(entry)
	// No upstream response is scripted: a fetch would resolve to nothing, so a
	// price in the result can only have come from the cache.

	got := fetchUncharged("solana", []string{testPriceMint})

	if got[testPriceMint].PriceUsd != 1.5 {
		t.Fatalf("a price inside its window must be served from the cache; got %v", got)
	}
}

func TestFetchTokenPrices_refusesAnExpiredEntryAndFetchesAgain(t *testing.T) {
	ResetHost()
	entry, err := json.Marshal(cachedPrice{
		PriceInfo:     PriceInfo{PriceUsd: 0.0000125},
		ExpiresAtUnix: NowMillis()/1000 - 1,
	})
	if err != nil {
		t.Fatalf("marshal entry: %v", err)
	}
	Host.CacheSets[testPriceKey()] = string(entry)
	scriptJupiter(t, 0.0000332)

	got := fetchUncharged("solana", []string{testPriceMint})

	if got[testPriceMint].PriceUsd != 0.0000332 {
		t.Fatalf("an expired entry must not be served; got %v", got)
	}
}

// The entries already in every namespace were written before the expiry
// existed. They have to read as expired, or the freeze outlives the fix.
func TestFetchTokenPrices_treatsAnEntryWithoutAnExpiryAsStale(t *testing.T) {
	ResetHost()
	Host.CacheSets[testPriceKey()] = `{"price_usd":0.000012541190803648332,"price_change_24h":-32.12764791878467}`
	scriptJupiter(t, 0.0000332)

	got := fetchUncharged("solana", []string{testPriceMint})

	if got[testPriceMint].PriceUsd != 0.0000332 {
		t.Fatalf("a pre-expiry entry must be replaced, not served; got %v", got)
	}
}

func TestFetchTokenPrices_stampsEveryStoredPriceWithItsExpiry(t *testing.T) {
	ResetHost()
	scriptJupiter(t, 0.0000332)
	before := NowMillis() / 1000

	fetchUncharged("solana", []string{testPriceMint})

	stored := Host.CacheSets[testPriceKey()]
	if stored == "" {
		t.Fatalf("a resolved price must be cached; cache was %v", Host.CacheSets)
	}
	var c cachedPrice
	if err := json.Unmarshal([]byte(stored), &c); err != nil {
		t.Fatalf("a cached entry must parse as cachedPrice; got %s (%v)", stored, err)
	}
	if c.PriceUsd != 0.0000332 {
		t.Fatalf("the price must survive the round trip; got %s", stored)
	}
	if c.ExpiresAtUnix < before+priceCacheTTLSeconds || c.ExpiresAtUnix > NowMillis()/1000+priceCacheTTLSeconds {
		t.Fatalf("an entry must expire one window from now; got %d at ~%d", c.ExpiresAtUnix, before)
	}
}

// Nothing can clear a bad entry — the host never evicts and there is no
// cache_delete — so an entry that claims an implausible lifetime has to read as
// a miss, or one node with a wrong clock freezes a price permanently.
func TestFetchTokenPrices_refusesAnEntryClaimingMoreLifeThanPolicyAllows(t *testing.T) {
	ResetHost()
	entry, err := json.Marshal(cachedPrice{
		PriceInfo:     PriceInfo{PriceUsd: 0.0000125},
		ExpiresAtUnix: NowMillis()/1000 + 10*priceCacheTTLSeconds + maxCacheClockSkewSeconds,
	})
	if err != nil {
		t.Fatalf("marshal entry: %v", err)
	}
	Host.CacheSets[testPriceKey()] = string(entry)
	scriptJupiter(t, 0.0000332)

	got := fetchUncharged("solana", []string{testPriceMint})

	if got[testPriceMint].PriceUsd != 0.0000332 {
		t.Fatalf("an over-long expiry must not be served; got %v", got)
	}
}

// An entry written a second or two out of step with this node's clock is
// ordinary NTP drift, not a forgery: it must still be served, or the cache
// never hits between nodes.
func TestFetchTokenPrices_servesAnEntryWrittenSlightlyAheadOfUs(t *testing.T) {
	ResetHost()
	entry, err := json.Marshal(cachedPrice{
		PriceInfo:     PriceInfo{PriceUsd: 1.5},
		ExpiresAtUnix: NowMillis()/1000 + priceCacheTTLSeconds + 2,
	})
	if err != nil {
		t.Fatalf("marshal entry: %v", err)
	}
	Host.CacheSets[testPriceKey()] = string(entry)
	// No upstream response scripted: a refetch here would resolve to nothing.

	got := fetchUncharged("solana", []string{testPriceMint})

	if got[testPriceMint].PriceUsd != 1.5 {
		t.Fatalf("a slightly-ahead entry must still be served; got %v", got)
	}
}

// DexScreener answers EVM chains with checksummed addresses. The entry has to
// land under the mint as the CALLER spelled it, expiry and all, or the next
// request looks up a key that was never written and the cache is dead.
func TestFetchTokenPrices_stampsTheEvmEntryUnderTheCallersSpelling(t *testing.T) {
	ResetHost()
	const lower = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
	const checksummed = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
	body, err := json.Marshal([]map[string]interface{}{{
		"baseToken":   map[string]string{"address": checksummed},
		"priceUsd":    "1.0002",
		"priceChange": map[string]float64{"h24": 0.03},
		"liquidity":   map[string]float64{"usd": 9000000},
	}})
	if err != nil {
		t.Fatalf("script body: %v", err)
	}
	resp, err := json.Marshal(HTTPResponse{Status: 200, Body: string(body)})
	if err != nil {
		t.Fatalf("script response: %v", err)
	}
	Host.HTTPResults = []string{string(resp)}

	got := fetchUncharged("base", []string{lower})

	if got[lower].PriceUsd != 1.0002 {
		t.Fatalf("the result must be keyed as the caller asked; got %v", got)
	}
	stored := Host.CacheSets[priceCacheKey("base", lower)]
	if stored == "" {
		t.Fatalf("the entry must be cached under the caller's spelling; cache was %v", Host.CacheSets)
	}
	var c cachedPrice
	if err := json.Unmarshal([]byte(stored), &c); err != nil {
		t.Fatalf("a cached entry must parse as cachedPrice; got %s (%v)", stored, err)
	}
	if c.ExpiresAtUnix <= NowMillis()/1000 {
		t.Fatalf("the EVM entry must carry a live expiry; got %d", c.ExpiresAtUnix)
	}
}

// fetchUncharged is FetchTokenPrices with a budget that always has room.
func fetchUncharged(chain string, mints []string) map[string]PriceInfo {
	out, _ := FetchTokenPrices(chain, mints, func() bool { return true })
	return out
}

// At most maxPriceMints mints are read, cut BEFORE the cache —
// never one cache read per mint of a request of thousands — and the budget is
// asked once, only when something goes upstream.
func TestFetchTokenPrices_sv6_theCutComesFirstAndOnlyAnUpstreamCallIsCharged(t *testing.T) {
	ResetHost()
	entry, _ := json.Marshal(cachedPrice{PriceInfo: PriceInfo{PriceUsd: 1.5},
		ExpiresAtUnix: NowMillis()/1000 + priceCacheTTLSeconds})
	Host.CacheSets[testPriceKey()] = string(entry)
	spent := 0
	spend := func() bool { spent++; return true }

	// All hits: nothing upstream, nothing charged.
	if got, ok := FetchTokenPrices("solana", []string{testPriceMint}, spend); !ok || got[testPriceMint].PriceUsd != 1.5 || spent != 0 {
		t.Fatalf("a cached price is free; got %v ok=%v spent=%d", got, ok, spent)
	}

	// A miss: one charge, before the one upstream call.
	ResetHost()
	scriptJupiter(t, 2)
	if _, ok := FetchTokenPrices("solana", []string{testPriceMint}, spend); !ok || spent != 1 || len(Host.HTTPCalls) != 1 {
		t.Fatalf("a miss is charged once; spent=%d calls=%d", spent, len(Host.HTTPCalls))
	}

	// Refused: nothing goes upstream.
	ResetHost()
	if got, ok := FetchTokenPrices("solana", []string{testPriceMint}, func() bool { return false }); ok || got != nil || len(Host.HTTPCalls) != 0 {
		t.Fatalf("a refused budget fetches nothing; got %v ok=%v calls=%d", got, ok, len(Host.HTTPCalls))
	}

	// Thousands of mints, the first maxPriceMints cached: nothing past the cut
	// is read, so nothing goes upstream and nothing is charged. MUTATION: the
	// cut after the cache reads — the mints past it are misses, fetched and
	// charged.
	ResetHost()
	many := make([]string, 0, 3*maxPriceMints)
	for i := 0; i < 3*maxPriceMints; i++ {
		m := fmt.Sprintf("So1111111111111111111111111111111111111%05d", i)
		many = append(many, m)
		if i < maxPriceMints {
			Host.CacheSets[priceCacheKey("solana", m)] = string(entry)
		}
	}
	spent = 0
	got, ok := FetchTokenPrices("solana", many, spend)
	if !ok || len(got) != maxPriceMints || spent != 0 || len(Host.HTTPCalls) != 0 {
		t.Fatalf("only the first maxPriceMints are read; got %d prices, spent=%d calls=%d", len(got), spent, len(Host.HTTPCalls))
	}
}
