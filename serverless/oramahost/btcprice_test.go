//go:build !wasip1

// The Bitcoin spot price from Coinbase. RULE FOR THIS FILE: a quote
// is produced only from the product-stats document with a positive finite `last`
// and `open`; every other answer is a NAMED error, the status is judged before
// the body, and a failure is logged and never cached.
package oramahost

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

// A body captured from https://api.exchange.coinbase.com/products/BTC-USD/stats
// on 05/11/2026 (numbers only; nothing else is read from it).
const coinbaseGood = `{"open":"80044.02","high":"80880.8","low":"75431.17","last":"75864.87","volume":"13645.92896759","volume_30day":"178920.46479246","rfq_volume_24hour":"226.306128","rfq_volume_30day":"3903.075616"}`

func scriptCoinbase(t *testing.T, resp HTTPResponse) {
	t.Helper()
	b, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	Host.HTTPResults = []string{string(b)}
}

func TestParseCoinbase_priceIsLastAndChangeIsAgainstOpen(t *testing.T) {
	q, err := parseCoinbaseStats(HTTPResponse{Status: 200, Body: coinbaseGood})
	if err != nil {
		t.Fatal(err)
	}
	wantChange := (75864.87 - 80044.02) / 80044.02 * 100
	if q.BtcUsd != 75864.87 || math.Abs(q.BtcChange24h-wantChange) > 1e-9 || q.BtcChange24h >= 0 {
		t.Fatalf("last and (last-open)/open expected, got %+v", q)
	}
}

func TestParseCoinbase_badBodiesAreNamedNeverDefaulted(t *testing.T) {
	for _, b := range []string{
		"", "<html>blocked</html>", `{}`, `{"open":"1"}`, `{"last":"1"}`,
		`{"open":"0","last":"5"}`, `{"open":"5","last":"0"}`, `{"open":"-1","last":"5"}`,
		`{"open":"x","last":"5"}`, `{"open":"NaN","last":"5"}`, `{"open":"5","last":"Inf"}`,
		`{"open":5,"last":5}`,
	} {
		_, err := parseCoinbaseStats(HTTPResponse{Status: 200, Body: b})
		wantCode(t, err, FxUpstreamBadShape)
	}
}

func TestParseCoinbase_statusIsJudgedBeforeTheBody(t *testing.T) {
	_, err := parseCoinbaseStats(HTTPResponse{Status: 429, Body: coinbaseGood})
	wantCode(t, err, FxUpstreamRateLimited)
	_, err = parseCoinbaseStats(HTTPResponse{Status: 503, Body: coinbaseGood})
	wantCode(t, err, FxUpstreamStatus)
	if !strings.Contains(err.Message, "503") || !strings.Contains(err.Message, "Coinbase") {
		t.Fatalf("status and source must be named: %s", err.Message)
	}
	_, err = parseCoinbaseStats(HTTPResponse{})
	wantCode(t, err, FxUpstreamNoAnswer)
}

func TestFetchBtcUsd_sendsAGenericUserAgentAndCachesForAMinute(t *testing.T) {
	ResetHost()
	scriptCoinbase(t, HTTPResponse{Status: 200, Body: coinbaseGood})
	first, err := FetchBtcUsd()
	if err != nil {
		t.Fatal(err)
	}
	if len(Host.HTTPCalls) != 1 || Host.HTTPCalls[0].URL != coinbaseBtcStatsURL ||
		!strings.Contains(Host.HTTPCalls[0].Headers, `"User-Agent":"AnChat-server"`) {
		t.Fatalf("one GET with the generic User-Agent expected: %+v", Host.HTTPCalls)
	}
	var c cachedBtcQuote
	if json.Unmarshal([]byte(Host.CacheSets[btcCacheKey]), &c) != nil ||
		c.ExpiresAtUnix != NowMillis()/1000+60 {
		t.Fatalf("the entry must state a 60 s expiry: %q", Host.CacheSets[btcCacheKey])
	}
	second, err := FetchBtcUsd()
	if err != nil || second != first || len(Host.HTTPCalls) != 1 {
		t.Fatalf("inside the window the cache answers; %+v %v calls=%d", second, err, len(Host.HTTPCalls))
	}
}

func TestFetchBtcUsd_refusesExpiredNoExpiryAndFutureEntries(t *testing.T) {
	now := NowMillis() / 1000
	for _, exp := range []int64{now - 1, 0, now + btcCacheTTLSeconds + maxCacheClockSkewSeconds + 3600} {
		ResetHost()
		e, _ := json.Marshal(cachedBtcQuote{BtcQuote: BtcQuote{BtcUsd: 1, FetchedAt: 1}, ExpiresAtUnix: exp})
		Host.CacheSets[btcCacheKey] = string(e)
		scriptCoinbase(t, HTTPResponse{Status: 200, Body: coinbaseGood})
		q, err := FetchBtcUsd()
		if err != nil || q.BtcUsd != 75864.87 {
			t.Fatalf("exp=%d must read as a miss: %+v %v", exp, q, err)
		}
	}
}

func TestFetchBtcUsd_logsAFailureByNameAndDoesNotCacheIt(t *testing.T) {
	ResetHost()
	scriptCoinbase(t, HTTPResponse{Status: 429})
	_, err := FetchBtcUsd()
	wantCode(t, err, FxUpstreamRateLimited)
	if len(Host.Logs) != 1 || !strings.Contains(Host.Logs[0], "429") || Host.CacheSets[btcCacheKey] != "" {
		t.Fatalf("logged with status, not cached: logs=%v", Host.Logs)
	}
}
