//go:build !wasip1

// rpc-btc-http relays the wallet SDK's Bitcoin requests to the keyed
// Blockstream Esplora and nothing else: the exact paths the SDK issues, each
// part checked for its form, and a broadcast that carries a raw transaction.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	addr = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"
	tx64 = "a1075db55d416d3ca199f55b6084e2115b9345e16c5cf302fc80e9d5fbf5d48d"
)

func TestUpstreamRequest_relaysTheSDKsReads(t *testing.T) {
	for _, path := range []string{
		"/address/" + addr,
		"/address/" + addr + "/utxo",
		"/address/" + addr + "/txs",
		"/address/" + addr + "/txs/chain/" + tx64,
		"/address/1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2",
		"/tx/" + tx64,
		"/tx/" + tx64 + "/outspends",
		"/blocks/tip/height",
		"/block-height/0",
	} {
		method, url, body, status, _ := upstreamRequest(envelope{Method: "GET", Path: path})
		if status != 0 || method != "GET" || url != esploraUpstream+path || body != "" {
			t.Errorf("GET %s: got %s %s %q status %d", path, method, url, body, status)
		}
	}
}

func TestUpstreamRequest_isNoOpenRelay(t *testing.T) {
	// MUTATION: a path prefix check instead of whole-path patterns relays
	// anything under /address/ or /tx/.
	for _, path := range []string{
		"/address/" + addr + "/../../v1/mining",
		"/address/" + addr + "/txs/chain/" + tx64 + "/",
		"/address/" + addr + "/txs/chain/" + tx64[:63],
		"/address/" + addr + "/txs/chain/",
		"/address/" + addr + "/txs/chain/" + strings.ToUpper(tx64),
		"/address/" + addr + "/txs/chain/%2e%2e",
		"/address/" + addr + "/txs/mempool",
		"/address/short/txs/chain/" + tx64,
		"/address/" + addr + "?x=1",
		"/tx/" + tx64 + "/hex",
		"/tx/" + tx64[:63],
		"/tx/" + tx64 + "/",
		"/tx/" + tx64 + "/outspend/0",
		"/tx/" + tx64 + "/outspends/x",
		"/tx/" + tx64[:63] + "/outspends",
		"/tx/A1075DB55D416D3CA199F55B6084E2115B9345E16C5CF302FC80E9D5FBF5D48D",
		"/address/" + addr + "/",
		"/address/" + addr + "/utxo/x",
		"/address/bc1q-ar0srrr7xfkvy5l643lydnw9re59gtzz",
		"/address/short",
		"/block-height/",
		"/block-height/123456789",
		"/block-height/-1",
		"/v1/mining/pools",
		"https://evil.example/",
		"//evil.example/address/" + addr,
		"",
	} {
		if _, _, _, status, _ := upstreamRequest(envelope{Method: "GET", Path: path}); status == 0 {
			t.Errorf("GET %q was relayed", path)
		}
	}
	if _, _, _, status, _ := upstreamRequest(envelope{Method: "DELETE", Path: "/tx"}); status != 405 {
		t.Errorf("DELETE: status %d, want 405", status)
	}
	if _, _, _, status, _ := upstreamRequest(envelope{Method: "GET", Path: "/blocks/tip/height", Body: "x"}); status != 400 {
		t.Errorf("GET with a body: status %d, want 400", status)
	}
}

func TestUpstreamRequest_broadcastCarriesARawTransaction(t *testing.T) {
	method, url, body, status, _ := upstreamRequest(envelope{Method: "POST", Path: "/tx", Body: "0200ab\n"})
	if status != 0 || method != "POST" || url != esploraUpstream+"/tx" || body != "0200ab" {
		t.Errorf("broadcast: got %s %s %q status %d", method, url, body, status)
	}
	// MUTATION: any body relayed — the proxy would post whatever it is given.
	tooLong := make([]byte, maxRawTxHex+2)
	for i := range tooLong {
		tooLong[i] = 'a'
	}
	for _, bad := range []string{"", "020", "02 00", "GGGG", `{"x":1}`, string(tooLong)} {
		if _, _, _, status, _ := upstreamRequest(envelope{Method: "POST", Path: "/tx", Body: bad}); status != 400 {
			t.Errorf("POST /tx %q: status %d, want 400", bad, status)
		}
	}
	if _, _, _, status, _ := upstreamRequest(envelope{Method: "POST", Path: "/address/" + addr, Body: "0200"}); status != 403 {
		t.Errorf("POST elsewhere: status %d, want 403", status)
	}
}

// hostResponse decodes a response the way oramahost does, from the JSON the
// host's http_fetch writes (core/pkg/serverless/hostfunctions/http.go: Go's
// http.Header, a list of values per name).
func hostResponse(t *testing.T, raw string) oh.HTTPResponse {
	t.Helper()
	var resp oh.HTTPResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("decode host response: %v", err)
	}
	return resp
}

func TestAnswer_relaysWhatTheSDKReads(t *testing.T) {
	resp := hostResponse(t, `{"status":429,"headers":{"Content-Type":["text/plain"],"Retry-After":["30"],"Set-Cookie":["x=1"],"Server":["nginx"]},"body":"Too Many Requests"}`)
	status, headers, body := answer("GET", resp)
	// MUTATION: headers decoded as single strings — the names kept, every value
	// dropped, Retry-After lost.
	if status != 429 || string(body) != "Too Many Requests" {
		t.Errorf("answer: %d %q", status, body)
	}
	if len(headers) != 2 || headers["Content-Type"] != "text/plain" || headers["Retry-After"] != "30" {
		t.Errorf("headers: %v", headers)
	}
	// A body with no declared type is the text the SDK reads it as.
	if _, h, _ := answer("GET", hostResponse(t, `{"status":200,"body":"0"}`)); h["Content-Type"] != "text/plain" {
		t.Errorf("no content type: %v", h)
	}
}

func TestAnswer_aBroadcastIsNeverClaimedWithoutItsTxid(t *testing.T) {
	ok := hostResponse(t, `{"status":200,"headers":{"Content-Type":["text/plain"]},"body":"`+tx64+`"}`)
	if status, _, body := answer("POST", ok); status != 200 || string(body) != tx64 {
		t.Errorf("broadcast: %d %q", status, body)
	}
	// MUTATION: a 2xx relayed whatever its body — the SDK takes "" as the txid.
	for _, raw := range []string{
		`{"status":200,"body":""}`,
		`{"status":200,"body":"accepted"}`,
		`{"status":200,"error":"failed to read response: unexpected EOF"}`,
	} {
		if status, _, _ := answer("POST", hostResponse(t, raw)); status != 502 {
			t.Errorf("POST %s: status %d, want 502", raw, status)
		}
	}
	// A refusal is relayed as it is: the transaction did not go out.
	if status, _, _ := answer("POST", hostResponse(t, `{"status":400,"body":"bad-txns-inputs-missingorspent"}`)); status != 400 {
		t.Errorf("refusal: status %d, want 400", status)
	}
}

func TestAnswer_noAnswerIsNeverARefusal(t *testing.T) {
	// MUTATION: the host's read error relayed as the upstream's status.
	for _, raw := range []string{`{}`, `{"status":200,"error":"failed to read response: EOF"}`} {
		if status, _, _ := answer("GET", hostResponse(t, raw)); status != 502 {
			t.Errorf("%s: status %d, want 502", raw, status)
		}
	}
}

func TestUpstreamRequest_everythingGoesToTheKeyedEsplora(t *testing.T) {
	// MUTATION: the fee quote to mempool.space — public, rate-limited per IP,
	// it cut the gateway off within a scan.
	if _, url, _, _, _ := upstreamRequest(envelope{Method: "GET", Path: feesPath}); url != esploraUpstream+feeEstimatesPath {
		t.Errorf("fees go to %s", url)
	}
	if _, url, _, _, _ := upstreamRequest(envelope{Method: "POST", Path: "/tx", Body: "0200"}); url != esploraUpstream+"/tx" {
		t.Errorf("broadcast goes to %s", url)
	}
	// The Esplora path itself is not one the SDK asks for.
	if _, _, _, status, _ := upstreamRequest(envelope{Method: "GET", Path: feeEstimatesPath}); status != 403 {
		t.Errorf("GET %s: status %d, want 403", feeEstimatesPath, status)
	}
}

// esploraFees is a /fee-estimates answer as Blockstream gives it (fractional).
const esploraFees = `{"1":4.012,"2":4.012,"3":3.2,"4":3.1,"5":2.9,"6":2.5,"10":2.0,"25":1.5,"144":1.103,"504":1.0,"1008":0.98}`

func TestFeeQuote_theSDKsTiersFromEsplorasTargets(t *testing.T) {
	f, ok := feesFromEstimates(esploraFees)
	// MUTATION: rounded down — 4.012 quoted as 4 sat/vB, under the rate that
	// confirms in a block; truncating 0.98 gives 0, which the SDK refuses.
	// MUTATION: a tier read from the wrong target (half hour = 2 blocks).
	want := recommendedFees{FastestFee: 5, HalfHourFee: 4, HourFee: 3, EconomyFee: 2, MinimumFee: 1}
	if !ok || f != want {
		t.Fatalf("quote %+v %v, want %+v", f, ok, want)
	}
	resp := feeQuote(oh.HTTPResponse{Status: 200, Body: esploraFees})
	if resp.Status != 200 || resp.Headers["Content-Type"][0] != "application/json" {
		t.Fatalf("quote answer %d %v", resp.Status, resp.Headers)
	}
	var got map[string]int64
	if json.Unmarshal([]byte(resp.Body), &got) != nil || got["fastestFee"] != 5 || got["halfHourFee"] != 4 || got["hourFee"] != 3 {
		t.Errorf("the SDK reads %s", resp.Body)
	}
	// What the SDK is told is what the cache keeps.
	if _, ok := toCache(feesPath, resp.Status, map[string]string{"Content-Type": "application/json"}, []byte(resp.Body), 1, 30); !ok {
		t.Error("a good quote was not cached")
	}
}

func TestFeeQuote_aFasterTierIsNeverCheaper(t *testing.T) {
	// The estimator does not promise monotone targets.
	// MUTATION: tiers taken as they come — "fast" quoted below "slow".
	f, ok := feesFromEstimates(`{"1":2,"3":5,"6":3,"144":1,"1008":1}`)
	if !ok || f.FastestFee != 5 || f.HalfHourFee != 5 || f.HourFee != 3 {
		t.Errorf("quote %+v %v", f, ok)
	}
	// MUTATION: one forward pass — 1/5/5, the next block quoted below the hour.
	if f, _ := feesFromEstimates(`{"1":1,"3":1,"6":5}`); f.FastestFee != 5 || f.HalfHourFee != 5 {
		t.Errorf("quote %+v", f)
	}
}

func TestFeeQuote_aSlowTargetNeverRaisesWhatASendPays(t *testing.T) {
	// MUTATION: the fix-up runs down to 1008 — a broken 1008 estimate of 900
	// would quote every send at 900 sat/vB, ~450x the real rate.
	f, ok := feesFromEstimates(`{"1":2,"3":2,"6":2,"144":1,"1008":900}`)
	if !ok || f.FastestFee != 2 || f.HalfHourFee != 2 || f.HourFee != 2 {
		t.Fatalf("quote %+v %v", f, ok)
	}
	// The slow tiers are pulled down to the hour rate, never the other way.
	if f.EconomyFee != 1 || f.MinimumFee != 1 {
		t.Errorf("slow tiers %+v", f)
	}
	f, _ = feesFromEstimates(`{"1":3,"3":3,"6":3,"144":8,"1008":9}`)
	if f.HourFee != 3 || f.EconomyFee != 3 || f.MinimumFee != 3 {
		t.Errorf("quote %+v", f)
	}
}

func TestFeeQuote_aSlowTargetEsploraDoesNotGiveIsLeftOutNotMadeUp(t *testing.T) {
	// MUTATION: 144 and 1008 required — a node with no long-horizon data would
	// stop every Bitcoin send, for tiers the SDK never reads.
	f, ok := feesFromEstimates(`{"1":4,"3":3,"6":2}`)
	if !ok || f.EconomyFee != 0 || f.MinimumFee != 0 {
		t.Fatalf("quote %+v %v", f, ok)
	}
	resp := feeQuote(oh.HTTPResponse{Status: 200, Body: `{"1":4,"3":3,"6":2}`})
	// MUTATION: absent written as 0 — "no estimate" and "free" are two facts.
	if strings.Contains(resp.Body, "economyFee") || strings.Contains(resp.Body, "minimumFee") {
		t.Errorf("absent tiers written: %s", resp.Body)
	}
	if _, ok := toCache(feesPath, 200, nil, []byte(resp.Body), 1, 30); !ok {
		t.Error("a quote without the slow tiers was not cached")
	}
}

func TestFeeQuote_noTierIsMadeUp(t *testing.T) {
	for name, body := range map[string]string{
		// MUTATION: a missing spent target filled from its neighbour.
		"spent target missing": `{"1":4,"3":3,"144":1,"1008":1}`,
		"zero rate":            `{"1":4,"3":3,"6":0,"144":1,"1008":1}`,
		"negative rate":        `{"1":4,"3":3,"6":-1,"144":1,"1008":1}`,
		"broken slow rate":     `{"1":4,"3":3,"6":2,"144":-1,"1008":1}`,
		// MUTATION: a cap above the SDK's — every send in the next 30 s fails
		// inside the SDK on a quote served from the cache.
		"over the SDK's limit": `{"1":1000.0001,"3":3,"6":2,"144":1,"1008":1}`,
		"not json":             `<html>`,
		"an array":             `[1,2,3]`,
	} {
		if _, ok := feesFromEstimates(body); ok {
			t.Errorf("%s: gave a quote", name)
		}
		if resp := feeQuote(oh.HTTPResponse{Status: 200, Body: body}); resp.Status != 502 {
			t.Errorf("%s: status %d, want 502", name, resp.Status)
		}
	}
	// MUTATION: >= the cap — the SDK's own limit refused.
	if f, ok := feesFromEstimates(`{"1":1000,"3":3,"6":2}`); !ok || f.FastestFee != 1000 {
		t.Errorf("the SDK's limit itself was refused: %+v %v", f, ok)
	}
}

func TestFeeQuote_aRefusalIsRelayedAsItIs(t *testing.T) {
	// MUTATION: a 429 turned into a quote or a 502 — the SDK must see the rate limit.
	resp := feeQuote(oh.HTTPResponse{Status: 429, Body: "slow down"})
	if resp.Status != 429 || resp.Body != "slow down" {
		t.Errorf("got %d %q", resp.Status, resp.Body)
	}
	if resp := feeQuote(oh.HTTPResponse{Status: 200, Error: "EOF"}); resp.Error != "EOF" {
		t.Error("a lost answer was not left for answer() to call lost")
	}
}

func TestCacheTTL_onlyWhatIsTheSameForEveryUser(t *testing.T) {
	cases := map[string]int64{
		"/block-height/0":    24 * 60 * 60,
		"/blocks/tip/height": 10,
		feesPath:             30,
		// MUTATION: per-address answers cached — the SDK's refresh after a send
		// reads the pre-send stats, and the cache, which never forgets, comes to
		// hold every address of every account.
		"/address/" + addr:           0,
		"/address/" + addr + "/txs":  0,
		"/address/" + addr + "/utxo": 0,
		"/tx/" + tx64:                0,
		"/block-height/1":            0,
	}
	for path, want := range cases {
		if got := cacheTTLSeconds(path); got != want {
			t.Errorf("%s: ttl %d, want %d", path, got, want)
		}
	}
}

// quote is a fee quote as feeQuote writes it.
const quote = `{"fastestFee":5,"halfHourFee":4,"hourFee":3,"economyFee":2,"minimumFee":1}`

func TestCache_aReadIsServedOnlyWhileItsEntrySaysSo(t *testing.T) {
	const now = 1_000_000
	entry, ok := toCache(feesPath, 200, map[string]string{"Content-Type": "application/json"}, []byte(quote), now, 30)
	if !ok {
		t.Fatal("a fee quote was not cached")
	}
	c, ok := fromCache(entry, now+29, 30)
	if !ok || c.Body != quote || c.ContentType != "application/json" {
		t.Errorf("fresh entry: %+v %v", c, ok)
	}
	// MUTATION: the entry's own expiry ignored — the host never expires it.
	if _, ok := fromCache(entry, now+30, 30); ok {
		t.Error("an expired entry was served")
	}
	// An entry dated past what any clock skew allows is not trusted.
	far, ok := toCache(feesPath, 200, nil, []byte(quote), now+10_000, 30)
	if !ok {
		t.Fatal("the far entry was not built")
	}
	if _, ok := fromCache(far, now, 30); ok {
		t.Error("an entry from far in the future was served")
	}
	if _, ok := fromCache(entry, now, 0); ok {
		t.Error("an uncacheable path was served from the cache")
	}
	if _, ok := fromCache("not json", now, 30); ok {
		t.Error("garbage was served")
	}
}

func TestCache_keepsOnlyGoodAnswers(t *testing.T) {
	// MUTATION: a 429 or 502 kept — every device would be refused from cache.
	for _, status := range []int{429, 502, 404, 400} {
		if _, ok := toCache(feesPath, status, nil, []byte(`{}`), 1, 30); ok {
			t.Errorf("status %d was cached", status)
		}
	}
	if _, ok := toCache("/address/"+addr, 200, nil, []byte(`{}`), 1, 0); ok {
		t.Error("an uncacheable path was cached")
	}
	// MUTATION: any 200 kept — an error page served as 200 for the genesis check
	// would block Bitcoin for every user for a day.
	for path, body := range map[string]string{
		"/block-height/0":    "<html>maintenance</html>",
		"/blocks/tip/height": "Service Unavailable",
		feesPath:             "<html>",
	} {
		if _, ok := toCache(path, 200, nil, []byte(body), 1, cacheTTLSeconds(path)); ok {
			t.Errorf("%s kept %q", path, body)
		}
	}
	// MUTATION: any JSON object kept as a quote — a tier missing (0) would make
	// every send fail its fee sizing for 30 s.
	for _, body := range []string{
		`{}`,
		`{"fastestFee":3}`,
		`{"fastestFee":1,"halfHourFee":4,"hourFee":3,"economyFee":2,"minimumFee":1}`,
		`{"fastestFee":5,"halfHourFee":4,"hourFee":3,"economyFee":9}`,
		`{"fastestFee":5,"halfHourFee":4,"hourFee":3,"minimumFee":4}`,
		`{"fastestFee":2000,"halfHourFee":4,"hourFee":3}`,
	} {
		if _, ok := toCache(feesPath, 200, nil, []byte(body), 1, 30); ok {
			t.Errorf("quote %s was cached", body)
		}
	}
	if _, ok := toCache("/block-height/0", 200, nil, []byte(mainnetGenesis+"\n"), 1, 86400); !ok {
		t.Error("the genesis hash was not cached")
	}
	if _, ok := toCache("/blocks/tip/height", 200, nil, []byte("972155"), 1, 10); !ok {
		t.Error("the tip height was not cached")
	}
}

func TestCacheKey_carriesNoPath(t *testing.T) {
	k := cacheKey("/address/" + addr)
	// MUTATION: the path itself as the key.
	if strings.Contains(k, addr) || k == cacheKey("/address/"+addr+"/txs") {
		t.Errorf("key %q", k)
	}
}

func TestToken_usedOnlyWhileItsEntrySaysSo(t *testing.T) {
	const now = 1_000_000
	tok, ok := parseTokenResponse(200, `{"access_token":"abc","expires_in":300,"token_type":"Bearer"}`, now)
	if !ok || tok.Token != "abc" || tok.ExpiresAt != now+300 {
		t.Fatalf("token: %+v %v", tok, ok)
	}
	raw, _ := json.Marshal(tok)
	if got, ok := tokenFromCache(string(raw), now+300-tokenSafetySeconds-1); !ok || got != "abc" {
		t.Errorf("a token inside its lifetime was not used")
	}
	// MUTATION: used up to its expiry — a request made in the last seconds
	// arrives with a token that has already expired.
	if _, ok := tokenFromCache(string(raw), now+300-tokenSafetySeconds); ok {
		t.Error("a token inside its safety margin was used")
	}
	far, _ := json.Marshal(cachedToken{Token: "x", ExpiresAt: now + 100_000})
	if _, ok := tokenFromCache(string(far), now); ok {
		t.Error("a token dated far in the future was trusted")
	}
	if _, ok := tokenFromCache("", now); ok {
		t.Error("an empty cache gave a token")
	}
}

func TestToken_aRefusalIsNoToken(t *testing.T) {
	// MUTATION: any answer read as a token.
	for status, body := range map[int]string{
		401: `{"error":"invalid_client"}`,
		200: `{"expires_in":300}`,
		500: `oops`,
	} {
		if _, ok := parseTokenResponse(status, body, 1); ok {
			t.Errorf("%d %s gave a token", status, body)
		}
	}
	// A token that would expire before its safety margin is no use.
	if _, ok := parseTokenResponse(200, `{"access_token":"a","expires_in":10}`, 1); ok {
		t.Error("a near-expired token was accepted")
	}
}

func TestToken_requestCarriesTheCredentialsEncoded(t *testing.T) {
	body := tokenRequestBody("my-client", "s3cr&t=+/x")
	// MUTATION: the secret spliced in raw — an & or = in it breaks the form.
	for _, want := range []string{
		"client_id=my-client",
		"client_secret=s3cr%26t%3D%2B%2Fx",
		"grant_type=client_credentials",
		"scope=openid",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("token request %q lacks %q", body, want)
		}
	}
}

func TestToken_aLongLifetimeIsCappedNotRefused(t *testing.T) {
	// MUTATION: no cap — tokenFromCache refuses an entry over an hour out, so
	// every request would fetch a new token.
	tok, ok := parseTokenResponse(200, `{"access_token":"a","expires_in":86400}`, 1)
	if !ok || tok.ExpiresAt != 1+maxTokenLifetimeSeconds {
		t.Fatalf("token %+v %v", tok, ok)
	}
	raw, _ := json.Marshal(tok)
	if _, ok := tokenFromCache(string(raw), 2); !ok {
		t.Error("a capped token was not served from the cache")
	}
}

// fakeHost answers the token endpoint with `tokens` in turn and Esplora with
// `upstream` in turn, and records what was sent.
type fakeHost struct {
	id, secret string
	tokens     []oh.HTTPResponse
	upstream   []oh.HTTPResponse
	cache      map[string]string
	sentAuth   []string
	tokenCalls int
	logs       []string
	// spent: the requests charged to the caller's Esplora budget; overBudget
	// makes the charge refuse.
	spent      int
	overBudget bool
}

func (f *fakeHost) host() host {
	return host{
		fetch: func(method, url string, headers map[string]string, body string) oh.HTTPResponse {
			if url == tokenEndpoint {
				r := f.tokens[f.tokenCalls]
				f.tokenCalls++
				return r
			}
			f.sentAuth = append(f.sentAuth, headers["Authorization"])
			r := f.upstream[0]
			f.upstream = f.upstream[1:]
			return r
		},
		cacheGet: func(key string) string { return f.cache[key] },
		cacheSet: func(key, value string, _ uint32) bool { f.cache[key] = value; return true },
		secret: func(name string) string {
			if name == "BLOCKSTREAM_CLIENT_ID" {
				return f.id
			}
			return f.secret
		},
		logError: func(msg string) { f.logs = append(f.logs, msg) },
		spend: func() (int, string, bool) {
			f.spent++
			if f.overBudget {
				return 429, `{"error":{"data":{"code":"RATE_LIMITED","retry_after":60}}}`, false
			}
			return 0, "", true
		},
	}
}

func token(t string) oh.HTTPResponse {
	return oh.HTTPResponse{Status: 200, Body: `{"access_token":"` + t + `","expires_in":300}`}
}

func TestFetchUpstream_aStaleTokenIsRefreshedOnceAndTheRequestRetried(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens:   []oh.HTTPResponse{token("t1"), token("t2")},
		upstream: []oh.HTTPResponse{{Status: 401}, {Status: 200, Body: tx64}}}
	resp, ok := f.host().fetchUpstream("POST", esploraUpstream+"/tx", nil, "0200", 1000)
	// MUTATION: the 401 relayed — a broadcast refused by a token that expired
	// a second early would read as "not sent" while a retry gets it out.
	if !ok || resp.Status != 200 || resp.Body != tx64 {
		t.Fatalf("got %d %q %v", resp.Status, resp.Body, ok)
	}
	if strings.Join(f.sentAuth, ",") != "Bearer t1,Bearer t2" {
		t.Errorf("sent %v", f.sentAuth)
	}
	// The fresh token is the one kept.
	if got, _ := tokenFromCache(f.cache[tokenCacheKey], 1000); got != "t2" {
		t.Errorf("cached %q", got)
	}
}

func TestFetchUpstream_twoRefusalsAreOneAnswerNotALoop(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens:   []oh.HTTPResponse{token("t1"), token("t2")},
		upstream: []oh.HTTPResponse{{Status: 401}, {Status: 401}}}
	resp, ok := f.host().fetchUpstream("GET", esploraUpstream+"/blocks/tip/height", nil, "", 1000)
	// MUTATION: retried until it works — a revoked client hammers Keycloak.
	if !ok || resp.Status != 401 || len(f.sentAuth) != 2 || f.tokenCalls != 2 {
		t.Errorf("got %d after %d sends, %d token calls", resp.Status, len(f.sentAuth), f.tokenCalls)
	}
	if len(f.logs) != 1 || !strings.Contains(f.logs[0], "fresh token was refused") {
		t.Errorf("logs %v", f.logs)
	}
}

func TestFetchUpstream_aCachedTokenCostsNoTokenRequest(t *testing.T) {
	raw, _ := json.Marshal(cachedToken{Token: "cached", ExpiresAt: 1000 + 300})
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{tokenCacheKey: string(raw)},
		upstream: []oh.HTTPResponse{{Status: 200, Body: "1"}}}
	// MUTATION: the cache not read — a token request on every Bitcoin request.
	if _, ok := f.host().fetchUpstream("GET", esploraUpstream+"/blocks/tip/height", nil, "", 1000); !ok || f.tokenCalls != 0 || f.sentAuth[0] != "Bearer cached" {
		t.Errorf("token calls %d, sent %v", f.tokenCalls, f.sentAuth)
	}
}

func TestFetchUpstream_noTokenMeansNothingWasSentAndTheLogSaysWhy(t *testing.T) {
	cases := map[string]struct {
		f   *fakeHost
		log string
	}{
		"secrets unset": {&fakeHost{cache: map[string]string{}}, "unreadable"},
		"keycloak refused": {&fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
			tokens: []oh.HTTPResponse{{Status: 401, Body: `{"error":"invalid_client"}`}}}, "answered 401"},
		"keycloak unreachable": {&fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
			tokens: []oh.HTTPResponse{{Status: 0}}}, "unreachable"},
		// MUTATION: "body unreadable" logged as "unreachable" — two facts, one line.
		"keycloak body lost": {&fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
			tokens: []oh.HTTPResponse{{Status: 200, Error: "EOF"}}}, "body unreadable"},
	}
	for name, c := range cases {
		_, ok := c.f.host().fetchUpstream("POST", esploraUpstream+"/tx", nil, "0200", 1000)
		// MUTATION: the request sent without a token — and its 401 relayed as
		// though Blockstream had refused the transaction.
		if ok || len(c.f.sentAuth) != 0 {
			t.Errorf("%s: ok=%v, sent %v", name, ok, c.f.sentAuth)
		}
		// One 401 to the client whatever the cause: the log tells them apart.
		// (A fresh token refused too: twoRefusalsAreOneAnswerNotALoop.)
		if len(c.f.logs) != 1 || !strings.Contains(c.f.logs[0], c.log) {
			t.Errorf("%s: logs %v", name, c.f.logs)
		}
		for _, l := range c.f.logs {
			if strings.Contains(l, "s3cr") || strings.Contains(l, "/address/") {
				t.Errorf("%s: log carries a secret or a path: %s", name, l)
			}
		}
	}
}

func TestServe_theFeeQuoteIsBuiltServedAndCached(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens:   []oh.HTTPResponse{token("t1")},
		upstream: []oh.HTTPResponse{{Status: 200, Headers: map[string][]string{"Content-Type": {"application/json"}}, Body: esploraFees}}}
	h := f.host()
	r := h.serve([]byte(`{"method":"GET","path":"/v1/fees/recommended"}`), 1000)
	// MUTATION: Esplora's answer relayed as it is — the SDK reads
	// halfHourFee from it, finds none, and every send fails its fee sizing.
	var got recommendedFees
	if r.status != 200 || json.Unmarshal(r.body, &got) != nil || got.HalfHourFee != 4 {
		t.Fatalf("got %d %s", r.status, r.body)
	}
	// The second device within 30 s is answered from the cache.
	again := h.serve([]byte(`{"method":"GET","path":"/v1/fees/recommended"}`), 1010)
	if again.status != 200 || string(again.body) != string(r.body) || len(f.sentAuth) != 1 {
		t.Errorf("second read %d %s after %d upstream calls", again.status, again.body, len(f.sentAuth))
	}
}

// No credentials: the namespace's misconfiguration, by name and with the one
// status of every proxy (403, never a 5xx: nothing was sent).
func TestServe_noCredentialsIsARefusalNotAnUnknown(t *testing.T) {
	for name, f := range map[string]*fakeHost{
		"neither":   {cache: map[string]string{}},
		"no id":     {secret: "s3cret", cache: map[string]string{}},
		"no secret": {id: "c", cache: map[string]string{}},
	} {
		r := f.host().serve([]byte(`{"method":"POST","path":"/tx","body":"0200"}`), 1000)
		// MUTATION: a 5xx — the SDK would call the broadcast's outcome unknown
		// when nothing was sent.
		if r.status != oh.MisconfiguredStatus || len(f.sentAuth) != 0 || f.tokenCalls != 0 {
			t.Errorf("%s: got %d %s, sent %v", name, r.status, r.body, f.sentAuth)
		}
		// The namespace is not configured for it, said by the missing secret's
		// name, and nothing is charged to the caller's budget for it.
		if !strings.Contains(string(r.body), `"code":"NAMESPACE_MISCONFIGURED"`) ||
			!strings.Contains(string(r.body), `"reason":"blockstream_credentials_missing"`) || f.spent != 0 {
			t.Errorf("%s: got %s, spent %d", name, r.body, f.spent)
		}
	}
}

func TestServe_aRefusedEnvelopeNeverReachesTheUpstream(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{}}
	for _, raw := range []string{``, `nope`, `{"method":"GET","path":"/fee-estimates"}`, `{"method":"DELETE","path":"/tx"}`} {
		if r := f.host().serve([]byte(raw), 1000); r.status < 400 || r.status >= 500 {
			t.Errorf("%q: status %d", raw, r.status)
		}
	}
	if f.tokenCalls != 0 || len(f.sentAuth) != 0 {
		t.Errorf("a refused envelope cost %d token calls, %d sends", f.tokenCalls, len(f.sentAuth))
	}
}

func TestServe_aBrokenFeeAnswerIsA502AndIsNotKept(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens:   []oh.HTTPResponse{token("t1")},
		upstream: []oh.HTTPResponse{{Status: 200, Body: `{"3":2,"6":1}`}}}
	r := f.host().serve([]byte(`{"method":"GET","path":"/v1/fees/recommended"}`), 1000)
	// MUTATION: a broken answer kept — every device refused for 30 s.
	if r.status != 502 || len(f.cache) != 1 { // the token only
		t.Errorf("got %d, cache %v", r.status, f.cache)
	}
}

func TestFetchUpstream_theTokenGoesToBlockstreamOnly(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{}}
	// MUTATION: no target check — a future non-Blockstream target gets the token.
	for _, target := range []string{"https://mempool.space/api/tx", "https://enterprise.blockstream.info.evil.example/api/tx"} {
		resp, ok := f.host().fetchUpstream("POST", target, nil, "0200", 1000)
		if !ok || resp.Status != 403 {
			t.Errorf("%s: %d %v", target, resp.Status, ok)
		}
	}
	if f.tokenCalls != 0 || len(f.sentAuth) != 0 {
		t.Errorf("token calls %d, sends %v", f.tokenCalls, f.sentAuth)
	}
}

func TestServe_aLostAnswerSaysWhyWithoutItsPath(t *testing.T) {
	path := "/address/" + addr
	for name, c := range map[string]struct {
		upstream oh.HTTPResponse
		want     string
	}{
		"transport error": {oh.HTTPResponse{Error: `Get "` + esploraUpstream + path + `": dial tcp 1.2.3.4:443: i/o timeout`},
			`upstream status 0): Get "…": dial tcp 1.2.3.4:443: i/o timeout`},
		"body unreadable": {oh.HTTPResponse{Status: 429, Error: "failed to read response: unexpected EOF"},
			"upstream status 429): failed to read response: unexpected EOF"},
		"no answer": {oh.HTTPResponse{}, "upstream status 0): no answer from the host"},
		// MUTATION: \" read as the end of the quote — a redirect whose URL holds a
		// quote and the address would leak the address.
		"escaped quote": {oh.HTTPResponse{Error: `Get "https://x/r?q=\"a` + path + `": stopped after 10 redirects`},
			`upstream status 0): Get "…": stopped after 10 redirects`},
	} {
		f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
			tokens: []oh.HTTPResponse{token("t1")}, upstream: []oh.HTTPResponse{c.upstream}}
		r := f.host().serve([]byte(`{"method":"GET","path":"`+path+`"}`), 1000)
		if r.status != 502 {
			t.Errorf("%s: status %d", name, r.status)
		}
		// MUTATION: the lost answer not logged — 502s seen for real could not be told apart.
		if len(f.logs) != 1 || !strings.Contains(f.logs[0], c.want) {
			t.Errorf("%s: logs %v", name, f.logs)
		}
		// MUTATION: the host's error logged as it is — the URL carries the address.
		for _, l := range f.logs {
			if strings.Contains(l, addr) || strings.Contains(l, "/address/") {
				t.Errorf("%s: log carries the path: %s", name, l)
			}
		}
	}
	// A good answer logs nothing.
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens: []oh.HTTPResponse{token("t1")}, upstream: []oh.HTTPResponse{{Status: 200, Body: "{}"}}}
	f.host().serve([]byte(`{"method":"GET","path":"`+path+`"}`), 1000)
	if len(f.logs) != 0 {
		t.Errorf("logs %v", f.logs)
	}
}

// Bitcoin is a Premium and VIP chain. The caller is the session's
// JWT; a Free caller is refused 403 TIER_GATE before any upstream call.
func btcCaller(tier string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	subs := `{"rows":[]}`
	if tier != "FREE" {
		subs = `{"rows":[{"tier":"` + tier + `"}]}`
	}
	oh.Host.QueryResults = []string{
		`[{"user_id":"alice","is_active":1}]`,
		`{"rows":[{"username":"alice","display_name":"","preferences":""}]}`,
		subs,
	}
}

const feeReq = `{"method":"GET","path":"/v1/fees/recommended","body":""}`

func TestMain_aFreeCallerIsRefusedTierGateBeforeUpstream(t *testing.T) {
	btcCaller("FREE")
	oh.RunMain(t, main, feeReq)
	if len(oh.Host.RawResponses) != 1 {
		t.Fatalf("want one answer, got %v", oh.Host.RawResponses)
	}
	r := oh.Host.RawResponses[0]
	if r.Status != 403 || !strings.Contains(r.Body, `"code":"TIER_GATE"`) {
		t.Fatalf("want 403 TIER_GATE, got %d %s", r.Status, r.Body)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("a refused caller costs no upstream call, got %v", oh.Host.HTTPCalls)
	}
}

func TestMain_aPaidCallerPassesTheGate(t *testing.T) {
	for _, tier := range []string{"PREMIUM", "VIP"} {
		btcCaller(tier)
		oh.RunMain(t, main, feeReq)
		for _, r := range oh.Host.RawResponses {
			// Past the gate the relay's own answers apply (no upstream token is
			// scripted here); only the gate's three refusals are the failure.
			if strings.Contains(r.Body, "TIER_GATE") || strings.Contains(r.Body, "AUTH_REQUIRED") ||
				strings.Contains(r.Body, "ACCOUNT_UNFINISHED") {
				t.Fatalf("%s must pass the gate, got %d %s", tier, r.Status, r.Body)
			}
		}
	}
}

// A request that reaches the Esplora key is charged to the
// caller's Esplora budget, once, after it is checked and only on a cache miss;
// over budget it is refused before anything goes upstream.
func TestServe_c1347_onlyARequestThatReachesTheKeyIsCharged(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{},
		tokens:   []oh.HTTPResponse{token("t1")},
		upstream: []oh.HTTPResponse{{Status: 200, Headers: map[string][]string{"Content-Type": {"application/json"}}, Body: esploraFees}}}
	h := f.host()
	h.serve([]byte(`{"method":"GET","path":"/v1/fees/recommended"}`), 1000)
	// MUTATION: the charge dropped.
	if f.spent != 1 {
		t.Fatalf("a relayed request is charged once, got %d", f.spent)
	}
	// MUTATION: a cache hit charged — it spends nothing of the key.
	h.serve([]byte(`{"method":"GET","path":"/v1/fees/recommended"}`), 1010)
	// MUTATION: a refused envelope charged.
	h.serve([]byte(`{"method":"DELETE","path":"/tx"}`), 1010)
	if f.spent != 1 {
		t.Fatalf("a cache hit or a refused envelope is not charged, got %d", f.spent)
	}
}

func TestServe_c1347_overBudgetIsRefusedBeforeUpstream(t *testing.T) {
	f := &fakeHost{id: "c", secret: "s3cret", cache: map[string]string{}, overBudget: true}
	r := f.host().serve([]byte(`{"method":"POST","path":"/tx","body":"0200"}`), 1000)
	// MUTATION: the refusal read as allowed — the key relays past the budget.
	if r.status != 429 || !strings.Contains(string(r.body), "RATE_LIMITED") || f.tokenCalls != 0 || len(f.sentAuth) != 0 {
		t.Fatalf("want 429 and nothing sent, got %d %s, %d token calls", r.status, r.body, f.tokenCalls)
	}
}

func TestMain_c1347_theCallerIsChargedToItsEsploraBudget(t *testing.T) {
	btcCaller("VIP")
	// A namespace configured for the Bitcoin wallet (without its credentials the
	// request is refused before any charge: TestServe_noCredentialsIsARefusalNotAnUnknown).
	oh.Host.Secrets["BLOCKSTREAM_CLIENT_ID"] = "c"
	oh.Host.Secrets["BLOCKSTREAM_CLIENT_SECRET"] = "s"
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`}
	oh.RunMain(t, main, feeReq)
	// MUTATION: the gateway's host built without the caller's budget.
	if len(oh.Host.TxOps) == 0 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayEsplora)+`",`) {
		t.Fatalf("one charge to alice's Esplora budget, got %v", oh.Host.TxOps)
	}
}
