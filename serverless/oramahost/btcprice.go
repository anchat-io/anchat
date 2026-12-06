package oramahost

// Server-side Bitcoin spot price. The price of Bitcoin
// itself, from Coinbase Exchange's public market data (keyless, serves
// datacenter IPs), not a wrapped token on a DEX. It replaces the wallet's
// CoinGecko call from the device, which the shared ANyONe exit IP's quota could
// not sustain.
//
// GET /products/BTC-USD/stats answers 24-hour stats as strings, all in the
// quote currency (USD): `open` (the window's opening price), `high`, `low`,
// `last` (the latest trade) and `volume`. Coinbase documents the endpoint as
// "30day and 24hour stats" (docs.cdp.coinbase.com, Get product stats); it does
// not spell out `open`, so the 24 h change is read as (last-open)/open and the
// first device test checks it against the market. Price = `last`.

import (
	"encoding/json"
	"math"
	"strconv"
)

const coinbaseBtcStatsURL = "https://api.exchange.coinbase.com/products/BTC-USD/stats"

// coinbaseUserAgent: Coinbase asks API clients to identify themselves; generic,
// naming no person and no deployment.
const coinbaseUserAgent = "AnChat-server"

const btcCacheKey = "price:btc-usd"

// btcCacheTTLSeconds: a spot price, so a minute, like the token prices.
const btcCacheTTLSeconds = 60

// BtcQuote is the answer: USD per BTC, the 24 h change in percent, and when this
// namespace fetched it (unix seconds).
type BtcQuote struct {
	BtcUsd       float64 `json:"btc_usd"`
	BtcChange24h float64 `json:"btc_change_24h"`
	FetchedAt    int64   `json:"fetched_at"`
}

type cachedBtcQuote struct {
	BtcQuote
	ExpiresAtUnix int64 `json:"exp"`
}

// FetchBtcUsd returns the cached quote inside its window, else fetches it,
// logging any failure by name.
func FetchBtcUsd() (BtcQuote, *FxError) {
	nowUnix := NowMillis() / 1000
	if cached := CacheGet(btcCacheKey); cached != "" {
		var c cachedBtcQuote
		if json.Unmarshal([]byte(cached), &c) == nil &&
			c.BtcUsd > 0 &&
			c.ExpiresAtUnix > nowUnix &&
			c.ExpiresAtUnix <= nowUnix+btcCacheTTLSeconds+maxCacheClockSkewSeconds {
			return c.BtcQuote, nil
		}
	}
	resp := HTTPFetch("GET", coinbaseBtcStatsURL,
		map[string]string{"Accept": "application/json", "User-Agent": coinbaseUserAgent}, "")
	q, err := parseCoinbaseStats(resp)
	if err != nil {
		LogError("btc-price: " + err.Error())
		return BtcQuote{}, err
	}
	q.FetchedAt = nowUnix
	if b, merr := json.Marshal(cachedBtcQuote{BtcQuote: q, ExpiresAtUnix: nowUnix + btcCacheTTLSeconds}); merr == nil {
		CacheSet(btcCacheKey, string(b), btcCacheTTLSeconds)
	}
	return q, nil
}

// parseCoinbaseStats judges one answer: status first, then the body. Both
// numbers must be positive and finite, else a named error, never a default.
func parseCoinbaseStats(resp HTTPResponse) (BtcQuote, *FxError) {
	if err := upstreamStatusError("Coinbase", resp); err != nil {
		return BtcQuote{}, err
	}
	var raw struct {
		Open string `json:"open"`
		Last string `json:"last"`
	}
	if json.Unmarshal([]byte(resp.Body), &raw) != nil {
		return BtcQuote{}, &FxError{FxUpstreamBadShape, "Coinbase body is not the product stats document"}
	}
	last, lerr := strconv.ParseFloat(raw.Last, 64)
	open, oerr := strconv.ParseFloat(raw.Open, 64)
	if lerr != nil || oerr != nil || !positiveFinite(last) || !positiveFinite(open) {
		return BtcQuote{}, &FxError{FxUpstreamBadShape, "Coinbase stats: last and open must be positive numbers"}
	}
	return BtcQuote{BtcUsd: last, BtcChange24h: (last - open) / open * 100}, nil
}

func positiveFinite(f float64) bool { return f > 0 && !math.IsNaN(f) && !math.IsInf(f, 0) }
