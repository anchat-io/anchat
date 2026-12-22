// Package oramahost provides ergonomic Go wrappers around Orama's WASM host
// functions. It is designed for serverless functions compiled with TinyGo
// (target=wasi) and deployed to Orama Network.
//
// Source of truth for the WASM ABI: core/pkg/serverless/engine.go in the
// Orama Network's repository (https://orama.network). Host functions are exposed under the "orama"
// module and use raw (ptr,len) uint32 pairs for byte-slice arguments.
//
// Usage:
//
//	package main
//
//	import (
//		"encoding/json"
//		"io"
//		"os"
//
//		oh "anchat/serverless/oramahost"
//	)
//
//	func main() {
//		input, _ := io.ReadAll(os.Stdin)
//		oh.LogInfo("processing event")
//		_ = oh.PubSubPublish("topic:foo", input)
//		out, _ := json.Marshal(map[string]string{"status": "ok"})
//		os.Stdout.Write(out)
//	}
package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"unsafe"
)

// =============================================================================
// Raw WASM imports — match engine.go signatures exactly
// =============================================================================

// get_caller_jwt_subject — returns the JWT `sub` claim explicitly, NOT
// eclipsed by the namespace identifier when an X-API-Key is also present.
// Required for signup-time auth checks where CallerUserID() returns "" and
// GetCallerWallet() returns the namespace name. Added in orama gateway
// 0.122.2.
//

// db_execute_v2 — like db_execute but returns a JSON envelope:
//
//	{ "rows_affected": N, "error": "<msg>" } (error empty on success).
//
// db_execute returned only uint32 rows-affected, collapsing SQL errors into
// "0 rows affected" with no way to distinguish from a legit empty UPDATE.
// Added in orama gateway 0.122.2.
//

// db_query_v2 — like db_query but returns a JSON envelope with rows + error.
//

// The gateway exposes cache_set as (keyPtr,keyLen,valPtr,valLen i32, ttl i64) ->
// void. The previous decl (ttl i32, returns i32) never failed because no
// function had called CacheSet — the first real caller (token-price cache)
// tripped the wasm import signature check at instantiation
// ("i32i32i32i32i32_i32 != i32i32i32i32i64_v").
//

// push_send_v2 — like push_send but returns a JSON envelope with per-device
// results so callers can detect APNs HTTP failures (Unregistered/BadDeviceToken/
// DeviceTokenNotForTopic), auto-clean stale tokens, and log Apple's reason
// for every non-success. push_send returned only 0/1, collapsing every kind
// of failure into "0 = not delivered" with zero diagnostic visibility.
// Added in orama gateway.
//

// function_invoke_async — fire-and-forget handler dispatch.
// The gateway dispatches `name` CONCURRENTLY and returns immediately
// (1 = accepted, 0 = backpressure) instead of blocking the caller for the
// handler's full runtime. The dispatched handler inherits the caller identity
// INCLUDING the serving WS client id, and is expected to ws_send its OWN
// reply. Used by the rpc-router to stop head-of-line-blocking the per-conn
// wazero instance behind a ~6s handler.
//

// turn_credentials — exposes the per-namespace TURN credential minting
// (same provenance as the gateway's `/v1/webrtc/turn/credentials` HTTP
// endpoint) from inside a serverless function. Use this instead of an
// HTTP round-trip when the caller is already running serverless logic
// (e.g. a `turn.credentials` RPC handler), so auth, telemetry, and
// retry behave like every other host fn (`db_*`, `pubsub_*`, `push_send_*`).
// Added in orama gateway.
//

// =============================================================================
// Internal pointer helpers (TinyGo-safe)
// =============================================================================

// strPtr returns a pointer to the first byte of s. Safe for empty strings:
// returns nil and the caller passes len=0.
func strPtr(s string) *byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.StringData(s)
}

// bytePtr returns a pointer to the first byte of b. Safe for nil/empty.
func bytePtr(b []byte) *byte {
	if len(b) == 0 {
		return nil
	}
	return unsafe.SliceData(b)
}

// =============================================================================
// Context
// =============================================================================

// GetCallerWallet returns the wallet address of the JWT subject (empty when
// the function was not invoked with an authenticated session).
//
// CAUTION: when both X-API-Key and Bearer JWT are present, this returns the
// namespace identifier (from the API key), NOT the JWT subject. Use
// GetCallerJwtSubject() instead for signup-time auth where the JWT identity
// is what you want.
func GetCallerWallet() string { return readGuestBuffer(rawGetCallerWallet()) }

// GetCallerJwtSubject returns the JWT `sub` claim verbatim, regardless of
// whether an X-API-Key is also attached. Use this when you need to bind a
// caller's signed identity to a payload (e.g. user-create checking that
// req.WalletAddress matches the wallet that signed the auth challenge).
// Returns "" when there's no JWT (API-key-only callers).
func GetCallerJwtSubject() string { return readGuestBuffer(rawGetCallerJwtSubject()) }

// GetRequestID returns the unique invocation ID assigned by the gateway.
func GetRequestID() string { return readGuestBuffer(rawGetRequestID()) }

// GetEnv reads an environment variable declared in function.yaml.
func GetEnv(key string) string {
	return readGuestBuffer(rawGetEnv(strPtr(key), uint32(len(key))))
}

// GetSecret reads a decrypted secret from the namespace's secret store.
func GetSecret(name string) string {
	return readGuestBuffer(rawGetSecret(strPtr(name), uint32(len(name))))
}

// =============================================================================
// Database (RQLite)
// =============================================================================

// DBQuery runs a SELECT statement. args is JSON-marshalled; pass nil/empty
// when the query has no parameters. Result is the JSON array of row objects
// returned by the host (empty string on host failure).
func DBQuery(query string, args []interface{}) string {
	var argsBytes []byte
	if len(args) > 0 {
		argsBytes, _ = json.Marshal(args)
	}
	return readGuestBuffer(rawDBQuery(
		strPtr(query), uint32(len(query)),
		bytePtr(argsBytes), uint32(len(argsBytes)),
	))
}

// DBQueryInto runs a SELECT and unmarshals results into out (must be a pointer
// to a slice). Returns false when the host call failed or the response was empty.
func DBQueryInto(query string, args []interface{}, out interface{}) bool {
	raw := DBQuery(query, args)
	if raw == "" {
		return false
	}
	return json.Unmarshal([]byte(raw), out) == nil
}

// DBExecute runs INSERT/UPDATE/DELETE. Returns rows affected.
//
// LEGACY: this wrapper collapses SQL errors into 0-rows-affected, so a
// failing CREATE TABLE looks identical to a no-op UPDATE. Prefer
// DBExecuteV2 for new code that needs to detect SQL errors.
func DBExecute(query string, args []interface{}) uint32 {
	var argsBytes []byte
	if len(args) > 0 {
		argsBytes, _ = json.Marshal(args)
	}
	return rawDBExecute(
		strPtr(query), uint32(len(query)),
		bytePtr(argsBytes), uint32(len(argsBytes)),
	)
}

// DBExecuteV2 runs INSERT/UPDATE/DELETE and returns (rowsAffected, error).
// Surfaces real SQL errors (missing tables, constraint violations, etc.)
// instead of silently swallowing them like the legacy DBExecute.
//
// Backed by `db_execute_v2` in orama gateway 0.122.2+.
func DBExecuteV2(query string, args []interface{}) (int64, error) {
	var argsBytes []byte
	if len(args) > 0 {
		argsBytes, _ = json.Marshal(args)
	}
	raw := readGuestBuffer(rawDBExecuteV2(
		strPtr(query), uint32(len(query)),
		bytePtr(argsBytes), uint32(len(argsBytes)),
	))
	if raw == "" {
		return 0, emptyEnvelope("db_execute_v2")
	}
	var env struct {
		RowsAffected int64  `json:"rows_affected"`
		Error        string `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return 0, &DBError{Op: "db_execute_v2", Code: DBCodeMalformedEnvelope, Message: err.Error()}
	}
	if env.Error != "" {
		// INTERNAL, not STATEMENT_FAILED, and the distinction is deliberate.
		// The unbatched envelope carries no `code` (the batched ones gained one
		// in gateway 0.122.103), so a constraint violation and a
		// lost leader arrive here as the same opaque string. A SHARED HELPER
		// MUST NOT GUESS: everything that calls this would inherit the guess,
		// and getting it wrong in the deterministic direction drops writes.
		// INTERNAL is retryable, which preserves the existing behaviour and
		// never discards a write we cannot prove is doomed.
		//
		// This is NOT a rule against message matching everywhere. A narrow
		// positive needle at a CALL SITE, whose miss falls through to this
		// safe default, is legitimate. What was removed from hostFailure() is
		// different: there, message presence decided WHICH branch ran, so a
		// false positive disabled the correct path. Fail-safe versus
		// fail-dangerous.
		//
		// Asking orama for a code here (and a structured constraint-violation
		// code, so those guards can stop matching text) is the real fix.
		return env.RowsAffected, unclassifiedFailure("db_execute_v2", env.Error)
	}
	return env.RowsAffected, nil
}

// DBQueryV2 runs a SELECT and returns the JSON rows array + an error. Like
// DBQueryInto but surfaces real SQL errors instead of returning false.
func DBQueryV2(query string, args []interface{}, out interface{}) error {
	var argsBytes []byte
	if len(args) > 0 {
		argsBytes, _ = json.Marshal(args)
	}
	raw := readGuestBuffer(rawDBQueryV2(
		strPtr(query), uint32(len(query)),
		bytePtr(argsBytes), uint32(len(argsBytes)),
	))
	if raw == "" {
		return emptyEnvelope("db_query_v2")
	}
	var env struct {
		Rows  json.RawMessage `json:"rows"`
		Error string          `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return &DBError{Op: "db_query_v2", Code: DBCodeMalformedEnvelope, Message: err.Error()}
	}
	if env.Error != "" {
		// Same reasoning as DBExecuteV2: no code on the wire, so no guess.
		return unclassifiedFailure("db_query_v2", env.Error)
	}
	if len(env.Rows) == 0 || string(env.Rows) == "null" {
		return nil
	}
	if err := json.Unmarshal(env.Rows, out); err != nil {
		// The host answered correctly and we could not read it — a mismatch
		// between the SELECT and the destination type. Our bug, and identical
		// on every retry.
		return &DBError{Op: "db_query_v2", Code: DBCodeInvalidArgument, Message: "decode rows: " + err.Error()}
	}
	return nil
}

// =============================================================================
// Cache (Olric)
// =============================================================================

// CacheGet returns the cached string for key, or "" on miss.
func CacheGet(key string) string {
	return readGuestBuffer(rawCacheGet(strPtr(key), uint32(len(key))))
}

// CacheSet stores value under key with the given TTL in seconds. The host call
// returns nothing (fire-and-forget), so this always reports true.
func CacheSet(key, value string, ttlSeconds uint32) bool {
	rawCacheSet(
		strPtr(key), uint32(len(key)),
		strPtr(value), uint32(len(value)),
		uint64(ttlSeconds),
	)
	return true
}

// CacheIncr atomically increments the counter at key by 1 and returns the new
// value. Initializes to 0 on first use.
func CacheIncr(key string) uint64 {
	return rawCacheIncr(strPtr(key), uint32(len(key)))
}

// CacheIncrBy atomically increments by delta.
func CacheIncrBy(key string, delta uint64) uint64 {
	return rawCacheIncrBy(strPtr(key), uint32(len(key)), delta)
}

// =============================================================================
// HTTP
// =============================================================================

// HTTPResponse mirrors the host-side response envelope.
type HTTPResponse struct {
	Status int `json:"status"`
	// Headers as the host sends them: every value of each header (Go's
	// http.Header). Decoding them as single strings silently kept the names
	// and dropped every value.
	Headers map[string][]string `json:"headers"`
	Body    string              `json:"body"`
	// Error is set when the request failed: with Status 0 for a transport
	// error (Go's url.Error, which quotes the URL), or with the upstream's
	// Status when the host got an answer but could not read its body. Body is
	// then empty.
	Error string `json:"error"`
}

// HTTPFetch performs an outbound HTTP request. headers is JSON-marshalled
// (pass nil for none). body may be empty. Returns the parsed HTTPResponse;
// an empty response (Status=0) signals a host-side failure.
func HTTPFetch(method, url string, headers map[string]string, body string) HTTPResponse {
	var headersBytes []byte
	if len(headers) > 0 {
		headersBytes, _ = json.Marshal(headers)
	}
	raw := readGuestBuffer(rawHTTPFetch(
		strPtr(method), uint32(len(method)),
		strPtr(url), uint32(len(url)),
		bytePtr(headersBytes), uint32(len(headersBytes)),
		strPtr(body), uint32(len(body)),
	))
	if raw == "" {
		return HTTPResponse{}
	}
	var resp HTTPResponse
	_ = json.Unmarshal([]byte(raw), &resp)
	return resp
}

// AnyoneFetch performs an outbound HTTP request routed through the ANyONe
// protocol's SOCKS5 proxy on the gateway. The third party sees an ANyONe
// exit IP, not the gateway's IP.
//
// Same signature + envelope as HTTPFetch (gateway shares the response shape
// internally), so a caller can swap http_fetch ↔ anyone_fetch without
// touching response parsing.
//
// Privacy guarantee: NO silent fallback to direct.
//   - If ANyONe routing is unavailable on the serving gateway node
//     (operator disabled, daemon not bootstrapped), the envelope returns
//     `{status:0, proxy:"anyone", error:"..."}` — never a silent direct
//     send. Tested gateway-side.
//   - If the SOCKS5 dial fails (Anyone configured but :9050 refuses),
//     surfaces as `{status:0}` with an error field.
//   - Loopback / RFC-1918 / link-local targets dial direct by design
//     (can't proxy internal infra through an exit node). Irrelevant for
//     our use case (public Helius/Alchemy endpoints).
//
// Operational dependency: the gateway node serving the invocation must
// have the ANyONe client running + bootstrapped. Spot-check via gateway
// monitor before flipping production traffic.
func AnyoneFetch(method, url string, headers map[string]string, body string) HTTPResponse {
	var headersBytes []byte
	if len(headers) > 0 {
		headersBytes, _ = json.Marshal(headers)
	}
	raw := readGuestBuffer(rawAnyoneFetch(
		strPtr(method), uint32(len(method)),
		strPtr(url), uint32(len(url)),
		bytePtr(headersBytes), uint32(len(headersBytes)),
		strPtr(body), uint32(len(body)),
	))
	if raw == "" {
		return HTTPResponse{}
	}
	var resp HTTPResponse
	_ = json.Unmarshal([]byte(raw), &resp)
	return resp
}

// SetHTTPResponse emits a verbatim HTTP status/headers/body instead of the
// JSON/Ack-wrapped default output. Only effective when the function declares
// `raw_http_response: true` in function.yaml; otherwise the
// host call is a no-op. Used by the wallet-SDK RPC proxy so @solana/web3.js
// sees a real JSON-RPC endpoint (raw body, no Ack envelope).
//
// Returns false when the host rejected it (not raw mode, status out of
// [100,599], or oversized headers/body — caps: ≤64 headers, ≤8 MiB body).
func SetHTTPResponse(status int, headers map[string]string, body []byte) bool {
	var headersBytes []byte
	if len(headers) > 0 {
		headersBytes, _ = json.Marshal(headers)
	}
	return rawSetHTTPResponse(
		uint32(status),
		bytePtr(headersBytes), uint32(len(headersBytes)),
		bytePtr(body), uint32(len(body)),
	) == 1
}

// =============================================================================
// PubSub
// =============================================================================

// WHAT ONE INVOCATION MAY PUBLISH (the host's bounds, Orama 0.3.13
// core/pkg/serverless/hostfunctions/pubsub.go and core/pkg/pubsub/publish.go).
// The host counts every message an invocation publishes, one by one or in a
// batch, and refuses every publish past HostMaxPublishesPerInvocation for the
// rest of it; a batch holds at most HostMaxPublishBatch. A wake the host
// refused is lost, its owed row already claimed — so whatever owes many wakes
// (a public group of 1024 members owes 1026 for one message: every member's
// feed, the conversation, the push trigger) sends what the budget holds and
// leaves the rest owed (DrainOwedUpTo), never past it.
const (
	HostMaxPublishesPerInvocation = 1000
	HostMaxPublishBatch           = 100
)

// publishesMade is what this invocation has published, as the host counts it.
// A command-mode function is one process an invocation; rpc-router (reactor
// mode, counted per frame by the host) publishes no owed wake and never reads
// it.
var publishesMade int

// PublishesLeft is what this invocation may still publish.
func PublishesLeft() int { return HostMaxPublishesPerInvocation - publishesMade }

// PubSubPublish publishes data to a topic. Returns true on success.
func PubSubPublish(topic string, data []byte) bool {
	publishesMade++
	return rawPubSubPublish(
		strPtr(topic), uint32(len(topic)),
		bytePtr(data), uint32(len(data)),
	) == 1
}

// PubSubPublishJSON marshals v to JSON and publishes it.
func PubSubPublishJSON(topic string, v interface{}) bool {
	data, err := json.Marshal(v)
	if err != nil {
		return false
	}
	return PubSubPublish(topic, data)
}

// =============================================================================
// PubSub batch publish
// =============================================================================

// TopicMessage is one entry in a batch publish.
type TopicMessage struct {
	Topic string
	Data  []byte
}

// pubsubBatchEntry is the JSON shape pubsub_publish_batch expects.
type pubsubBatchEntry struct {
	Topic   string `json:"topic"`
	DataB64 string `json:"data_base64"`
}

// PubSubPublishBatch publishes `messages` in host batches of at most
// HostMaxPublishBatch (the host refuses a larger one whole). The host returns
// success/error for each batch; per-message delivery is async and not
// surfaced. Returns true when every batch succeeded.
func PubSubPublishBatch(messages []TopicMessage) bool {
	ok := true
	for at := 0; at < len(messages); at += HostMaxPublishBatch {
		end := at + HostMaxPublishBatch
		if end > len(messages) {
			end = len(messages)
		}
		if !publishBatch(messages[at:end]) {
			ok = false
		}
	}
	return ok
}

func publishBatch(messages []TopicMessage) bool {
	publishesMade += len(messages)
	entries := make([]pubsubBatchEntry, len(messages))
	for i, m := range messages {
		entries[i] = pubsubBatchEntry{
			Topic:   m.Topic,
			DataB64: base64.StdEncoding.EncodeToString(m.Data),
		}
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		return false
	}
	return rawPubSubPublishBatch(bytePtr(encoded), uint32(len(encoded))) == 1
}

// PubSubPublishSame is a convenience wrapper that publishes the SAME payload
// to N different topics in a single batch call.
func PubSubPublishSame(topics []string, data []byte) bool {
	if len(topics) == 0 {
		return true
	}
	msgs := make([]TopicMessage, len(topics))
	for i, t := range topics {
		msgs[i] = TopicMessage{Topic: t, Data: data}
	}
	return PubSubPublishBatch(msgs)
}

// =============================================================================
// Push notifications
// =============================================================================

// PushPriority maps to push.PushMessage priority field on the host.
type PushPriority string

const (
	PushPriorityHigh   PushPriority = "high"
	PushPriorityNormal PushPriority = "normal"
)

// PushMessage is the JSON args shape push_send_v2 expects. Only Wake builds one
// (pushwake.go); a spec holds every other function to that.
type PushMessage struct {
	Title    string                 `json:"title,omitempty"`
	Body     string                 `json:"body,omitempty"`
	Channel  string                 `json:"channel,omitempty"`
	Priority PushPriority           `json:"priority,omitempty"`
	Sound    string                 `json:"sound,omitempty"`
	Data     map[string]interface{} `json:"data,omitempty"`

	// TargetProvider is an opt-in dispatcher filter (gateway
	// 0.122.30+). When set, the dispatcher skips devices whose stored
	// `provider` does not match — e.g. `"apns_voip"` sends ONLY to PushKit
	// devices (CallKit ring), `"apns"` sends ONLY to alert devices. When
	// omitted (default), the dispatcher fans out to every device the user
	// has registered.
	//
	// Required for the CallKit-on-text-message bug class: a user with both
	// an `apns` and `apns_voip` device receives a chat-shaped payload on
	// BOTH unless the message handler explicitly targets `"apns"`. Same
	// reasoning in reverse for call dispatch.
	TargetProvider string `json:"target_provider,omitempty"`

	// ExcludeProvider is the inverse of TargetProvider — fan to every device
	// EXCEPT those whose stored `provider` matches (gateway
	// 0.122.33+). When both fields are set the gateway honors TargetProvider
	// and ignores ExcludeProvider (target wins; documented behavior).
	//
	// Canonical use: ExcludeProvider:"apns_voip" sends the chat/badge/system
	// payload to every alert device the user has registered (apns, ntfy, fcm,
	// ...) while skipping the CallKit PushKit device. Collapses the explicit
	// provider allow-list loop that message-push-handler/cursor-badge-sync
	// once used into one host call.
	ExcludeProvider string `json:"exclude_provider,omitempty"`

	// MessageID is the collapse identifier the host function accepts as
	// `message_id`. The FCM provider sends it as the message's
	// `collapse_key`: of the wakes still waiting for a phone that is off or
	// asleep, a later one with the same key replaces the earlier. Only the FCM
	// leg sets it (pushwake.go, collapseKey): on APNs the same field would
	// become `apns-collapse-id` and replace a banner already shown. Omitted
	// when empty.
	MessageID string `json:"message_id,omitempty"`
	// DataEnvelope asks the APNs alert path to carry Data a second time, as an
	// object under the top-level "body" key (0.4.1+). Since
	// that release Data travels as top-level custom keys, Apple's format, and
	// expo-notifications on iOS reads a remote push's `content.data` from
	// userInfo["body"] only: without the envelope a tap found no type and no
	// conversation and went nowhere, and the notification extension, which
	// reads the wake from the same key, composed nothing.
	// Set on every APNs alert leg (pushwake.go); omitted when false.
	DataEnvelope bool `json:"data_envelope,omitempty"`
}

// PushDeviceResult is one row of a push send's per-device results
// (push_send_topic answers the envelope push_send_v2 did; no function calls
// push_send_v2 any more).
type PushDeviceResult struct {
	DeviceID     string `json:"device_id"`
	Provider     string `json:"provider"`
	Success      bool   `json:"success"`
	HTTPStatus   int    `json:"http_status,omitempty"`
	Reason       string `json:"reason,omitempty"`
	Message      string `json:"message,omitempty"`
	Unregistered bool   `json:"unregistered,omitempty"`
}

// PushSendResult is the JSON envelope push_send_topic returns. `Ok` is the
// aggregate "at least one device delivered" flag. `Results` carries per-device
// outcomes (one row: a topic is one token).
type PushSendResult struct {
	Ok               bool               `json:"ok"`
	DevicesAttempted int                `json:"devices_attempted"`
	DevicesSucceeded int                `json:"devices_succeeded"`
	Results          []PushDeviceResult `json:"results"`
}

// =============================================================================
// TURN credentials (WebRTC)
// =============================================================================

// TURNCredentialsResult is the JSON envelope returned by `turn_credentials`.
//
// `Configured` is the explicit "TURN is set up for this namespace" flag:
//   - true → Username/Password/TTL/URIs are populated for client use
//   - false → namespace has no `turn_secret`; the host returns an empty
//     envelope (`{"configured":false,"namespace":"<ns>"}`) rather than a Go
//     error so callers stay portable across deployments (matches the
//     silent-noop pattern used by PushSendV2).
//
// `Namespace` is the namespace that minted (or would have minted) the
// credentials, derived from the invocation context on the host. Cannot be
// spoofed by the caller.
//
// `Username` is `<unix-ts>:<namespace>` (TURN long-term auth format with
// expiry encoded as the first colon-separated segment). `Password` is the
// matching HMAC. `TTL` is the validity window in seconds (default 600 =
// 10 min — clients should refetch on TTL expiry or call setup).
//
// `URIs` carries the full ICE-server list:
//   - `turn:<host>:3478?transport=udp` — primary path
//   - `turn:<host>:3478?transport=tcp` — TCP fallback for UDP-blocked networks
//   - `turns:<host>:5349` — TLS-over-5349
//   - `turns:<stealth-cdn-host>:443` — stealth TURN, only when namespace has
//     `StealthCDNDomain` configured (TLS-over-:443 via SNI router,
//     indistinguishable from HTTPS to DPI)
type TURNCredentialsResult struct {
	Configured bool     `json:"configured"`
	Namespace  string   `json:"namespace"`
	Username   string   `json:"username,omitempty"`
	Password   string   `json:"password,omitempty"`
	TTL        int      `json:"ttl,omitempty"`
	URIs       []string `json:"uris,omitempty"`
	// Remaining is what the calling capability may still take, set only when turn_credentials ran in the invocation a
	// capability socket opened (the router's own, on a TURN-cap socket); nil
	// otherwise. A credential minted with no count was minted under a fixed
	// subject (never handed out).
	Remaining *int `json:"remaining,omitempty"`
}

// TURNCredentials returns per-namespace TURN auth + ICE-server URIs for
// configuring an RTCPeerConnection from inside a serverless function.
// Use this in a `turn.credentials` RPC handler to deliver TURN credentials
// to clients over the persistent WS instead of the legacy HTTP path.
//
// Auth model: the namespace is derived from the invocation context on the
// host — the caller cannot spoof. The returned credentials are valid for
// `Result.TTL` seconds (typically 600 = 10 min).
//
// Returns Go error only on transport-level failure (empty buffer, malformed
// JSON). When TURN is not configured for the namespace, returns
// `{Configured: false, Namespace: "<ns>"}` and a nil error — handlers
// should surface that to clients as a typed "TURN not configured" reason
// rather than treating it as a failure.
//
// Backed by `turn_credentials`.
func TURNCredentials() (TURNCredentialsResult, error) {
	var result TURNCredentialsResult
	raw := readGuestBuffer(rawTurnCredentials())
	if raw == "" {
		return result, fmt.Errorf("turn_credentials: host call returned empty buffer")
	}
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		return result, fmt.Errorf("turn_credentials: malformed envelope: %w", err)
	}
	return result, nil
}

// =============================================================================
// Function-to-function dispatch
// =============================================================================

// FunctionInvoke synchronously runs another function in the same namespace
// and returns its raw output bytes. The invoked function inherits the
// caller's authenticated identity (wallet, JWT claims, WS client ID) so
// auth checks behave as if the original caller invoked it directly.
//
// Use this from a router/dispatcher (e.g. the rpc-router persistent
// function) to forward client RPCs to per-op handlers without an HTTP
// round-trip through the gateway.
//
// Returns nil + a host error message via LogError on failure (the function
// host returns 0 from the WASM call). Callers should treat empty output
// as "invocation failed" and respond with rpc_error.
func FunctionInvoke(name string, payload []byte) []byte {
	if name == "" {
		return nil
	}
	packed := rawFunctionInvoke(
		strPtr(name), uint32(len(name)),
		bytePtr(payload), uint32(len(payload)),
	)
	if packed == 0 {
		return nil
	}
	return []byte(readGuestBuffer(packed))
}

// FunctionInvokeAsync dispatches `name` concurrently and returns immediately. Returns true if the gateway accepted the dispatch, false on
// backpressure (the caller should fall back to synchronous FunctionInvoke or
// surface a retryable error). The dispatched handler inherits the serving WS
// client id and MUST send its own reply via ReplyWS / ReplyWSError keyed to
// the original client request id (thread it through `payload`, e.g. a reserved
// `__reply_id` field — GetRequestID() is the gateway invocation id, NOT the
// client's frame id that the client matches replies on).
func FunctionInvokeAsync(name string, payload []byte) bool {
	if name == "" {
		return false
	}
	return rawFunctionInvokeAsync(
		strPtr(name), uint32(len(name)),
		bytePtr(payload), uint32(len(payload)),
	) == 1
}

// InvokeFailure is why the invocation's last FunctionInvoke or
// FunctionInvokeAsync failed, as the gateway's function_invoke_last_error
// names it. Code is one of the host's: AUTH_FORBIDDEN, NOT_FOUND,
// RATE_LIMITED, UNAVAILABLE, DEADLINE_EXCEEDED, INVALID_ARGUMENT, INTERNAL.
// RetryAfter is whole seconds, for RATE_LIMITED, 0 when the host named none.
// Scope is the limiter's scope when the host names it as a field, "" when it
// does not. The host's error text is not kept: it is the host's to log, and
// nothing a function decides may rest on its wording.
type InvokeFailure struct {
	Code       string
	RetryAfter int
	Scope      string
}

// LastInvokeFailure reads why the last nested invoke of this invocation
// failed; false when it failed nothing (it succeeded, none was made, or the
// host's answer is unreadable). The slot is the invocation's own, so it never
// names another invocation's call. Every gateway this namespace runs on
// exports it; one that has not decided admission before "accepted" simply
// never reports a refusal of an async call here.
func LastInvokeFailure() (InvokeFailure, bool) {
	packed := rawFunctionInvokeLastError()
	if packed == 0 {
		return InvokeFailure{}, false
	}
	var raw struct {
		Code       string `json:"code"`
		RetryAfter int    `json:"retry_after"`
		Scope      string `json:"scope"`
	}
	if err := json.Unmarshal([]byte(readGuestBuffer(packed)), &raw); err != nil || raw.Code == "" {
		return InvokeFailure{}, false
	}
	return InvokeFailure{Code: raw.Code, RetryAfter: raw.RetryAfter, Scope: raw.Scope}, true
}

// =============================================================================
// WebSocket helpers — persistent functions only
// =============================================================================

// GetWSClientID returns the client_id of the WebSocket the function is
// currently serving, or "" when the function was not invoked over WS
// (regular HTTP RPC, cron, pubsub trigger, etc.).
func GetWSClientID() string { return readGuestBuffer(rawGetWSClientID()) }

// WSSend writes a frame to the WebSocket identified by clientID. Pass an
// empty clientID to default to the function's own invocation client (i.e.
// "send to whoever called me"). Returns true on success.
//
// Use this from inside a persistent function (ws_open / ws_frame / ws_close)
// to reply on the same socket. From a one-shot HTTP-invoked function the
// fallback only works if the gateway routed through a WS — otherwise the
// host returns ErrWSNotAvailable and this returns false.
func WSSend(clientID string, data []byte) bool {
	return rawWSSend(
		strPtr(clientID), uint32(len(clientID)),
		bytePtr(data), uint32(len(data)),
	) == 1
}

// WSBroadcast fans `data` out to every WebSocket client currently subscribed
// to `topic` in the function's namespace. Returns true on success.
func WSBroadcast(topic string, data []byte) bool {
	return rawWSBroadcast(
		strPtr(topic), uint32(len(topic)),
		bytePtr(data), uint32(len(data)),
	) == 1
}

// WSPubSubBridge wires the WS client identified by clientID to the given
// PubSub topic. Every message subsequently published to the topic is
// forwarded to that client's WebSocket. Idempotent.
//
// Returns true on success. Common failure modes: bridge not configured on
// this gateway, namespace mismatch, per-client topic cap exceeded.
func WSPubSubBridge(clientID, topic string) bool {
	return rawWSPubSubBridge(
		strPtr(clientID), uint32(len(clientID)),
		strPtr(topic), uint32(len(topic)),
	) == 1
}

// WSPubSubUnbridge tears down a single (client, topic) bridge. Idempotent.
func WSPubSubUnbridge(clientID, topic string) bool {
	return rawWSPubSubUnbridge(
		strPtr(clientID), uint32(len(clientID)),
		strPtr(topic), uint32(len(topic)),
	) == 1
}

// =============================================================================
// Logging
// =============================================================================

// LogInfo writes msg to the function's invocation log at info level.
func LogInfo(msg string) {
	if len(msg) == 0 {
		return
	}
	rawLogInfo(strPtr(msg), uint32(len(msg)))
}

// LogError writes msg at error level.
func LogError(msg string) {
	if len(msg) == 0 {
		return
	}
	rawLogError(strPtr(msg), uint32(len(msg)))
}
