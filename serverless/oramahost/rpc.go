// rpc.go — helpers for the local-first wire protocol.
//
// Every per-op function follows the same shape:
//
//	func main() {
//	    var req MyPayload
//	    if !oh.ReadStdin(&req) {
//	        oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
//	        return
//	    }
//	    caller := oh.GetCallerWallet()
//	    if caller == "" {
//	        oh.AckError("AUTH_REQUIRED", "missing JWT", false)
//	        return
//	    }
//	    // ... validate + execute ...
//	    seq := oh.NextSeq("conversation/" + req.ConversationID)
//	    if err := oh.AppendEvent("conversation/"+req.ConversationID, seq, "message.new", payload); err != nil {
//	        oh.AckError("STORAGE_ERROR", err.Error(), true)
//	        return
//	    }
//	    oh.PubSubPublishJSON("conversation/"+req.ConversationID, oh.WakeUp{
//	        Topic: "conversation/" + req.ConversationID,
//	        Seq:   seq,
//	        Type:  "message.new",
//	        IDs:   map[string]string{"message_id": id},
//	    })
//	    oh.AckOk(map[string]any{"message_id": id, "server_seq": seq})
//	}
package oramahost

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

// =============================================================================
// stdin helpers
// =============================================================================

// ReadStdin reads the full stdin buffer and unmarshals it into out (must be a
// pointer). Returns false on read error or invalid JSON.
func ReadStdin(out interface{}) bool {
	buf, err := io.ReadAll(os.Stdin)
	if err != nil || len(buf) == 0 {
		return false
	}
	captureReplyID(buf)
	return json.Unmarshal(buf, out) == nil
}

// =============================================================================
// Async reply (the platform's function_invoke_async)
// =============================================================================
//
// When the rpc-router dispatches a handler via function_invoke_async it injects
// the client's frame id as a reserved `__reply_id` field in the payload (the
// id the client matches replies on — GetRequestID() is the gateway invocation
// id, a DIFFERENT value). The handler then sends its own reply on the inherited
// WS socket instead of returning via stdout.
//
// This is TRANSPARENT to handler code: ReadStdin captures `__reply_id`, and
// AckOk / AckError route to the WS frame when it's set, or to stdout when it's
// not (every synchronous HTTP / non-async invocation). A handler that does
// `ReadStdin(&req)` … `AckOk(result)` needs no changes to work either way.

// wsReplyID is the client's correlation id for the current invocation, set by
// ReadStdin from the injected `__reply_id`. Empty for synchronous (stdout)
// invocations. Per-invocation (each function is its own wasm instance).
var wsReplyID string

// captureReplyID extracts the reserved `__reply_id` from a raw request body.
// Tolerant: a body without the field (the common case) leaves wsReplyID empty
// and the ack path stays on stdout.
func captureReplyID(buf []byte) {
	var meta struct {
		ReplyID string `json:"__reply_id"`
	}
	if json.Unmarshal(buf, &meta) == nil {
		wsReplyID = meta.ReplyID
	}
}

// CaptureAsyncReply reads stdin solely to capture the rpc-router's injected
// `__reply_id`, for INPUT-LESS handlers that never call ReadStdin (e.g.
// turn.credentials, which derives everything from the JWT). Such a handler, if
// added to the rpc-router async allowlist, would otherwise leave wsReplyID
// empty → AckOk writes to stdout → the async reply is discarded → the client
// times out. Call this FIRST in main() for any input-less op that may be
// async-dispatched. Handlers that already call ReadStdin get the capture for
// free and must NOT call this (stdin is consumed once).
func CaptureAsyncReply() {
	buf, err := io.ReadAll(os.Stdin)
	if err != nil || len(buf) == 0 {
		return
	}
	captureReplyID(buf)
}

// ReplyWS sends an rpc_result frame to the originating WS client. Frame shape
// matches rpc-router's sendResult so the client's existing handleRpcResult
// path resolves it on `id`. GetWSClientID() returns the originating connection
// id inside an async-dispatched handler per the orama function_invoke_async
// contract — verified live: ws_send to it delivers the reply (the earlier
// "async reply never arrived" was a stale-handler deploy, not an id problem).
func ReplyWS(replyID string, result interface{}) {
	frame, err := json.Marshal(map[string]interface{}{
		"kind":   "rpc_result",
		"id":     replyID,
		"ok":     true,
		"result": result,
	})
	if err != nil {
		LogError("ReplyWS: marshal frame failed")
		return
	}
	if !WSSend(GetWSClientID(), frame) {
		LogError("ReplyWS: ws_send failed for reply id=" + replyID)
	}
}

// ReplyWSError sends an rpc_error frame to the inherited WS client. The error
// key is "retryable" — matching rpc-router's sendError WS frame, the client's
// RpcError parser (WsRpcClient), and the HTTP envelope. This was "retriable",
// a divergence that left err.retryable undefined for every WS-transport error;
// aligned across sendError + this fn + the client.
func ReplyWSError(replyID, code, message string, retriable bool, details map[string]interface{}) {
	errBody := map[string]interface{}{
		"code":      code,
		"message":   message,
		"retryable": retriable,
	}
	if details != nil {
		errBody["details"] = details
	}
	frame, err := json.Marshal(map[string]interface{}{
		"kind":  "rpc_error",
		"id":    replyID,
		"ok":    false,
		"error": errBody,
	})
	if err != nil {
		LogError("ReplyWSError: marshal frame failed")
		return
	}
	if !WSSend(GetWSClientID(), frame) {
		LogError("ReplyWSError: ws_send failed for reply id=" + replyID)
	}
}

// =============================================================================
// Ack envelope (the wire's `rpc_result` / `rpc_error`)
// =============================================================================

// Ack is the success envelope written to stdout. The gateway forwards this
// verbatim as the HTTP response body (status 200).
type Ack struct {
	Ok     bool        `json:"ok"`
	Result interface{} `json:"result,omitempty"`
}

// ErrEnvelope is the failure envelope written to stdout. The gateway forwards
// it with the matching HTTP status derived from `code`.
type ErrEnvelope struct {
	Ok    bool      `json:"ok"`
	Error ErrDetail `json:"error"`
}

// ErrDetail is the structured error body. `code` is one of the canonical
// codes of the wire protocol (AUTH_REQUIRED, VALIDATION_FAILED,
// NOT_FOUND, CONFLICT, TIER_GATE, RATE_LIMITED, SERVER_ERROR, STORAGE_ERROR,
// TIMEOUT, AUTH_FORBIDDEN).
type ErrDetail struct {
	Code      string                 `json:"code"`
	Message   string                 `json:"message,omitempty"`
	Retryable bool                   `json:"retryable"`
	Details   map[string]interface{} `json:"details,omitempty"`
}

// AckOk writes a success envelope with the given result. Always call this OR
// AckError exactly once at the end of main().
//
// When the invocation was async-dispatched by the rpc-router (wsReplyID set),
// the result is sent as an rpc_result frame on the inherited WS socket instead
// of stdout — transparent to the caller.
func AckOk(result interface{}) {
	// A "done already" while a write is open: the write's record, if a run of
	// the same request committed since it looked, answers instead
	// (clientwrite.go, doneOpenWrite).
	if doneOpenWrite() {
		return
	}
	openWrite = nil
	if wsReplyID != "" {
		ReplyWS(wsReplyID, result)
		return
	}
	out, err := json.Marshal(Ack{Ok: true, Result: result})
	if err != nil {
		// Marshal failure is a programmer bug — fall back to empty success.
		out = []byte(`{"ok":true,"result":{}}`)
	}
	os.Stdout.Write(out)
}

// AckError writes a failure envelope. `retryable` controls whether the client
// outbox should re-enqueue with backoff (true) or mark FAILED and surface to
// the user (false).
func AckError(code, message string, retryable bool) {
	AckErrorWithDetails(code, message, retryable, nil)
}

// AckErrorWithDetails is AckError with structured details (e.g. tier hint,
// missing entity ID).
func AckErrorWithDetails(code, message string, retryable bool, details map[string]interface{}) {
	// A definite refusal while a write is open: the write's record, if a run
	// of the same request committed since it looked, answers instead
	// (clientwrite.go, refuseOpenWrite). A retryable failure is retried anyway.
	if !retryable && refuseOpenWrite() {
		return
	}
	openWrite = nil
	if wsReplyID != "" {
		ReplyWSError(wsReplyID, code, message, retryable, details)
		return
	}
	env := ErrEnvelope{
		Ok: false,
		Error: ErrDetail{
			Code:      code,
			Message:   message,
			Retryable: retryable,
			Details:   details,
		},
	}
	out, err := json.Marshal(env)
	if err != nil {
		out = []byte(`{"ok":false,"error":{"code":"SERVER_ERROR","retryable":true}}`)
	}
	os.Stdout.Write(out)
}

// =============================================================================
// Seq allocation (per-topic monotonic counter)
// =============================================================================
//
// The `event_seq` table holds (topic, next_seq). Allocation is two queries
// serialized through Raft, which gives strict per-topic ordering.
//
//   CREATE TABLE event_seq (
//     topic    TEXT PRIMARY KEY,
//     next_seq INTEGER NOT NULL DEFAULT 0
//   );

// NextSeq atomically increments the per-topic counter and returns the new
// value. Initializes the row on first use. Returns 0 on host error (caller
// should AckError("STORAGE_ERROR", ...) when this happens).
func NextSeq(topic string) uint64 {
	if topic == "" {
		return 0
	}
	// INSERT-or-IGNORE the seed row; idempotent on subsequent calls.
	DBExecute(
		`INSERT INTO event_seq (topic, next_seq) VALUES (?, 0)
		 ON CONFLICT(topic) DO NOTHING`,
		[]interface{}{topic},
	)
	if DBExecute(
		`UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic = ?`,
		[]interface{}{topic},
	) == 0 {
		return 0
	}
	var rows []struct {
		NextSeq uint64 `json:"next_seq"`
	}
	if !DBQueryInto(
		`SELECT next_seq FROM event_seq WHERE topic = ?`,
		[]interface{}{topic},
		&rows,
	) || len(rows) == 0 {
		return 0
	}
	return rows[0].NextSeq
}

// =============================================================================
// Event log (replay store for resume + sync.deltas)
// =============================================================================
//
//   CREATE TABLE events (
//     topic            TEXT NOT NULL,
//     seq              INTEGER NOT NULL,
//     type             TEXT NOT NULL,
//     data             TEXT,
//     server_timestamp INTEGER NOT NULL,
//     PRIMARY KEY (topic, seq)
//   );
//   CREATE INDEX idx_events_topic_seq ON events(topic, seq DESC);

// AppendEvent inserts a row into the events log. Idempotent on (topic, seq).
// `data` is JSON-marshalled. It answers whether the row is written: an error
// when the statement failed (the seq was allocated and no event stands behind
// it — a hole a reader skips, and an event nobody hears), nil when it landed or
// was already there. A caller says what it does with a failure; it never goes
// unread.
//
// A change whose event must not be lost writes it in its own commit instead
// (AppendEventOp, GuardedEventOp): this is for the few that allocate the seq
// on its own (NextSeq).
//
// Time source: server_timestamp is computed via SQLite's `unixepoch('now')`
// because tinygo's `time.Now()` in wasm froze to ~2022-01-01 once, which would
// stamp every event in the past and cause `prune-events-log` to nuke the log
// on every run.
func AppendEvent(topic string, seq uint64, eventType string, data interface{}) error {
	if topic == "" || seq == 0 {
		return fmt.Errorf("append %s: no topic or no seq (topic %q, seq %d)", eventType, topic, seq)
	}
	dataBytes, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("append %s: %w", eventType, err)
	}
	if _, err := DBExecuteV2(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 VALUES (?, ?, ?, ?, (unixepoch('now') * 1000))
		 ON CONFLICT(topic, seq) DO NOTHING`,
		[]interface{}{
			topic,
			seq,
			eventType,
			string(dataBytes),
		},
	); err != nil {
		return fmt.Errorf("append %s to %s at %d: %w", eventType, topic, seq, err)
	}
	return nil
}

// =============================================================================
// Wake-up frame
// =============================================================================
//
// Wake-up frames contain ONLY identifiers, not the full payload. The client
// uses the IDs to look up state via the local DB or pull deltas via
// sync.deltas. This keeps frames small and avoids replaying stale payloads on
// resume.

// WakeUp is the standard wake-up payload published to a topic.
type WakeUp struct {
	Topic           string                 `json:"topic"`
	Seq             uint64                 `json:"seq"`
	Type            string                 `json:"type"`
	IDs             map[string]string      `json:"ids,omitempty"`
	ServerTimestamp int64                  `json:"server_timestamp"`
	Extra           map[string]interface{} `json:"extra,omitempty"`
}

// wsEventEnvelope wraps WakeUp for the ws_pubsub_bridge → client path.
// The bridge forwards raw libp2p payloads verbatim, so the client's
// WsRpcClient receives whatever JSON the publisher emits. The client's frame
// parser routes on a top-level `kind` field; without an envelope, every wake reads as `kind: undefined`
// and the message is dropped.
//
// Shape: {"kind":"event","topic":"<topic>","data":<WakeUp>} — matches the
// client's `case "event":` branch in WsRpcClient.ts which forwards `event`
// to topic subscribers (SyncEngine then re-fetches via sync.deltas).
type wsEventEnvelope struct {
	Kind  string      `json:"kind"`
	Topic string      `json:"topic"`
	Data  interface{} `json:"data"`
}

// WrapEvent wraps an arbitrary payload in the `{kind:"event", topic, data}`
// envelope. Use this for non-WakeUp publishes (typing indicators, presence
// updates, signaling frames) that go through ws_pubsub_bridge to clients.
func WrapEvent(topic string, data interface{}) []byte {
	envelope := wsEventEnvelope{Kind: "event", Topic: topic, Data: data}
	out, _ := json.Marshal(envelope)
	return out
}

// WrapWake is WrapEvent specialized to WakeUp. Used by all PublishWake*
// helpers AND any caller that bypasses the helpers (message-delete-bulk,
// participant-add) so anything bridged into a WS
// client lands as a recognisable `event` frame.
func WrapWake(topic string, wake WakeUp) []byte {
	return WrapEvent(topic, wake)
}

// PubSubPublishEvent wraps `data` in a `{kind:"event", topic, data}` envelope
// and publishes it. Use this instead of PubSubPublishJSON when the topic is
// bridged to WS clients (typing, presence, signaling). Raw PubSubPublishJSON
// is still appropriate for function-to-function pubsub on topics never
// bridged.
func PubSubPublishEvent(topic string, data interface{}) bool {
	return PubSubPublish(topic, WrapEvent(topic, data))
}

// PublishWake publishes a WakeUp envelope to the given topic. A device that
// was not connected catches up from the events log (sync.deltas).
func PublishWake(topic, eventType string, seq uint64, ids map[string]string) bool {
	wake := WakeUp{
		Topic:           topic,
		Seq:             seq,
		Type:            eventType,
		IDs:             ids,
		ServerTimestamp: NowMillis(),
	}
	return PubSubPublish(topic, WrapWake(topic, wake))
}

func hasPrefix(s, prefix string) bool {
	return len(s) >= len(prefix) && s[:len(prefix)] == prefix
}

func indexByte(s string, c byte) int {
	for i := 0; i < len(s); i++ {
		if s[i] == c {
			return i
		}
	}
	return -1
}

func segmentBetween(s, prefix, sep string) string {
	if !hasPrefix(s, prefix) {
		return ""
	}
	rest := s[len(prefix):]
	idx := indexByte(rest, sep[0])
	if idx < 0 {
		return ""
	}
	return rest[:idx]
}

// =============================================================================
// Time helpers
// =============================================================================
//
// Gateway runtime exposes real wall-clock time to TinyGo wasm as of orama
// 0.122.34 (commit 8fbc448 — `fix(serverless): enable system clocks for wasm
// modules`, verified live on a test namespace via 0.122.35 + time-probe).
// Before that release the TinyGo runtime returned a frozen
// 2022-01-01 sentinel from `time.Now()`, which silently poisoned every
// downstream comparison (a reaction-badge incident surfaced it). The
// SQLite-strftime workaround previously in this file routed each call through the gateway's rqlite
// — correct but cost one DB round-trip per call across ~95 deployed
// functions. With the fix live, `time.Now()` is direct and trustworthy.

// NowMillis returns the current unix time in milliseconds.
func NowMillis() int64 {
	return hostNowMillis()
}

// NowIso returns the current time as an ISO-8601 UTC string with millisecond
// precision (matches the format used by the client SQLite layer).
func NowIso() string {
	return time.UnixMilli(hostNowMillis()).UTC().Format("2006-01-02T15:04:05.000Z")
}

// =============================================================================
// Auth + authorization helpers
// =============================================================================

// CallerUserID resolves the caller's wallet to its account (identity.go).
// Returns "" if not authenticated, if the wallet is no account, or if the
// lookup failed.
//
// DEPRECATED for authorization: see #215. GetCallerWallet() can be eclipsed
// by the namespace API-key identity under combined auth. Use
// RequireOwnedUserID / JwtSubjectUserID for caller checks.
func CallerUserID() string {
	userID, _ := IdentityUserID(GetCallerWallet())
	return userID
}

// JwtSubjectUserID resolves the JWT subject (caller wallet) to its account
// (identity.go). The JWT subject is never eclipsed by the namespace API key, so this is the safe path for caller-id resolution under combined
// auth. Returns "" if not authenticated, if the wallet is no account, or if
// the lookup failed.
func JwtSubjectUserID() string {
	userID, _ := IdentityUserID(GetCallerJwtSubject())
	return userID
}

// RequireOwnedUserID is the canonical auth check for handlers that take
// a user_id parameter and require the caller to own it.
//
// On success returns the JWT subject wallet + true. On failure it has
// already emitted the appropriate AckError ("AUTH_REQUIRED" if no JWT,
// "AUTH_FORBIDDEN" if JWT-wallet doesn't own userID) and the caller
// should `return` immediately.
//
// Replaces the legacy `caller := oh.JwtSubjectUserID(); if caller != userID`
// pattern, which was vulnerable to #215.
func RequireOwnedUserID(userID string) (string, bool) {
	wallet := GetCallerJwtSubject()
	if wallet == "" {
		AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return "", false
	}
	var rows []struct {
		WalletID string `json:"wallet_id"`
	}
	DBQueryInto(ownsIdentitySQL, []interface{}{userID, wallet}, &rows)
	if len(rows) == 0 {
		AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return "", false
	}
	return wallet, true
}

// RequireJwtSubject is the auth check for handlers that don't pin a
// specific user_id (e.g. read-only queries, search). On success returns
// the JWT subject wallet + true; on failure emits AckError + returns
// false.
func RequireJwtSubject() (string, bool) {
	wallet := GetCallerJwtSubject()
	if wallet == "" {
		AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return "", false
	}
	return wallet, true
}

// IsParticipant returns true if userID has an active (left_at IS NULL) row in
// conversation_participants for conversationID.
func IsParticipant(conversationID, userID string) bool {
	if conversationID == "" || userID == "" {
		return false
	}
	var rows []struct {
		C int `json:"c"`
	}
	if !DBQueryInto(ParticipationSQL, []interface{}{conversationID, userID}, &rows) {
		return false
	}
	return len(rows) > 0
}

// ParticipationOf is whether userID is an accepted, current participant of
// conversationID — and, apart from it, whether that could be read at all.
// ok=false when the read failed: "could not tell" is not "not a member", and a
// caller refusing on it must say STORAGE_ERROR, not AUTH_FORBIDDEN.
func ParticipationOf(conversationID, userID string) (member bool, ok bool) {
	if conversationID == "" || userID == "" {
		return false, true
	}
	var rows []struct {
		C int `json:"c"`
	}
	if !DBQueryInto(ParticipationSQL, []interface{}{conversationID, userID}, &rows) {
		return false, false
	}
	return len(rows) > 0, true
}

// ParentGroupOf returns the group a room belongs to, or "" when the id is not a
// room (or the lookup fails).
//
// The two are not distinguished on purpose: every caller wants "the group whose
// membership authorises this conversation", and for a group that is the
// conversation itself. A caller that must tell a failed lookup from "not a
// room" should query `group_rooms` directly and say which it got.
func ParentGroupOf(conversationID string) string {
	if conversationID == "" {
		return ""
	}
	var rows []struct {
		ParentGroupID string `json:"parent_group_id"`
	}
	if !DBQueryInto(
		`SELECT parent_group_id FROM group_rooms WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{conversationID}, &rows,
	) || len(rows) == 0 {
		return ""
	}
	return rows[0].ParentGroupID
}

// TopicAccess reports whether caller (a user_id) may read events from `topic`,
// and apart from it whether that could be told at all: ok=false when the
// membership read failed. Used by the rpc-router to decide a subscription.
//
//   - conversation/{id} → must be an accepted, current participant
//   - group/{id}/admins → must be a current, accepted owner or admin of the group
//   - user/{uid}/...    → must equal caller
//   - user/{uid}/call-signal → the user's call-signal inbox, theirs alone like
//     every topic under a user (a call's frames are delivered there
//     per party, CallPartiesOf; nobody subscribes to a call any more)
//   - anything else (a presence topic among them: a contact reads
//     presence on its door) → never
//
// "Could not tell" is not "may not read": the router answers the
// two differently, and a client that took a failed read for a refusal would
// wait for a membership it already has.
func TopicAccess(caller, topic string) (allowed bool, ok bool) {
	if caller == "" {
		return false, true
	}
	if strings.HasPrefix(topic, "user/") {
		rest := strings.TrimPrefix(topic, "user/")
		uid := rest
		if i := strings.Index(rest, "/"); i >= 0 {
			uid = rest[:i]
		}
		return uid == caller, true
	}
	// A group's admins' topic: its owner and admins alone, judged now.
	if id := GroupAdminsTopicOf(topic); id != "" {
		return AdminAccess(caller, id)
	}
	if strings.HasPrefix(topic, "conversation/") {
		rest := strings.TrimPrefix(topic, "conversation/")
		convID := rest
		if i := strings.Index(rest, "/"); i >= 0 {
			convID = rest[:i]
		}
		return ParticipationOf(convID, caller)
	}
	return false, true
}

// IsAdminSQL is the one read of a right to moderate a conversation. Args: the user, the conversation, the conversation.
//
// THE RIGHT IS READ FROM THE GOVERNING CONVERSATION'S ROW AND NO OTHER. A room
// is its own CHANNEL conversation, and it is governed by its group: its
// governing conversation is `group_rooms.parent_group_id`, any other
// conversation's is itself. Only the governing row is read, and only an
// ACCEPTED, current OWNER or ADMIN one. The room's own participant row answers
// "is a member of this room" (IsParticipant) and grants nothing here: it was
// once read as well, and a member demoted in the group kept every admin right
// inside its rooms for as long as an old room row said ADMIN.
const IsAdminSQL = `SELECT role FROM conversation_participants
		 WHERE user_id = ? AND left_at IS NULL
		   AND role IN ('OWNER', 'ADMIN')
		   AND ` + AcceptedMemberSQL + `
		   AND conversation_id = COALESCE(
		     (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?),
		     ?
		   )
		 LIMIT 1`

// IsAdmin returns true if userID is OWNER or ADMIN of the conversation that
// governs conversationID — an ACCEPTED member of it (a role on a row
// still PENDING is a role the member has not taken up; an invitation or a join
// request writes a row with whatever role the old row held or an admin gave it
// meanwhile, and rights are never read off a row nobody has accepted, or a
// requester could approve their own request).
//
// The governing conversation of a room is its group (see IsAdminSQL):
// a room is not a moderation domain of its own, so a member's right in it is
// their right in the group, from the group's row alone. Server-side mirror of
// the client's ParticipantRoomRepositories.getEffectiveRole.
//
// Room rows written before room rows were always MEMBER may still say ADMIN or
// OWNER. They are not migrated: nothing reads them as authority — not this, and
// not the role functions, which refuse a conversation that is no group
// (RefuseNotAGroup) — and a re-admission to the room writes MEMBER over them.
func IsAdmin(conversationID, userID string) bool {
	if conversationID == "" || userID == "" {
		return false
	}
	var rows []struct {
		Role string `json:"role"`
	}
	if !DBQueryInto(
		IsAdminSQL,
		[]interface{}{userID, conversationID, conversationID},
		&rows,
	) || len(rows) == 0 {
		return false
	}
	return true
}

// =============================================================================
// Tier resolution — server-authoritative mirror of the client
// src/features/subscription/tier.ts (getUserTier) + gates.ts
// (canSendContactRequestTo). Lives server-side so tier gates cannot be bypassed
// by a modified client. Keep getUserTier in sync with the client (no shared module
// across the TS/Go boundary); the contact rule is generated from one file both read.
// =============================================================================

// TierReadFailed is the code of a tier that could not be read: the account's
// users row, or the row that decides (tier_overrides and the entitlement lines,
// DecidingTierSQL), was asked and the database did not answer. Retryable: the
// tier is unknown, never FREE.
const TierReadFailed = "TIER_READ_FAILED"

// TierReadError is ResolveTier's failure: which read failed, and the
// database's own error (for the log, never the answer).
type TierReadError struct {
	Read  string // "users" or "deciding row"
	Cause error
}

func (e *TierReadError) Error() string {
	return "tier of the account unread (" + e.Read + "): " + e.Cause.Error()
}

// ResolveTier returns "FREE" | "PREMIUM" | "VIP" for a user: its test tier when
// one holds (the development namespace only, tieroverride.go), else the highest
// tier among its entitlement lines that grant (SubscriptionGrantsSQL: access_until
// not passed, entitlement.go) and its NFT tier (nft_collection_type in
// users.preferences, "100" VIP, "700" PREMIUM, written by nft-reconcile and
// nft-tier-sweep alone, counted only while its chain read is younger than
// NftVerifiedForMs: NftTierAt, nftgrant.go) counted as one more
// line (the NFT no longer wins outright — an NFT Premium
// holder who buys VIP is VIP). Mirrors the client's getUserTier.
//
// A failed read is an ERROR (*TierReadError), never "no line": a gate refuses
// TIER_READ_FAILED (AckTierReadFailed) when the tier is unknown. The scar: the
// deciding read asks tier_overrides with the lines in ONE statement, and the
// old ResolveTier read a failed read (the table not there yet, a database that
// did not answer) as "no override, no line", resolving every paid account to
// FREE, and each gate refused it TIER_GATE for good. A missing users row is no
// failure: the account holds no NFT, and its lines decide. Anything
// destructive asks ResolveTierStrict, which also refuses a missing users row.
func ResolveTier(userID string) (string, error) {
	if userID == "" {
		return "FREE", nil
	}
	var users []struct {
		Preferences string `json:"preferences"`
	}
	if err := DBQueryV2(
		`SELECT COALESCE(preferences,'') AS preferences
		 FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{userID}, &users,
	); err != nil {
		return "", &TierReadError{Read: "users", Cause: err}
	}
	nft := ""
	if len(users) == 1 {
		nft = nftTier(users[0].Preferences)
	}
	var rows []decidingRow
	if err := DBQueryV2(DecidingTierSQL, []interface{}{userID, userID}, &rows); err != nil {
		return "", &TierReadError{Read: "deciding row", Cause: err}
	}
	var deciding *decidingRow
	if len(rows) == 1 {
		deciding = &rows[0]
	}
	return deciding.tierOf(nft), nil
}

// AckTierReadFailed answers a gate whose tier could not be read: logged with
// the database's words, answered by name and retryable (the outbox sends the
// write again; the tier is unknown, not FREE).
func AckTierReadFailed(err error) {
	LogError("tier_read_failed: " + err.Error())
	read := "the tier"
	if te, ok := err.(*TierReadError); ok {
		read = te.Read
	}
	AckErrorWithDetails(TierReadFailed, "the account's tier could not be read", true,
		map[string]interface{}{"read": read})
}

// ResolveTierStrict is ResolveTier for DESTRUCTIVE decisions — it fails CLOSED.
// Returns (tier, true) ONLY when the tier was confidently resolved from the DB.
// Returns ("", false) on ANY query error (transient DB failure) OR a missing
// user row: a retention/unpin decision must never read a user it cannot find
// as FREE, or a momentary DB error would reclaim a PREMIUM/VIP owner's
// attachment 60–150 days early. Anything that
// DELETES/unpins based on tier MUST use this and SKIP when ok==false (keep the
// data, retry next run) — never assume FREE.
func ResolveTierStrict(userID string) (string, bool) {
	if userID == "" {
		return "", false
	}
	var users []struct {
		Preferences string `json:"preferences"`
	}
	if err := DBQueryV2(
		`SELECT COALESCE(preferences,'') AS preferences
		 FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{userID}, &users,
	); err != nil {
		return "", false // transient DB failure — cannot confirm tier
	}
	if len(users) != 1 {
		return "", false // missing user row — don't guess for a destructive op
	}
	var rows []decidingRow
	if err := DBQueryV2(DecidingTierSQL, []interface{}{userID, userID}, &rows); err != nil {
		return "", false // transient DB failure on the subscription read
	}
	var deciding *decidingRow
	if len(rows) == 1 {
		deciding = &rows[0]
	}
	return deciding.tierOf(nftTier(users[0].Preferences)), true
}

// tierSubscriptionOrderSQL picks the line that decides: the highest tier, then
// a lifetime line, then the furthest expiry (DecidingTierSQL's order after the
// test tier).
const tierSubscriptionOrderSQL = `ORDER BY CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC,
		          (expires_at IS NULL) DESC, expires_at DESC LIMIT 1`

// nftTier — the NFT input of every tier read below — is nftgrant.go's: the
// stored grant counts only while the chain read that proved it is younger than
// NftVerifiedForMs (NftTierAt, the one rule).

// TiersOfSQL is ResolveTierStrict for every account `?` names (a JSON array of
// ids), in one read: each account's preferences, the tier of its deciding line
// (empty for none) and its test tier (empty for none, tieroverride.go), by the
// same rule. An id with no `users` row is not in the answer.
const TiersOfSQL = `SELECT u.user_id, COALESCE(u.preferences,'') AS preferences,
		        COALESCE((SELECT tier FROM subscriptions
		                   WHERE user_id = u.user_id AND ` + SubscriptionGrantsSQL + `
		                   ` + tierSubscriptionOrderSQL + `), '') AS sub_tier,
		        COALESCE((SELECT tier FROM tier_overrides
		                   WHERE user_id = u.user_id AND ` + TierOverrideHoldsSQL + `), '') AS override_tier
		 FROM users u WHERE u.user_id IN (SELECT value FROM json_each(?))`

// ResolveTiersStrict is ResolveTierStrict for many accounts in ONE read — for a
// job that judges a page of owners (prune-attachments), where
// two reads an owner were the run's whole time. A confirmed tier for every id
// that has a `users` row; an id with none is left out (unconfirmed, never FREE);
// a failed read is an error, never an empty map.
func ResolveTiersStrict(userIDs []string) (map[string]string, error) {
	out := map[string]string{}
	if len(userIDs) == 0 {
		return out, nil
	}
	ids, err := json.Marshal(userIDs)
	if err != nil {
		return nil, fmt.Errorf("resolve tiers: %w", err)
	}
	var rows []struct {
		UserID       string `json:"user_id"`
		Preferences  string `json:"preferences"`
		SubTier      string `json:"sub_tier"`
		OverrideTier string `json:"override_tier"`
	}
	if err := DBQueryV2(TiersOfSQL, []interface{}{string(ids)}, &rows); err != nil {
		return nil, fmt.Errorf("resolve tiers: %w", err)
	}
	for _, r := range rows {
		out[r.UserID] = DecideTier(nftTier(r.Preferences), r.SubTier, r.OverrideTier)
	}
	return out, nil
}

// ResolveTiersForUsers batch-resolves tiers for many users in exactly TWO
// queries (vs ResolveTier's two per user), so a list endpoint can attach the
// authoritative tier to every result without an N×ResolveTier fan-out that
// blows the gateway timeout. The rule is ResolveTier's: the highest of the NFT
// tier and every granting line. Every requested id is present in the result
// (defaults FREE), including missing user rows. Best-effort: a swallowed query
// error under-reports (FREE), which is safe here because the SERVER gate
// (CanSendContactRequestTo / TIER_GATE) remains the authority — this only
// drives display badges + the client's optimistic pre-gate.
func ResolveTiersForUsers(userIDs []string) map[string]string {
	result := make(map[string]string, len(userIDs))
	uniq := make([]string, 0, len(userIDs))
	for _, id := range userIDs {
		if id == "" {
			continue
		}
		if _, seen := result[id]; seen {
			continue
		}
		result[id] = "FREE"
		uniq = append(uniq, id)
	}
	if len(uniq) == 0 {
		return result
	}

	ph := make([]string, len(uniq))
	args := make([]interface{}, len(uniq))
	for i, id := range uniq {
		ph[i] = "?"
		args[i] = id
	}
	in := strings.Join(ph, ",")

	// Query 1: NFT (from the users row's preferences).
	var users []struct {
		UserID      string `json:"user_id"`
		Preferences string `json:"preferences"`
	}
	if DBQueryInto(
		`SELECT user_id, COALESCE(preferences,'') AS preferences
		 FROM users WHERE user_id IN (`+in+`)`,
		args, &users,
	) {
		for _, u := range users {
			result[u.UserID] = MaxTier(result[u.UserID], nftTier(u.Preferences))
		}
	}

	// Query 2: every granting line, and the test tier that holds (tieroverride.go):
	// the highest line per user, NFT included — unless a test tier holds, which is
	// the tier.
	var subs []struct {
		UserID   string `json:"user_id"`
		Tier     string `json:"tier"`
		Override int    `json:"override"`
	}
	if DBQueryInto(
		`SELECT user_id, tier, 0 AS override FROM subscriptions
		 WHERE user_id IN (`+in+`)
		   AND `+SubscriptionGrantsSQL+`
		 UNION ALL
		 SELECT user_id, tier, 1 AS override FROM tier_overrides
		 WHERE user_id IN (`+in+`)
		   AND `+TierOverrideHoldsSQL,
		append(append([]interface{}{}, args...), args...), &subs,
	) {
		overrides := map[string]string{}
		for _, s := range subs {
			if s.Override == 1 {
				overrides[s.UserID] = s.Tier
				continue
			}
			result[s.UserID] = MaxTier(result[s.UserID], s.Tier)
		}
		for id, tier := range overrides {
			result[id] = DecideTier("", "", tier)
		}
	}
	return result
}

// CanSendContactRequestTo: may an account of senderTier START a chat with one of
// recipientTier? VIP reaches anyone, Premium anyone but VIP, Free only Free: lower
// tiers INITIATE only toward same-or-lower tiers, higher tiers reach out first.
// The rows are the client's own, from the one file both read
// (src/features/subscription/contactRequestTiers.json -> contacttiers_gen.go); a tier the table does not name is refused, never read as Free.
func CanSendContactRequestTo(senderTier, recipientTier string) bool {
	for _, t := range ContactRequestTiers[senderTier] {
		if t == recipientTier {
			return true
		}
	}
	return false
}

// --- Tier feature gates (mirror src/features/subscription/{gates,constants}.ts) ---
// FREE-tier limits; PREMIUM/VIP are unlimited unless noted. A group's size is
// noted: a paid creator's public group stops at PublicGroupMaxMembers
// (grouplimits.go), whatever the plan.
const (
	freeGroupMemberLimit = 5                       // GROUP_MEMBER_LIMIT.FREE
	freeStorageBytes     = 500 * 1024 * 1024       // STORAGE_QUOTA_BYTES.FREE (500 MB)
	premiumStorageBytes  = 5 * 1024 * 1024 * 1024  // STORAGE_QUOTA_BYTES.PREMIUM (5 GB)
	vipStorageBytes      = 25 * 1024 * 1024 * 1024 // STORAGE_QUOTA_BYTES.VIP (25 GB)

	// The largest single file a tier may send, of any type. The plaintext size; the server judges the stored object against
	// MaxSealedBytes, the sealed size of a file at the cap.
	freeFileBytes    = 50 * 1024 * 1024  // MAX_FILE_BYTES.FREE (50 MB)
	premiumFileBytes = 100 * 1024 * 1024 // MAX_FILE_BYTES.PREMIUM (100 MB)
	vipFileBytes     = 500 * 1024 * 1024 // MAX_FILE_BYTES.VIP (500 MB)
)

// The encrypted-file format's sizes: ANCHFILE version 2 (native/crypto-core
// src/stream.rs is the only implementation). A 65-byte header with no length
// in it; the plaintext, padded to Padmé with the true length as its last 8
// bytes (P = Padme(L + 8)); each chunk of up to 64 KiB of it with its 16-byte
// tag. Held to the core's vectors by TestSealedFileBytes_isTheFormatsSize
// (tests/vectors/crypto-core-stream.json).
const (
	sealedFileHeaderBytes  = 65
	sealedFileChunkBytes   = 64 * 1024
	sealedFileTagBytes     = 16
	sealedFileTrailerBytes = 8
)

// sealedOfPadded is the stored size of a padded stream of `padded` bytes:
// header + stream + one tag per chunk (padded ≥ 8, so at least one chunk).
func sealedOfPadded(padded int64) int64 {
	chunks := (padded + sealedFileChunkBytes - 1) / sealedFileChunkBytes
	return sealedFileHeaderBytes + padded + chunks*sealedFileTagBytes
}

// SealedFileBytes — the size of the encrypted file of plainBytes of plaintext:
// 65 + P + 16·⌈P / 65536⌉ with P = Padme(plainBytes + 8). Many plaintext sizes
// seal to one size: the server never learns, and never asks for, the true one.
func SealedFileBytes(plainBytes int64) int64 {
	return sealedOfPadded(Padme(plainBytes + sealedFileTrailerBytes))
}

// PaddedOfSealed is the reader's inversion (stream.rs `decrypt_file`): the
// padded stream length P a stored object of `sealed` bytes holds, ok=false when
// no ANCHFILE v2 object has that size — n = ⌈(sealed − 65) / 65552⌉,
// P = sealed − 65 − 16n, and P must be at least the trailer, fill exactly n
// chunks and be a Padmé size. Every size it accepts is SealedFileBytes(P − 8).
func PaddedOfSealed(sealed int64) (int64, bool) {
	body := sealed - sealedFileHeaderBytes
	if body <= 0 {
		return 0, false
	}
	chunks := (body + sealedFileChunkBytes + sealedFileTagBytes - 1) / (sealedFileChunkBytes + sealedFileTagBytes)
	padded := body - chunks*sealedFileTagBytes
	if padded < sealedFileTrailerBytes ||
		chunks != (padded+sealedFileChunkBytes-1)/sealedFileChunkBytes ||
		Padme(padded) != padded {
		return 0, false
	}
	return padded, true
}

// MaxSealedBytes — the largest stored object a tier may reserve: the sealed
// size of the padded stream of a file at its cap, so every file within the cap
// (MaxFileBytes, the plaintext the person is told) passes, whatever its padding
// — a size the storage upload accepts (no body limit on its multipart path).
func MaxSealedBytes(tier string) int64 {
	return SealedFileBytes(Padme(MaxFileBytes(tier)+sealedFileTrailerBytes) - sealedFileTrailerBytes)
}

// RequiresPaidTier — true when the tier is PREMIUM or VIP. For premium-only
// toggles (privacy features, incognito, username edit).
func RequiresPaidTier(tier string) bool { return tier == "PREMIUM" || tier == "VIP" }

// CanCreatePublicGroup — only paid tiers.
func CanCreatePublicGroup(tier string) bool { return tier != "FREE" }

// CanAddGroupMember — FREE creator capped at freeGroupMemberLimit total members.
// The plan's cap only: the group's own ceiling, which no plan lifts, is
// PublicGroupCeiling / GroupHasRoom.
func CanAddGroupMember(creatorTier string, totalAfterAdd int) bool {
	if creatorTier != "FREE" {
		return true
	}
	return totalAfterAdd <= freeGroupMemberLimit
}

// StorageQuotaBytes — bytes the tier may keep pinned on the network. -1 means
// unlimited (no tier returns that today; kept as the sentinel CanUploadAttachment
// honors).
func StorageQuotaBytes(tier string) int64 {
	switch tier {
	case "VIP":
		return vipStorageBytes
	case "PREMIUM":
		return premiumStorageBytes
	default:
		return freeStorageBytes
	}
}

// MaxFileBytes — the largest file (plaintext) the tier may send, of any type.
func MaxFileBytes(tier string) int64 {
	switch tier {
	case "VIP":
		return vipFileBytes
	case "PREMIUM":
		return premiumFileBytes
	default:
		return freeFileBytes
	}
}

// UploadRefusal — why an attachment may not be stored: "" when it may.
const (
	UploadFileTooLarge = "file_too_large"
	UploadQuotaFull    = "storage_quota_exceeded"
)

// CanUploadAttachment — whether one stored object of sealedBytes (the padded
// sealed size the request declares; the server never learns the plaintext
// size) may be stored by a tier that already holds usedBytes (its
// pinned bytes, its claimed files and its live reservations, all sealed sizes),
// and if not, why. The file is judged first: an object over its tier's
// MaxSealedBytes is refused whatever the quota says, by its own reason. `attachment-reserve` asks it before its commit and holds the quota
// again IN the commit, against the state it commits on.
func CanUploadAttachment(tier string, usedBytes, sealedBytes int64) string {
	if sealedBytes > MaxSealedBytes(tier) {
		return UploadFileTooLarge
	}
	limit := StorageQuotaBytes(tier)
	if limit >= 0 && usedBytes+sealedBytes > limit {
		return UploadQuotaFull
	}
	return ""
}

// ReservationTTLMs — how long an attachment's reservation (`attachment.reserve`,
// migration 0177) stays live: the time from the reserve to its upload-meta, which
// waits for the upload AND for the message's create. Seven days, the
// events-log horizon and the outbox's SYNCED retention: a create still unsent
// past it has outlived what the sync can carry anyway. Past it the reservation
// counts for nothing, and upload-meta refuses the attachment it was for.
const ReservationTTLMs int64 = 7 * 24 * 60 * 60 * 1000

// ReservationPruneBatch — how many expired reservations of ANY account a reserve
// deletes in its commit beside the caller's own: the rows of an account that
// never reserves again (one that vanished) go too, without a cron.
const ReservationPruneBatch = 64

// CanJoinByTiers — group-join allowlist. `allowed` is a CSV set of tiers
// (""=OPEN, everyone); a user may join iff their tier is in the set (membership).
// Group joins are HIERARCHICAL via the stored set: the client presets store
// "PREMIUM,VIP" for Premium+ (admits Premium AND VIP) and "VIP" for VIP-only, so
// a VIP is admitted to any Premium+ group. Mirror of client gates.ts canJoinByTiers.
func CanJoinByTiers(allowed, myTier string) bool {
	a := strings.TrimSpace(allowed)
	if a == "" {
		return true
	}
	for _, t := range strings.Split(a, ",") {
		if strings.TrimSpace(t) == myTier {
			return true
		}
	}
	return false
}

// CanSetJoinAllowedTiers — the member who sets a group's join list must be
// admitted by it, so VIP-only is a VIP's to set. A Premium member could make a
// group VIP-only — one they could not themselves have asked to join. One
// rule, the join rule itself; mirror of client gates.ts canSetJoinPreset.
func CanSetJoinAllowedTiers(tier, allowed string) bool {
	return CanJoinByTiers(allowed, tier)
}

// SameJoinTiers — whether two join lists admit exactly the same tiers, however
// they are ordered or spaced.
func SameJoinTiers(a, b string) bool {
	set := func(csv string) map[string]bool {
		out := map[string]bool{}
		for _, t := range strings.Split(csv, ",") {
			if t = strings.TrimSpace(t); t != "" {
				out[t] = true
			}
		}
		return out
	}
	x, y := set(a), set(b)
	if len(x) != len(y) {
		return false
	}
	for t := range x {
		if !y[t] {
			return false
		}
	}
	return true
}

// --- Count helpers for quota gates ---
//
// These back security gates, so they MUST fail CLOSED on a DB error: a silent
// `return 0` would treat a transient failure as "user has 0 usage" and grant
// the gated action (the silent-fallback anti-pattern). They use DBQueryV2
// (surfaces SQL errors) and panic on failure — the runtime turns that into a
// retryable error to the client rather than an unenforced quota.

// CountAcceptedMembers — occupied seats in a conversation: members that
// haven't left AND have explicitly ACCEPTED. This is the count the member-limit
// gates MUST use (a 5-MEMBER cap means 5 ACCEPTED members, not 5 pending
// invitations). It does NOT count PENDING invitees —
// inviting people who never accept must not consume cap slots. Deliberately
// omits `acceptance_status IS NULL`: group invitees always carry an explicit
// status, and the NULL-tolerant variant (for DM/legacy rows) would re-open the
// hole where a PENDING row counts as a seat. Fail-closed (panic) like its
// sibling so a transient DB error can't silently grant an over-limit add.
func CountAcceptedMembers(conversationID string) int {
	var rows []struct {
		C int `json:"c"`
	}
	if err := DBQueryV2(
		`SELECT COUNT(*) AS c FROM conversation_participants
		 WHERE conversation_id = ? AND left_at IS NULL
		   AND acceptance_status = 'ACCEPTED'`,
		[]interface{}{conversationID}, &rows,
	); err != nil {
		panic("CountAcceptedMembers query failed: " + err.Error())
	}
	if len(rows) != 1 {
		panic("CountAcceptedMembers: expected exactly 1 aggregate row")
	}
	return rows[0].C
}

// PinnedAttachmentBytesSQL is the bytes `?` (an account) holds pinned: each
// attachment it sent, its file and its thumbnail, and each group
// avatar file charged to it (migration 0279: the account that set
// it, as storage_stat measured it), counted once however many of its groups show
// it, until the release job drops the claim. One expression for the quota's
// read, the reservation's commit (attachment-reserve) and a group avatar's claim
// (ClaimGroupAvatarOps), so none can count differently. One placeholder.
const PinnedAttachmentBytesSQL = `(SELECT
	   (SELECT COALESCE(SUM(ma.file_size + COALESCE(ma.thumbnail_size, 0)), 0)
	      FROM message_attachments ma JOIN messages m ON m.message_id = ma.message_id
	     WHERE m.sender_id = q.u AND ma.unpinned_at IS NULL)
	 + (SELECT COALESCE(SUM(af.size_bytes), 0) FROM avatar_files af
	     WHERE af.charged_to = q.u AND af.owner LIKE 'conversation:%'
	       AND NOT EXISTS (SELECT 1 FROM avatar_files o
	                        WHERE o.cid = af.cid AND o.charged_to = af.charged_to
	                          AND o.owner LIKE 'conversation:%' AND o.owner < af.owner))
	  FROM (SELECT ? AS u) q)`

// SumStorageUsedBytes — currently-PINNED bytes the user is charged for: the
// attachments it sent and the group avatars it set (PinnedAttachmentBytesSQL).
// Source: `message_attachments` (file_size, and thumbnail_size: a thumbnail is an
// object of its own, measured when it was registered, migration 0273)
// and the group rows of `avatar_files` charged to the user (migration 0279);
// the legacy `attachments` pin table is dead
// (migration 0014). Quota = pinned bytes: `unpinned_at IS NULL`
// excludes retention/clear-freed rows so quota drops as space is reclaimed. No
// owner column — JOIN via messages.sender_id.
func SumStorageUsedBytes(userID string) int64 {
	var rows []struct {
		S int64 `json:"s"`
	}
	if err := DBQueryV2(
		`SELECT `+PinnedAttachmentBytesSQL+` AS s`,
		[]interface{}{userID}, &rows,
	); err != nil {
		panic("SumStorageUsedBytes query failed: " + err.Error())
	}
	if len(rows) != 1 {
		panic("SumStorageUsedBytes: expected exactly 1 aggregate row")
	}
	return rows[0].S
}

// SumReleasingBytes — the bytes of the user's sent attachments that a "Free up
// space" (storage.clear-attachments) has marked and the storage network has not
// yet released: still counted in SumStorageUsedBytes, and on their way out.
// Only a clearing whose job is still owed counts (fanout_owed): a job that was
// given up (maxJobAttempts) leaves its marks behind, and those bytes are not
// being released by anyone — the client must offer the button again, not wait
// on them for ever. Panics when it cannot read, like its sibling: an absent
// measurement is an error the client sees, never 0.
func SumReleasingBytes(userID string) int64 {
	var rows []struct {
		S int64 `json:"s"`
	}
	if err := DBQueryV2(
		`SELECT COALESCE(SUM(ma.file_size + COALESCE(ma.thumbnail_size, 0)),0) AS s FROM message_attachments ma
		 JOIN messages m ON m.message_id = ma.message_id
		 WHERE m.sender_id = ? AND ma.unpinned_at IS NULL AND ma.clearing_key IS NOT NULL
		   AND EXISTS (SELECT 1 FROM fanout_owed o WHERE o.change_key = ma.clearing_key AND o.kind = 'job')`,
		[]interface{}{userID}, &rows,
	); err != nil {
		panic("SumReleasingBytes query failed: " + err.Error())
	}
	if len(rows) != 1 {
		panic("SumReleasingBytes: expected exactly 1 aggregate row")
	}
	return rows[0].S
}

// storageJwt exchanges the namespace runtime key for a short-lived gateway JWT
// that carries the `storage` scope, so storage writes (unpin) satisfy the
// gateway's user-JWT requirement — a bare API key is rejected (gateway 0.122.79+ accepts this exchanged JWT on unpin, still
// enforcing namespace ownership).
//
// Cached for the lifetime of the function invocation: each command-mode WASM
// instance is fresh per invoke and runs well within the token's ~15min TTL, so
// a batch (e.g. prune-attachments) exchanges once and reuses it for every CID.
var cachedStorageJwt string

func storageJwt() (string, error) {
	if cachedStorageJwt != "" {
		return cachedStorageJwt, nil
	}
	base := GetSecret("STORAGE_GATEWAY_URL")
	key := GetSecret("STORAGE_NS_API_KEY")
	if base == "" || key == "" {
		return "", fmt.Errorf("storageJwt: missing STORAGE_GATEWAY_URL / STORAGE_NS_API_KEY secret")
	}
	resp := HTTPFetch("POST", base+"/v1/auth/token",
		map[string]string{"X-API-Key": key, "Content-Type": "application/json"}, "{}")
	if resp.Status < 200 || resp.Status >= 300 {
		body := resp.Body
		if len(body) > 160 {
			body = body[:160]
		}
		return "", fmt.Errorf("storageJwt: token exchange status %d: %s", resp.Status, body)
	}
	var out struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal([]byte(resp.Body), &out); err != nil || out.AccessToken == "" {
		return "", fmt.Errorf("storageJwt: could not parse access_token from exchange response")
	}
	cachedStorageJwt = out.AccessToken
	return cachedStorageJwt, nil
}

// UnpinCID drops a CID's cluster pin via the gateway's
// DELETE /v1/storage/unpin/:cid (namespace-isolated — the gateway resolves the
// namespace from X-API-Key). With orama's scheduled GC (0.122.67) the
// bytes are actually reclaimed within ~6h. Requires two namespace secrets:
// STORAGE_GATEWAY_URL (public gateway base, e.g. https://ns-<namespace>.<network domain>)
// and STORAGE_NS_API_KEY (the "ak_…:namespace" key). Public URL (not localhost)
// so it survives orama's pending http_fetch SSRF filter.
//
// Returns nil when the CID ends up absent from the cluster pinset — the only
// outcome that matters for reclaim: HTTP 200 (just unpinned), 404 (already
// gone), OR any status whose body says the pin "is not part of the pinset"
// (already GC'd / never pinned → the desired "not pinned" state already holds,
// so it's an idempotent success). orama currently wraps that IPFS-cluster 404
// in an OUTER 500 (a gateway bug, reported upstream), which is why we match
// the canonical marker rather than the outer status. Any OTHER non-2xx is a
// real error so the caller does NOT mark the row unpinned on a failed reclaim
// (it stays pinned / retries — never flip unpinned_at on a still-pinned CID,
// which would orphan the blob).
//
// `immediate` selects the reclaim TIMING, and every caller must state it
// (gateway ≥ 0.122.81):
//
//	true  — privacy delete ("delete for everyone" / "free up space"). Adds
//	        ?immediate=true so the blob is evicted from every node NOW instead
//	        of surviving until the next ~6h GC sweep. Without it a recipient can
//	        still download media the sender just deleted — the whole point of
//	        The gateway evicts only when NO other namespace still pins
//	        the CID (and kubo refuses to drop blocks of a pinned DAG), so shared
//	        content is never destroyed; the outcome is reported back as
//	        `evicted: true | partial | shared | skipped`, which we log because it
//	        is the only signal distinguishing "gone" from "kept, still shared".
//	false — routine reclaim (retention cron, quota GC). Eviction fans work out
//	        to every node in the cluster, so orama asks that it NOT be requested
//	        for unpins with no privacy deadline. The scheduled sweep is correct
//	        there.
//
// Deliberately a required parameter rather than a default or a second function:
// a new call site cannot be added without deciding which one it is, and getting
// it wrong is invisible at runtime (too eager = needless cluster-wide work; too
// lazy = media still fetchable after a privacy delete).
func UnpinCID(cid string, immediate bool) error {
	if !ValidCID(cid) {
		// Pasted into the URL below: anything but a content id could reshape
		// the request (`x?immediate=true`).
		return fmt.Errorf("unpin: not a content id: %q", cid)
	}
	base := GetSecret("STORAGE_GATEWAY_URL")
	key := GetSecret("STORAGE_NS_API_KEY")
	if base == "" || key == "" {
		return fmt.Errorf("unpin: missing STORAGE_GATEWAY_URL / STORAGE_NS_API_KEY secret")
	}
	// Storage now requires a real user JWT — a bare API key is rejected. Exchange the runtime key for a
	// storage-scoped JWT and send it as Bearer; X-API-Key still resolves the
	// namespace for ownership checks.
	jwt, err := storageJwt()
	if err != nil {
		return fmt.Errorf("unpin %s: %w", cid, err)
	}
	url := base + "/v1/storage/unpin/" + cid
	if immediate {
		url += "?immediate=true"
	}
	resp := HTTPFetch("DELETE", url,
		map[string]string{"X-API-Key": key, "Authorization": "Bearer " + jwt}, "")
	switch resp.Status {
	case 200, 404:
		// Eviction is best-effort on the gateway side: it never fails the 200,
		// it only reports what happened. So the `evicted` marker in the body is
		// the ONLY way to know whether a privacy delete actually reclaimed the
		// bytes or left them in place as shared content. Log it verbatim
		// (truncated) rather than parsing a shape we have not pinned down —
		// silence here would make a non-reclaiming privacy delete look identical
		// to a working one.
		if immediate {
			body := resp.Body
			if len(body) > 200 {
				body = body[:200]
			}
			LogInfo(fmt.Sprintf("unpin immediate cid=%s status=%d body=%q", cid, resp.Status, body))
		} else {
			// A replaced avatar's release is not immediate, and used
			// to leave no trace when it worked — "released" and "never ran"
			// read the same in the log. The status says a pin dropped (200)
			// from a pin already gone (404).
			LogInfo(fmt.Sprintf("unpin scheduled cid=%s status=%d", cid, resp.Status))
		}
		return nil
	default:
		// Idempotent: CID already not in the pinset = reclaim goal satisfied.
		if strings.Contains(resp.Body, "not part of the pinset") {
			return nil
		}
		// A cid this namespace holds no pin of (a client wrote it into an
		// avatar or an attachment row): nothing of ours to release, and no
		// retry changes that — never a job failing forever.
		if resp.Status == 403 && strings.Contains(resp.Body, "CID not owned by namespace") {
			// Said loudly: it is also what a storage key of ANOTHER namespace
			// answers, and then every unpin of ours is skipped this way.
			LogError("unpin: not this namespace's pin, nothing to release cid=" + cid)
			return nil
		}
		body := resp.Body
		if len(body) > 160 {
			body = body[:160]
		}
		return fmt.Errorf("unpin %s: status %d: %s", cid, resp.Status, body)
	}
}

// Idempotency: clientwrite.go.

// ContactFeedTopicsForUser returns the per-user digest topic of everyone who
// shares an active conversation with userID, excluding userID itself.
//
// THE DIGEST, NOT THE CONVERSATION. `conversation/<id>` is subscribed only
// while that chat is OPEN (useChatSubscriptions subscribes on mount and
// unsubscribes on unmount); `user/<uid>/feed` is one of the topics every
// client subscribes at boot and holds for the whole session. An announcement
// that must reach someone who is not looking at a particular chat — a device
// joining or leaving an account, which their contacts need to see — therefore
// belongs on the digest. Sent to the conversation instead, it arrived only for
// whoever happened to have that chat open, and everyone else kept a
// verification badge describing a device set that had moved.
//
// It is also the narrower channel of the two: a per-user digest tells
// exactly the one person, without tying the event to a conversation.
func ContactFeedTopicsForUser(userID string) []string {
	topics, _ := ContactFeedTopicsForUserStrict(userID)
	return topics
}

// ContactFeedTopicsForUserStrict is ContactFeedTopicsForUser that says when
// the read failed. "No contacts" and "could not find out" are different facts:
// the roster functions refuse to announce a device change to nobody because a
// lookup failed, rather than report it as delivered.
func ContactFeedTopicsForUserStrict(userID string) ([]string, bool) {
	if userID == "" {
		return nil, true
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(
		`SELECT DISTINCT cpp.user_id AS user_id
		   FROM conversation_participants cpr
		   JOIN conversation_participants cpp
		     ON cpp.conversation_id = cpr.conversation_id
		  WHERE cpr.user_id = ?
		    AND cpr.left_at IS NULL
		    AND cpp.left_at IS NULL
		    AND cpp.user_id != ?`,
		[]interface{}{userID, userID},
		&rows,
	) {
		return nil, false
	}
	topics := make([]string, 0, len(rows))
	for _, r := range rows {
		if r.UserID != "" {
			topics = append(topics, "user/"+r.UserID+"/feed")
		}
	}
	return topics, true
}
