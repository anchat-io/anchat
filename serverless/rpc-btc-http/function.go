// rpc-btc-http — raw-HTTP Bitcoin (Esplora) proxy for the @rootwallet-io/root wallet SDK.
//
// The Bitcoin twin of rpc-evm-http / rpc-solana-http. Since wallet SDK 0.200 a
// Bitcoin account is an HD ledger: the SDK scans it (about 40 address probes),
// quotes fees and broadcasts through an Esplora endpoint. It reached
// mempool.space straight from the phone, so the explorer saw every address of
// the account next to the user's IP. Through this function the upstream sees
// the gateway — the same posture as Solana and EVM, whose providers never see
// the phone.
//
// The SDK's base URL for Bitcoin is this function's invoke URL; its custom
// `fetch` (AppProviders) turns each request into `{ method, path, body }` and
// POSTs it here, because a raw_http function reads only its body (no path,
// query or headers). Only the requests the SDK makes are relayed — the exact
// paths below, each part checked for its form — so this is never an open
// relay.
//
// Auth: the session's JWT (the app holds no namespace key), sent
// by gatewayFetch, which renews a 401 and replays. The caller must be a finished
// account on Premium or VIP (Bitcoin is a paid chain), checked
// before anything is sent upstream.
//
// Nothing here logs a path: it carries the user's addresses.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"net/url"
	"os"
	"strconv"
	"strings"

	oh "anchat/serverless/oramahost"
)

// Upstream: the Blockstream Explorer API (keyed), for every
// request — the fee quote included (feeQuote below). The public explorers
// rate-limit per IP, and every user reaches them from the gateway's few IPs:
// mempool.space cut the gateway off within ~10 requests of a ledger scan.
const (
	esploraUpstream = "https://enterprise.blockstream.info/api"
	// feesPath is the fee quote the SDK asks for (mempool.space's path);
	// feeEstimatesPath is the Esplora one it is built from.
	feesPath         = "/v1/fees/recommended"
	feeEstimatesPath = "/fee-estimates"
)

// envelope is what the SDK's custom fetch sends: the Esplora request it would
// have made, split into its parts.
type envelope struct {
	Method string `json:"method"`
	Path   string `json:"path"`
	Body   string `json:"body"`
}

// The path segments the SDK sends are checked by hand, not with regexp: under
// TinyGo a counted repetition ({14,90}) compiles at init into a program that
// ran the module out of memory before main.

// isAddress: a Bitcoin address of any encoding (base58 or bech32/bech32m) as a
// path segment — its characters and a sane length. The upstream decides validity.
func isAddress(s string) bool {
	if len(s) < 14 || len(s) > 90 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z') {
			return false
		}
	}
	return true
}

// isLowerHex: lowercase hex digits only, at least one.
func isLowerHex(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func isTxid(s string) bool { return len(s) == 64 && isLowerHex(s) }

func isHeight(s string) bool {
	if s == "" || len(s) > 8 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// allowedGet: exactly the GETs the SDK's Bitcoin provider issues (root-core 0.200),
// and the app's own: the activity list and the pending-tx watcher.
func allowedGet(path string) bool {
	switch path {
	case "/blocks/tip/height", feesPath:
		return true
	}
	if rest, ok := strings.CutPrefix(path, "/address/"); ok {
		addr, tail, _ := strings.Cut(rest, "/")
		if !isAddress(addr) {
			return false
		}
		// `/address/{a}/txs/chain/{txid}`: the confirmed history after a txid —
		// the wallet's activity list, page by page.
		if after, ok := strings.CutPrefix(tail, "txs/chain/"); ok {
			return isTxid(after)
		}
		return tail == "" && !strings.HasSuffix(rest, "/") || tail == "utxo" || tail == "txs"
	}
	if rest, ok := strings.CutPrefix(path, "/tx/"); ok {
		// `/tx/{txid}/outspends`: which transaction spent each output — the
		// pending-tx watcher's proof that a send was replaced.
		if txid, tail, found := strings.Cut(rest, "/"); found {
			return isTxid(txid) && tail == "outspends"
		}
		return isTxid(rest)
	}
	if rest, ok := strings.CutPrefix(path, "/block-height/"); ok {
		return isHeight(rest)
	}
	return false
}

// maxRawTxHex bounds a broadcast: a standard transaction is at most 400k
// weight units, so at most 400k bytes — 800k hex characters.
const maxRawTxHex = 800000

// upstreamRequest is the request this envelope may make upstream, or the HTTP
// status and reason it is refused with.
func upstreamRequest(env envelope) (method, url, body string, status int, reason string) {
	switch env.Method {
	case "GET":
		if env.Body != "" {
			return "", "", "", 400, "a GET carries no body"
		}
		if allowedGet(env.Path) {
			if env.Path == feesPath {
				return "GET", esploraUpstream + feeEstimatesPath, "", 0, ""
			}
			return "GET", esploraUpstream + env.Path, "", 0, ""
		}
		return "", "", "", 403, "path not allowed"
	case "POST":
		if env.Path != "/tx" {
			return "", "", "", 403, "path not allowed"
		}
		tx := strings.TrimSpace(env.Body)
		if len(tx) < 2 || len(tx) > maxRawTxHex || len(tx)%2 != 0 || !isLowerHex(tx) {
			return "", "", "", 400, "not a raw transaction"
		}
		return "POST", esploraUpstream + "/tx", tx, 0, ""
	default:
		return "", "", "", 405, "method not allowed"
	}
}

// relayedHeaders are the upstream headers the SDK reads: the body's type, and
// how long a rate limit lasts.
func relayedHeaders(upstream map[string][]string) map[string]string {
	out := map[string]string{}
	for k, v := range upstream {
		if len(v) == 0 || v[0] == "" {
			continue
		}
		switch strings.ToLower(k) {
		case "content-type":
			out["Content-Type"] = v[0]
		case "retry-after":
			out["Retry-After"] = v[0]
		}
	}
	if _, ok := out["Content-Type"]; !ok {
		out["Content-Type"] = "text/plain"
	}
	return out
}

// answer is what the SDK is told for the upstream's response. The upstream's
// own answer is relayed as it is, except where relaying it would claim more
// than is known:
//   - no answer, or one whose body the host could not read: 502, which the SDK
//     reads as "outcome unknown" for a broadcast and a failed read otherwise;
//   - a broadcast answered 2xx without a txid: also 502. The transaction may
//     well be out, but a 200 with no txid would be taken as success with an
//     empty hash — nothing to track, nothing to show.
func answer(method string, resp oh.HTTPResponse) (int, map[string]string, []byte) {
	if resp.Status == 0 || resp.Error != "" {
		return 502, map[string]string{"Content-Type": "text/plain"}, []byte("upstream answer lost")
	}
	if method == "POST" && resp.Status >= 200 && resp.Status < 300 &&
		!isTxid(strings.TrimSpace(resp.Body)) {
		return 502, map[string]string{"Content-Type": "text/plain"}, []byte("broadcast answered without a txid")
	}
	return resp.Status, relayedHeaders(resp.Headers), []byte(resp.Body)
}

// ── Fee quote ──────────────────────────────────────────────────────────────
//
// The SDK asks `/v1/fees/recommended` — mempool.space's shape, whole sat/vB per
// tier — and sizes a send's fee from fastestFee / halfHourFee / hourFee alone,
// refusing anything that is not a positive integer or is over its MAX_FEE_RATE.
// Esplora has no such path; it serves `/fee-estimates`: sat/vB, fractional, per
// confirmation target in blocks (Bitcoin Core's estimatesmartfee). The quote is
// read off it the estimatesmartfee way — next block, half an hour (3 blocks), an
// hour (6) — not the way mempool.space builds its own (medians of projected
// blocks); usually that quotes a little higher (while the mempool fills fast
// it can trail them; rounding up and the limit below still hold):
//   - the three tiers a send spends: targets 1 / 3 / 6, each rounded UP to whole
//     sat/vB (a rate rounded down may never confirm), a faster one never cheaper
//     than a slower one — raised only among these three;
//   - economy (144) and minimum (1008), which the SDK never reads, are pulled
//     DOWN to at most the hour rate, so a slow target can never raise what a
//     send pays; one Esplora does not give is left out, never made up.
// A spent tier missing, or any rate that is not positive or is over the SDK's
// own limit, is no quote: 502, never a tier made up from its neighbours.

// spentTargets are the confirmation targets (blocks) of the tiers a send pays,
// fastest first.
var spentTargets = [3]string{"1", "3", "6"}

// maxFeeRate (sat/vB) is the SDK's MAX_FEE_RATE (root-core 0.200): a rate above
// it fails every send inside the SDK, so it is no quote — and not cached for
// every user.
const maxFeeRate = 1000

type recommendedFees struct {
	FastestFee  int64 `json:"fastestFee"`
	HalfHourFee int64 `json:"halfHourFee"`
	HourFee     int64 `json:"hourFee"`
	// Left out (0) when Esplora gives no estimate for the target.
	EconomyFee int64 `json:"economyFee,omitempty"`
	MinimumFee int64 `json:"minimumFee,omitempty"`
}

// validQuote: the tiers a send pays positive, within the SDK's limit and
// ordered, and the slower tiers, when there, never above the hour rate.
func validQuote(f recommendedFees) bool {
	if f.HourFee <= 0 || f.FastestFee > maxFeeRate ||
		f.FastestFee < f.HalfHourFee || f.HalfHourFee < f.HourFee {
		return false
	}
	ceiling := f.HourFee
	if f.EconomyFee != 0 {
		if f.EconomyFee < 0 || f.EconomyFee > f.HourFee {
			return false
		}
		ceiling = f.EconomyFee
	}
	return f.MinimumFee == 0 || f.MinimumFee > 0 && f.MinimumFee <= ceiling
}

// feeRate is a target's rate in whole sat/vB: present, and false when the
// answer's rate for it is broken.
func feeRate(est map[string]float64, target string) (rate int64, present, ok bool) {
	v, found := est[target]
	if !found {
		return 0, false, true
	}
	if !(v > 0) || v > maxFeeRate {
		return 0, true, false
	}
	return int64(math.Ceil(v)), true, true
}

// feesFromEstimates is the quote for an Esplora `/fee-estimates` body.
func feesFromEstimates(body string) (recommendedFees, bool) {
	var est map[string]float64
	if json.Unmarshal([]byte(body), &est) != nil {
		return recommendedFees{}, false
	}
	var spent [3]int64
	for i, target := range spentTargets {
		r, present, ok := feeRate(est, target)
		if !present || !ok {
			return recommendedFees{}, false
		}
		spent[i] = r
	}
	for i := len(spent) - 2; i >= 0; i-- {
		if spent[i] < spent[i+1] {
			spent[i] = spent[i+1]
		}
	}
	f := recommendedFees{FastestFee: spent[0], HalfHourFee: spent[1], HourFee: spent[2]}
	economy, present, ok := feeRate(est, "144")
	if !ok {
		return recommendedFees{}, false
	}
	if present {
		f.EconomyFee = min(economy, f.HourFee)
	}
	minimum, present, ok := feeRate(est, "1008")
	if !ok {
		return recommendedFees{}, false
	}
	if present {
		ceiling := f.HourFee
		if f.EconomyFee > 0 {
			ceiling = f.EconomyFee
		}
		f.MinimumFee = min(minimum, ceiling)
	}
	return f, true
}

// feeQuote turns Esplora's answer into the SDK's quote. Anything but a 200 is
// relayed as it is (a rate limit stays a rate limit).
func feeQuote(resp oh.HTTPResponse) oh.HTTPResponse {
	if resp.Status != 200 || resp.Error != "" {
		return resp
	}
	fees, ok := feesFromEstimates(resp.Body)
	if !ok {
		return oh.HTTPResponse{Status: 502, Headers: map[string][]string{"Content-Type": {"text/plain"}}, Body: "fee estimates incomplete"}
	}
	b, err := json.Marshal(fees)
	if err != nil {
		return oh.HTTPResponse{Status: 502, Headers: map[string][]string{"Content-Type": {"text/plain"}}, Body: "fee quote unencodable"}
	}
	return oh.HTTPResponse{Status: 200, Headers: map[string][]string{"Content-Type": {"application/json"}}, Body: string(b)}
}

// ── Gateway cache ──────────────────────────────────────────────────────────
//
// Only the answers that are the same for every user are cached: the genesis
// check, the tip height and the fee quote — the requests every device repeats.
// A 200 is kept only once it is the answer it claims to be, so an upstream
// error page served as 200 is never handed to every user.
//
// Per-address answers (stats, history, UTXOs) and transactions are NOT cached:
//   - after a broadcast the SDK refreshes the ledger by re-probing the very
//     addresses the scan just read; a cached pre-send answer would win as the
//     newest observation and show the balance from before the send;
//   - the cache never forgets (the host drops the TTL, and functions
//     cannot delete), so it would come to hold every address of every account.
//
// The expiry sits INSIDE the cached value, the way the price cache does it
// (oramahost/prices.go), bounded against a node whose clock runs ahead.

// mainnetGenesis is block 0's hash; the SDK checks the endpoint's network with it.
const mainnetGenesis = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"

// cacheTTLSeconds is how long a read's answer may be served from the cache; 0
// is never.
func cacheTTLSeconds(path string) int64 {
	switch path {
	case "/block-height/0":
		return 24 * 60 * 60
	case "/blocks/tip/height":
		return 10
	case feesPath:
		return 30
	}
	return 0
}

// cacheable: the body is what that path answers, not an error page sent as 200.
func cacheable(path string, body []byte) bool {
	text := strings.TrimSpace(string(body))
	switch path {
	case "/block-height/0":
		return text == mainnetGenesis
	case "/blocks/tip/height":
		return isHeight(text)
	case feesPath:
		var f recommendedFees
		return json.Unmarshal(body, &f) == nil && validQuote(f)
	}
	return false
}

// maxCacheClockSkewSeconds: how far ahead of us another node's clock may be when
// it wrote an entry (the price cache's bound, oramahost/prices.go).
const maxCacheClockSkewSeconds = 300

// cacheKey hashes the path, so a key never carries more than its hash even if a
// path with an address is ever made cacheable.
func cacheKey(path string) string {
	sum := sha256.Sum256([]byte(path))
	return "btc:" + hex.EncodeToString(sum[:])
}

type cachedAnswer struct {
	ContentType string `json:"ct"`
	Body        string `json:"body"`
	ExpiresAt   int64  `json:"exp"`
}

// fromCache is the cached answer, if the entry is one this read may use now.
func fromCache(raw string, nowUnix, ttl int64) (cachedAnswer, bool) {
	if raw == "" || ttl == 0 {
		return cachedAnswer{}, false
	}
	var c cachedAnswer
	if json.Unmarshal([]byte(raw), &c) != nil {
		return cachedAnswer{}, false
	}
	if c.ExpiresAt <= nowUnix || c.ExpiresAt > nowUnix+ttl+maxCacheClockSkewSeconds {
		return cachedAnswer{}, false
	}
	return c, true
}

// toCache is the entry to keep for a read's answer, or false when it is not
// kept: not a cacheable path, not a 200, or not the answer the path gives.
func toCache(path string, status int, headers map[string]string, body []byte, nowUnix, ttl int64) (string, bool) {
	if ttl == 0 || status != 200 || !cacheable(path, body) {
		return "", false
	}
	b, err := json.Marshal(cachedAnswer{ContentType: headers["Content-Type"], Body: string(body), ExpiresAt: nowUnix + ttl})
	if err != nil {
		return "", false
	}
	return string(b), true
}

// ── Blockstream Explorer API auth ──────────────────────────────────────────
//
// OAuth2 client credentials (namespace secrets BLOCKSTREAM_CLIENT_ID /
// BLOCKSTREAM_CLIENT_SECRET): a token from Blockstream's Keycloak, valid ~300 s,
// sent as a Bearer on every Esplora request. Kept in the gateway cache with its
// expiry inside the value (the host drops cache TTLs) and used until
// tokenSafetySeconds before it expires.

const (
	tokenEndpoint      = "https://login.blockstream.com/realms/blockstream-public/protocol/openid-connect/token"
	tokenCacheKey      = "btc:blockstream-token"
	tokenSafetySeconds = 30
)

type cachedToken struct {
	Token     string `json:"t"`
	ExpiresAt int64  `json:"exp"`
}

// tokenFromCache is the cached token, if one is still good for a request now.
func tokenFromCache(raw string, nowUnix int64) (string, bool) {
	if raw == "" {
		return "", false
	}
	var c cachedToken
	if json.Unmarshal([]byte(raw), &c) != nil || c.Token == "" {
		return "", false
	}
	// Not past its safety margin, and not dated beyond what a token's lifetime
	// plus clock skew allows.
	if c.ExpiresAt-tokenSafetySeconds <= nowUnix || c.ExpiresAt > nowUnix+maxTokenLifetimeSeconds+maxCacheClockSkewSeconds {
		return "", false
	}
	return c.Token, true
}

// tokenRequestBody is the client-credentials form.
func tokenRequestBody(clientID, clientSecret string) string {
	return url.Values{
		"client_id":     {clientID},
		"client_secret": {clientSecret},
		"grant_type":    {"client_credentials"},
		"scope":         {"openid"},
	}.Encode()
}

// maxTokenLifetimeSeconds bounds what a token is trusted for, whatever Keycloak
// says — tokenFromCache refuses an entry dated further out (past clock skew), so
// a longer one would never be served from the cache. Shorter only means an
// earlier refresh.
const maxTokenLifetimeSeconds = 3600

// parseTokenResponse reads Keycloak's answer: the token and when it expires.
func parseTokenResponse(status int, body string, nowUnix int64) (cachedToken, bool) {
	if status != 200 {
		return cachedToken{}, false
	}
	var r struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if json.Unmarshal([]byte(body), &r) != nil || r.AccessToken == "" || r.ExpiresIn <= tokenSafetySeconds {
		return cachedToken{}, false
	}
	if r.ExpiresIn > maxTokenLifetimeSeconds {
		r.ExpiresIn = maxTokenLifetimeSeconds
	}
	return cachedToken{Token: r.AccessToken, ExpiresAt: nowUnix + r.ExpiresIn}, true
}

// host is what the upstream path needs from the gateway, passed in so the
// token refresh and the retry are tested without one.
type host struct {
	fetch    func(method, url string, headers map[string]string, body string) oh.HTTPResponse
	cacheGet func(key string) string
	cacheSet func(key, value string, ttlSeconds uint32) bool
	secret   func(name string) string
	logError func(msg string)
	// spend charges one request that goes upstream to the caller's Esplora
	// budget (oh.RawRelayBudgetSpent): pass, or the answer to give.
	spend func() (status int, body string, pass bool)
}

// gatewayFor is the gateway's host for `userID`, the caller charged.
func gatewayFor(userID string) host {
	return host{oh.HTTPFetch, oh.CacheGet, oh.CacheSet, oh.GetSecret, oh.LogError,
		func() (int, string, bool) { return oh.RawRelayBudgetSpent(userID, oh.RelayEsplora, 1) }}
}

// bearerToken is a usable token: the cached one, or a fresh one when `fresh`
// or when there is none. "" when there is none to be had — and the log says
// which of the reasons it was (never the secret, never a path).
func (h host) bearerToken(nowUnix int64, fresh bool) string {
	if !fresh {
		if t, ok := tokenFromCache(h.cacheGet(tokenCacheKey), nowUnix); ok {
			return t
		}
	}
	id, secret := h.secret("BLOCKSTREAM_CLIENT_ID"), h.secret("BLOCKSTREAM_CLIENT_SECRET")
	if id == "" || secret == "" {
		h.logError("blockstream token: BLOCKSTREAM_CLIENT_ID or BLOCKSTREAM_CLIENT_SECRET unreadable")
		return ""
	}
	resp := h.fetch("POST", tokenEndpoint,
		map[string]string{"Content-Type": "application/x-www-form-urlencoded"},
		tokenRequestBody(id, secret))
	if resp.Status == 0 {
		h.logError("blockstream token: token endpoint unreachable")
		return ""
	}
	if resp.Error != "" {
		h.logError("blockstream token: token endpoint answered " + strconv.Itoa(resp.Status) + ", its body unreadable")
		return ""
	}
	tok, ok := parseTokenResponse(resp.Status, resp.Body, nowUnix)
	if !ok {
		h.logError("blockstream token: token endpoint answered " + strconv.Itoa(resp.Status) + " without a usable token")
		return ""
	}
	if b, err := json.Marshal(tok); err == nil {
		h.cacheSet(tokenCacheKey, string(b), uint32(tok.ExpiresAt-nowUnix))
	}
	return tok.Token
}

// fetchUpstream makes the request with the Blockstream token. A 401 means the
// token went stale early: one fresh token, one more try — safe for a broadcast
// too, since a 401 is refused before the request is processed. false: no token
// to send it with — nothing was processed upstream.
func (h host) fetchUpstream(method, target string, headers map[string]string, body string, nowUnix int64) (oh.HTTPResponse, bool) {
	// The token goes to Blockstream and nowhere else. Every target is built by
	// upstreamRequest from esploraUpstream; one that is not is refused unsent.
	if !strings.HasPrefix(target, esploraUpstream+"/") {
		h.logError("blockstream: refused to send the token outside " + esploraUpstream)
		return oh.HTTPResponse{Status: 403, Headers: map[string][]string{"Content-Type": {"text/plain"}}, Body: "target not allowed"}, true
	}
	for attempt := 0; attempt < 2; attempt++ {
		token := h.bearerToken(nowUnix, attempt == 1)
		if token == "" {
			return oh.HTTPResponse{}, false
		}
		hd := map[string]string{"Authorization": "Bearer " + token}
		for k, v := range headers {
			hd[k] = v
		}
		resp := h.fetch(method, target, hd, body)
		if resp.Status != 401 {
			return resp, true
		}
	}
	h.logError("blockstream: a fresh token was refused too")
	return oh.HTTPResponse{Status: 401, Body: "upstream refused the credentials"}, true
}

// hostError is the host's fetch error fit for the log: "no answer from the
// host" when there is none, else the error with every quoted part dropped. A
// transport error is Go's url.Error, `Get "<url>": <cause>`, and the URL
// carries the request's path — the user's addresses.
func hostError(e string) string {
	if e == "" {
		return "no answer from the host"
	}
	var b strings.Builder
	quoted, escaped := false, false
	for _, r := range e {
		switch {
		case quoted && escaped:
			// %q writes a quote inside the URL as \" — it does not close it.
			escaped = false
		case quoted && r == '\\':
			escaped = true
		case r == '"':
			if !quoted {
				b.WriteString(`"…"`)
			}
			quoted = !quoted
		case !quoted:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// response is what the SDK is answered.
type response struct {
	status  int
	headers map[string]string
	body    []byte
}

func refusal(status int, reason string) response {
	return response{status, map[string]string{"Content-Type": "text/plain"}, []byte(reason)}
}

// serve answers one envelope.
func (h host) serve(raw []byte, nowUnix int64) response {
	if len(raw) == 0 {
		return refusal(400, "missing request body")
	}
	var env envelope
	if json.Unmarshal(raw, &env) != nil {
		return refusal(400, "invalid request envelope")
	}
	method, target, body, status, reason := upstreamRequest(env)
	if status != 0 {
		return refusal(status, reason)
	}
	var headers map[string]string
	if method == "POST" {
		headers = map[string]string{"Content-Type": "text/plain"}
	}
	ttl := int64(0)
	if method == "GET" {
		ttl = cacheTTLSeconds(env.Path)
	}
	if ttl > 0 {
		if c, ok := fromCache(h.cacheGet(cacheKey(env.Path)), nowUnix, ttl); ok {
			return response{200, map[string]string{"Content-Type": c.ContentType}, []byte(c.Body)}
		}
	}
	// A namespace without the Blockstream credentials is not configured for the
	// Bitcoin wallet: said by name before anything is charged or sent
	// (NAMESPACE_MISCONFIGURED, the missing secret), with the one status every
	// proxy gives it (oh.MisconfiguredStatus, a 403: below 500, so a broadcast
	// reads "not sent", never "unknown").
	if oh.BlockstreamCredentialsMissing(h.secret) {
		status, body := oh.RawMisconfigured(oh.ReasonBlockstreamCredentialsMissing)
		return response{status, map[string]string{"Content-Type": "application/json"}, []byte(body)}
	}
	// Only a request that reaches the upstream key is charged: one checked, and
	// not answered from the cache.
	if status, refusal, pass := h.spend(); !pass {
		return response{status, map[string]string{"Content-Type": "application/json"}, []byte(refusal)}
	}
	resp, authorized := h.fetchUpstream(method, target, headers, body, nowUnix)
	if !authorized {
		// No token: nothing was processed upstream (it never left, or a stale
		// token was refused). A 401 says so — refused, nothing happened — which
		// a broadcast reads as "not sent", never "unknown".
		return refusal(401, "upstream credentials unavailable")
	}
	if resp.Status == 0 || resp.Error != "" {
		// "No answer" and "an answer we could not read" are different facts, and
		// both are a 502 to the SDK: the log says which, with the upstream status
		// and the host's error — never the path, which carries addresses.
		h.logError("blockstream: answer lost (" + method + ", upstream status " +
			strconv.Itoa(resp.Status) + "): " + hostError(resp.Error))
	}
	if env.Path == feesPath {
		resp = feeQuote(resp)
	}
	status, relayed, out := answer(method, resp)
	if entry, ok := toCache(env.Path, status, relayed, out, nowUnix, ttl); ok {
		h.cacheSet(cacheKey(env.Path), entry, uint32(ttl))
	}
	return response{status, relayed, out}
}

func main() {
	userID, status, body, pass := oh.RawWalletCaller("bitcoin")
	if !pass {
		oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"}, []byte(body))
		return
	}
	raw, err := io.ReadAll(os.Stdin)
	r := refusal(400, "unreadable request body")
	if err == nil {
		r = gatewayFor(userID).serve(raw, oh.NowMillis()/1000)
	}
	oh.SetHTTPResponse(r.status, r.headers, r.body)
}
