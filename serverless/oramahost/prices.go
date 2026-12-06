package oramahost

// Server-side token-price resolution (moves all
// third-party price aggregation off the client). Cache-first, multi-source:
//
//	Solana: Jupiter Price API v3 (the canonical Solana feed; covers
//	        pump.fun/pumpswap tokens Helius omits) -> DexScreener fallback.
//	EVM:    DexScreener (the Alchemy Data API already prices EVM tokens at the
//	        rpc-evm tokensByOwner layer; this is the long-tail fallback).
//
// A short shared TTL (gateway cache, expiry carried in the cached value —
// see cachedPrice) bounds upstream calls to ~1 per mint per window regardless
// of how many users/devices ask — the same pattern every major wallet uses.
// Keys/sources/cache all live behind this one helper so they are swappable
// without any client change.

import (
	"encoding/json"
	"strconv"
	"strings"
)

// PriceInfo is a resolved USD price for one token.
type PriceInfo struct {
	PriceUsd       float64 `json:"price_usd"`
	PriceChange24h float64 `json:"price_change_24h"`
}

const priceCacheTTLSeconds = 45

// maxCacheClockSkewSeconds is how far ahead of us another node's clock may be
// before we stop trusting what it wrote. It exists because nothing else can
// clear a bad entry: the host never evicts (see cachedPrice) and there is no
// cache_delete in the ABI, so an entry claiming an expiry far in the future
// would be served forever, from a single node with a wrong clock. Reading it as a miss instead replaces it on first use.
//
// The allowance has to be generous rather than exact. Expiries are whole
// seconds, so a reader whose clock merely trails the writer already sees a
// window one second longer than the writer stamped; a zero-tolerance bound
// would turn ordinary sub-second NTP drift into a cache that never hits. Five
// minutes is the conventional clock-skew window (the same one JWT validation
// allows) and errs wide on purpose: too wide costs at most a few minutes of
// display staleness on a node whose clock is already broken, while too tight
// costs cache misses across the whole pool — upstream rate-limit exposure
// during exactly the traffic that makes the cache worth having.
const maxCacheClockSkewSeconds = 300

// maxPriceMints caps how many mints one call reads — from the cache and, for
// the misses, in one upstream URL: bounds URL length and the reads, so a caller
// passing thousands of mints costs what a hundred do. A real wallet never
// exceeds this.
const maxPriceMints = 100

func priceCacheKey(chain, mint string) string { return "price:" + chain + ":" + mint }

// cachedPrice is what actually lives in the cache: a price plus the instant it
// stops being usable. The expiry sits INSIDE the value because the host drops
// the TTL we hand to cache_set — it calls Olric's DMap.Put without olric.EX, so
// the entry is stored with no expiry and cache_get keeps returning the first
// price ever written (testnet served a nine-day-old price while the
// market had moved 2.6x, and a redeploy does not clear the cache). A value that
// states its own validity does not need the cache layer to enforce it, so this
// stays correct once the host honours the TTL. Entries written before this
// existed carry no `exp`, so they read as expired and are replaced on first
// use — no cache flush needed.
type cachedPrice struct {
	PriceInfo
	ExpiresAtUnix int64 `json:"exp"`
}

// isSafeMint guards against URL injection: mints are interpolated into the
// upstream query string (Jupiter / DexScreener), so only the alphanumeric
// charset that real Solana base58 mints and 0x-hex EVM addresses use is allowed.
// Anything with a delimiter (, & ? / # .) or out-of-range length is dropped —
// it can never be a valid token address anyway.
func isSafeMint(s string) bool {
	if len(s) < 32 || len(s) > 64 {
		return false
	}
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			return false
		}
	}
	return true
}

// FetchTokenPrices resolves USD prices for mints/addresses on a chain
// ("solana" | "ethereum" | "base"), cache-first. A mint with no price from any
// source is simply absent from the result: a price is best-effort display data,
// and a missing price degrades to "no price shown".
//
// At most maxPriceMints distinct, well-formed mints are read, cut BEFORE the
// cache is asked (the cut came after one cache read per mint, so
// a request of thousands cost thousands of reads). When any of them misses the
// cache, `spend` is asked once before the upstream call (the caller's prices
// budget, AckRelayBudgetSpent(…, RelayPrices)); refused, it has answered and
// FetchTokenPrices reports ok=false, nothing fetched. All hits spend nothing.
func FetchTokenPrices(chain string, mints []string, spend func() bool) (map[string]PriceInfo, bool) {
	var asked []string
	seen := map[string]bool{}
	for _, m := range mints {
		if len(asked) == maxPriceMints {
			break
		}
		if m == "" || seen[m] || !isSafeMint(m) {
			continue
		}
		seen[m] = true
		asked = append(asked, m)
	}
	out := make(map[string]PriceInfo, len(asked))
	nowUnix := NowMillis() / 1000
	var misses []string
	for _, m := range asked {
		if cached := CacheGet(priceCacheKey(chain, m)); cached != "" {
			var c cachedPrice
			if json.Unmarshal([]byte(cached), &c) == nil &&
				c.ExpiresAtUnix > nowUnix &&
				c.ExpiresAtUnix <= nowUnix+priceCacheTTLSeconds+maxCacheClockSkewSeconds {
				out[m] = c.PriceInfo
				continue
			}
		}
		misses = append(misses, m)
	}
	if len(misses) == 0 {
		return out, true
	}
	if !spend() {
		return nil, false
	}

	resolved := resolvePriceMisses(chain, misses)
	// A source may echo an address in different casing than the caller sent
	// (DexScreener returns EVM addresses checksummed). Re-key every result to the
	// INPUT mint so the returned map AND the cache are keyed exactly as the next
	// request looks them up — otherwise the cache is written checksummed and read
	// lowercased and never hits (the 45s cache would be dead for EVM).
	lower := make(map[string]PriceInfo, len(resolved))
	for k, v := range resolved {
		lower[strings.ToLower(k)] = v
	}
	for _, m := range misses {
		p, ok := resolved[m]
		if !ok {
			p, ok = lower[strings.ToLower(m)]
		}
		if !ok {
			continue
		}
		out[m] = p
		entry := cachedPrice{PriceInfo: p, ExpiresAtUnix: nowUnix + priceCacheTTLSeconds}
		if b, err := json.Marshal(entry); err == nil {
			CacheSet(priceCacheKey(chain, m), string(b), priceCacheTTLSeconds)
		}
	}
	return out, true
}

// AckTokenPrices answers a wallet's `prices` request (rpc-solana, rpc-evm):
// FetchTokenPrices charged to the caller's prices budget when it goes
// upstream; over budget it has answered RATE_LIMITED `wallet_relay_budget`.
func AckTokenPrices(caller, chain string, mints []string) {
	prices, ok := FetchTokenPrices(chain, mints, func() bool { return AckRelayBudgetSpent(caller, RelayPrices) })
	if !ok {
		return
	}
	AckOk(map[string]interface{}{"prices": prices})
}

// resolvePriceMisses walks the per-chain source ladder for the cache misses.
func resolvePriceMisses(chain string, mints []string) map[string]PriceInfo {
	if chain == "solana" {
		out := jupiterPrices(mints)
		var still []string
		for _, m := range mints {
			if _, ok := out[m]; !ok {
				still = append(still, m)
			}
		}
		if len(still) > 0 {
			for m, p := range dexscreenerPrices("solana", still) {
				if _, ok := out[m]; !ok {
					out[m] = p
				}
			}
		}
		return out
	}
	return dexscreenerPrices(chain, mints)
}

// priceAnswerUsable says whether a source's answer can be read as prices and
// logs why not, with the status: a 429 and a body that is not a price are
// different faults and used to be the same silence. A source that is down still degrades to "no price shown" for the mint.
func priceAnswerUsable(source string, resp HTTPResponse) bool {
	switch {
	case resp.Status == 0:
		LogError("prices: " + source + " got no HTTP answer" + errSuffix(resp.Error))
	case resp.Status == 429:
		LogError("prices: " + source + " answered 429 (rate limited)")
	case resp.Status < 200 || resp.Status >= 300:
		LogError("prices: " + source + " answered " + strconv.Itoa(resp.Status))
	case resp.Body == "":
		LogError("prices: " + source + " answered " + strconv.Itoa(resp.Status) + " with an empty body")
	default:
		return true
	}
	return false
}

// jupiterPrices — Jupiter Price API v3 (free, no key). Batched comma-separated
// ids; response is a map keyed by mint -> { usdPrice, priceChange24h }.
func jupiterPrices(mints []string) map[string]PriceInfo {
	out := map[string]PriceInfo{}
	resp := HTTPFetch("GET",
		"https://lite-api.jup.ag/price/v3?ids="+strings.Join(mints, ","),
		map[string]string{"Accept": "application/json"}, "")
	if !priceAnswerUsable("jupiter", resp) {
		return out
	}
	var raw map[string]struct {
		UsdPrice       float64 `json:"usdPrice"`
		PriceChange24h float64 `json:"priceChange24h"`
	}
	if json.Unmarshal([]byte(resp.Body), &raw) != nil {
		LogError("prices: jupiter answered 2xx with a body that is not a price map")
		return out
	}
	for mint, v := range raw {
		if v.UsdPrice > 0 {
			out[mint] = PriceInfo{PriceUsd: v.UsdPrice, PriceChange24h: v.PriceChange24h}
		}
	}
	return out
}

// dexscreenerPrices — last-resort source (tokens/v1 is flaky: intermittent [],
// so it is only reached for the long tail Jupiter/Alchemy missed). Keeps the
// highest-liquidity pair per mint.
func dexscreenerPrices(chain string, mints []string) map[string]PriceInfo {
	out := map[string]PriceInfo{}
	resp := HTTPFetch("GET",
		"https://api.dexscreener.com/tokens/v1/"+chain+"/"+strings.Join(mints, ","),
		map[string]string{"Accept": "application/json"}, "")
	if !priceAnswerUsable("dexscreener", resp) {
		return out
	}
	var pairs []struct {
		BaseToken struct {
			Address string `json:"address"`
		} `json:"baseToken"`
		PriceUsd    string `json:"priceUsd"`
		PriceChange struct {
			H24 float64 `json:"h24"`
		} `json:"priceChange"`
		Liquidity struct {
			Usd float64 `json:"usd"`
		} `json:"liquidity"`
	}
	if json.Unmarshal([]byte(resp.Body), &pairs) != nil {
		LogError("prices: dexscreener answered 2xx with a body that is not a pair list")
		return out
	}
	bestLiq := map[string]float64{}
	for _, p := range pairs {
		mint := p.BaseToken.Address
		if mint == "" {
			continue
		}
		price, err := strconv.ParseFloat(p.PriceUsd, 64)
		if err != nil || price <= 0 {
			continue
		}
		if _, ok := out[mint]; !ok || p.Liquidity.Usd > bestLiq[mint] {
			out[mint] = PriceInfo{PriceUsd: price, PriceChange24h: p.PriceChange.H24}
			bestLiq[mint] = p.Liquidity.Usd
		}
	}
	return out
}
