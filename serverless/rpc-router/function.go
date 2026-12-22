// rpc-router — persistent WebSocket entry point.
//
// One Wazero instance per WebSocket connection. The host calls our exports:
//
//	ws_open(payload, len)  → uint32  // 0 = accept, 1 = reject
//	ws_frame(payload, len) → uint32  // 0 = ok, 1 = close
//	ws_close(reason, len)  → void
//
// Plus orama_alloc / malloc, which the host uses to write input bytes into
// our linear memory before each export call. See:
//
//	core/pkg/serverless/persistent/instance.go (in the Orama repo)
//
// Wire protocol (subset implemented):
//
//	client → server frames:
//	  { kind: "ping" }
//	  { kind: "subscribe",   id, topics: [...] }
//	  { kind: "unsubscribe", id, topics: [...] }
//	  { kind: "rpc",         id, op, payload, idempotency_key?, timeout_ms? }
//	  (rpc and subscribe also carry device_id — see deviceRefused)
//	  { kind: "resume",      id, since: { topic: seq } }   (legacy: acknowledged, never replayed)
//	  (a socket opened with a door capability may send `ping` and `rpc` of
//	  the door's ops, nothing else — see "THE DOOR SOCKET" in doors.go)
//	server → client frames:
//	  { kind: "pong" }
//	  { kind: "rpc_result",  id, ok: true,  result }
//	  { kind: "rpc_error",   id, ok: false, error: { code, message, retryable, details? } }
//	  { kind: "event",       topic, seq, type, data, server_timestamp }
//	  { kind: "resume_complete",  topic, up_to_seq }   (echoes the client's cursor)
//
// v0 scaffold:
//   - ping/pong, subscribe, unsubscribe → IMPLEMENTED via ws_pubsub_bridge
//   - rpc dispatch → returns rpc_error "NOT_IMPLEMENTED" until we have a
//     function-invoke host helper or settle on http_fetch self-dispatch.
//   - resume → acknowledged at the client's cursor, never replayed: catch-up
//     is `sync.deltas`, where the join and device floors live (handleResume).
//
// Reference: src/infrastructure/sync/WsRpcClient.ts (client-side counterpart)
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"unsafe"

	oh "anchat/serverless/oramahost"
)

// Per-connection state. One Wazero instance per WS, so package globals live
// for the lifetime of this socket and reset on the next connection.
var (
	clientID  string
	namespace string
	wallet    string
	// callerUserID is the resolved user_id for this socket's wallet, computed
	// once at ws_open. Used to authorize subscribe topics (S2 fix).
	callerUserID string
	// removedDevice is a device this connection named and the account had
	// removed. Kept for the connection: a revocation is final, so it is asked
	// once, not on every frame after the first refusal.
	removedDevice string
	// capSocket: this socket was opened with a capability (a door into a
	// mailbox), not a credential. capGrant is what it grants.
	capSocket bool
	capGrant  oh.CapabilityGrant
	// doorMintAtMs: when this socket's recent door.mint frames came, for the
	// per-socket limit (doorMintRefused).
	doorMintAtMs []int64
	// relayAtMs: when this door socket's recent mailbox.relay frames came,
	// for its per-socket limit (relayRefused). Memory only: nothing
	// of a relay is stamped at rest per door.
	relayAtMs []int64
	// retainedAllocs keeps the buffers the host allocated through orama_alloc
	// alive while the export call that uses them runs (releaseAllocs).
	retainedAllocs [][]byte
)

// _ = main — TinyGo target=wasi requires it but the host never calls _start
// on persistent functions. Body intentionally empty.
func main() {}

// orama_alloc is invoked by the host to reserve `size` bytes in our linear
// memory, which it then writes: the input of each export call, just before it
// (persistent.Instance.callExport), and the answer of each host call the
// export makes, during it (execution.Executor.WriteToGuest). We return a
// stable pointer by retaining the slice.
//
//go:wasmexport orama_alloc
func oramaAlloc(size uint32) uint32 {
	if size == 0 {
		return 0
	}
	buf := make([]byte, size)
	retainedAllocs = append(retainedAllocs, buf)
	return uint32(uintptr(unsafe.Pointer(unsafe.SliceData(buf))))
}

// releaseAllocs lets go of every buffer the host allocated, when the export
// that used them returns. They used to be kept for the
// socket's life: every frame and every host call's answer, so a socket that
// lived long enough reached the memory ceiling, orama_alloc trapped, and the
// socket was dead.
//
// WHY NOTHING IS FREED EARLY.
//   - The host: an export's input is allocated and written just before the
//     call and never read after it (callExport: alloc, write, call, return),
//     and a host call's answer is written into a buffer it allocates during
//     the call and hands to the export, never touching it again. Calls into
//     the module are serialised (callMu), so no other call is using a buffer
//     when an export returns.
//   - This module: the bytes of these buffers are read in place — the input
//     by readPayload, a host call's answer by readGuestBuffer (unsafe.String,
//     no copy) — and nothing that outlives the export holds them. Every
//     per-socket value is a COPY: decoded by encoding/json (clientID,
//     namespace, wallet, removedDevice, capGrant, the topics of
//     privateBridged, the minimum builds), read from a decoded database row
//     (callerUserID), built by concatenation, or a number. A new global set
//     from a host call's string or a frame's bytes must copy it the same way
//     (TestReleaseAllocs_*).
func releaseAllocs() {
	for i := range retainedAllocs {
		retainedAllocs[i] = nil
	}
	retainedAllocs = retainedAllocs[:0]
}

// readPayload reconstructs the byte slice the host wrote at (ptr, length).
func readPayload(ptr uint32, length uint32) []byte {
	if length == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(uintptr(ptr))), length)
}

// wsOpenInput mirrors persistent.WSOpenInput on the host side.
type wsOpenInput struct {
	ClientID  string            `json:"client_id"`
	Wallet    string            `json:"wallet,omitempty"`
	Namespace string            `json:"namespace"`
	Headers   map[string]string `json:"headers,omitempty"`
}

// ws_open is called once per WebSocket upgrade. Return 0 to accept, 1 to
// reject (the host then closes the socket with reason "rejected_by_open").
//
//go:wasmexport ws_open
func wsOpen(ptr, length uint32) uint32 {
	defer releaseAllocs()
	return openPayload(readPayload(ptr, length))
}

// openPayload decodes the host's ws_open input and decides the upgrade.
func openPayload(payload []byte) uint32 {
	var in wsOpenInput
	if err := json.Unmarshal(payload, &in); err != nil {
		oh.LogError("rpc-router: ws_open invalid JSON: " + err.Error())
		return 1
	}
	return openSocket(in)
}

// openSocket decides a socket's upgrade from what the host said of it.
func openSocket(in wsOpenInput) uint32 {
	if in.ClientID == "" || in.Namespace == "" {
		oh.LogError("rpc-router: ws_open missing client_id or namespace")
		return 1
	}
	clientID = in.ClientID
	namespace = in.Namespace
	if grant, isCap := oh.CallerCapability(); isCap {
		return openDoorSocket(in, grant)
	}
	wallet = in.Wallet
	// A failed lookup leaves the id empty and is asked again on the next
	// frame (accountMissing): it is not the same fact as "no account".
	callerUserID, _ = resolveUserID(wallet)
	loadMinimumBuilds()
	oh.LogInfo("rpc-router: ws_open accepted client=" + clientID + " ns=" + namespace)
	return 0
}

// The oldest build the namespace admits, per platform, from
// `app_min_builds` (migration 0139; set by the admin-only `app-min-build`,
// `pnpm min-build`): a whole number, 0 for none. Read at ws_open, again
// once a minute — a minimum raised reaches the sockets already open — and on
// every frame while it is not known. Two facts, two answers, never "no
// minimum" (which would admit the very builds it was set to stop):
//   - a table that does not hold a row per platform is a misconfigured
//     namespace (NAMESPACE_MISCONFIGURED: a queued write waits, without
//     spending an attempt, for an admin to set it);
//   - a read that failed is the database not answering now: the minimums
//     read before stay held, and a socket that has none yet is answered
//     STORAGE_ERROR (retryable, as any write the database did not take).
var (
	minimumBuilds = map[string]int64{}
	// Not read until ws_open (or the first frame) reads it: never "no minimum".
	minimumBuildsBroken = "the minimum builds were not read yet"
	minimumsUnread      = true
	minimumsReadAtMs    int64
)

const minimumRecheckMs = 60_000

func loadMinimumBuilds() {
	minimumsReadAtMs = oh.NowMillis()
	var rows []struct {
		Platform string `json:"platform"`
		MinBuild int64  `json:"min_build"`
	}
	if err := oh.DBQueryV2(`SELECT platform, min_build FROM app_min_builds`, nil, &rows); err != nil {
		oh.LogError("rpc-router: app_min_builds read failed: " + err.Error())
		// What was read before stays held; a socket with nothing read yet
		// waits for the database, it is not told the namespace is wrong.
		if minimumBuildsBroken != "" {
			minimumsUnread = true
		}
		return
	}
	minimumsUnread = false
	read := map[string]int64{}
	for _, r := range rows {
		if (r.Platform == "ios" || r.Platform == "android") && r.MinBuild >= 0 {
			read[r.Platform] = r.MinBuild
		}
	}
	if len(read) != 2 {
		minimumBuilds, minimumBuildsBroken = map[string]int64{}, "app_min_builds does not hold a minimum for ios and android"
		return
	}
	minimumBuilds, minimumBuildsBroken = read, ""
}

// sentOnAnyBuild are the two ways out a user keeps on every build: removing a
// device — a stolen phone, from whichever phone is at hand, however old its
// build — and erasing the account, with the reads they are made from: the
// roster chain a removal and a vanish are signed on, and whether a vanish
// landed. Both reads are already open to a removed device
// (oh.OpOpenToRemovedDevice). The client's SENT_ON_ANY_BUILD names the same.
var sentOnAnyBuild = map[string]bool{
	"device.revoke":         true,
	"account.vanish":        true,
	"roster.chain":          true,
	"account.vanish-status": true,
}

// buildRefused answers a frame from a build older than the namespace admits,
// and reports whether it did. The build is the client's own word: attestation proves the app genuine, and a genuine old build states its
// own number — the one way to hold iOS 26 and older, whose attestation signs
// no version. A frame that states no build, or no platform, is held to the
// highest minimum: an old build that predates stating one is exactly what the
// minimum is for.
func buildRefused(f inboundFrame) bool {
	if f.Kind == "rpc" && sentOnAnyBuild[f.Op] {
		return false
	}
	if minimumBuildsBroken != "" || oh.NowMillis()-minimumsReadAtMs >= minimumRecheckMs {
		loadMinimumBuilds()
	}
	if minimumBuildsBroken != "" && minimumsUnread {
		sendError(f.ID, "STORAGE_ERROR", "the namespace's minimum app build cannot be read now", true)
		return true
	}
	if minimumBuildsBroken != "" {
		sendError(f.ID, "NAMESPACE_MISCONFIGURED", "the namespace's minimum app build is misconfigured: "+minimumBuildsBroken, true)
		return true
	}
	minimum, known := minimumBuilds[f.AppPlatform]
	if !known {
		for _, n := range minimumBuilds {
			if n > minimum {
				minimum = n
			}
		}
	}
	if minimum == 0 {
		return false
	}
	if build, err := strconv.ParseInt(f.AppBuild, 10, 64); err == nil && build >= minimum {
		return false
	}
	sendError(f.ID, "APP_UPDATE_REQUIRED", "this build is older than the namespace admits", false)
	return true
}

// resolveUserID maps this socket's wallet (JWT subject) to its user_id, the
// identity the topic-authorization check (oh.TopicAccess) expects — by the
// account's Solana address alone (oh.IdentityUserID).
// ok is false when the lookup itself failed; ("", true) is an answer — this
// wallet belongs to no account.
func resolveUserID(w string) (string, bool) {
	return oh.IdentityUserID(w)
}

// opOpenWithoutAccount is the one call a socket whose wallet maps to no
// account may make: learning that its account was vanished, and verifying the
// signed statement that says so.
const opOpenWithoutAccount = "account.vanish-status"

// accountMissing answers a frame from a wallet that maps to no account, and
// reports whether it did.
//
// Every function resolves its caller through the wallet, so each one refused
// such a socket with AUTH_REQUIRED — the same answer as an expired session.
// The client froze its connection waiting for a refresh that could never help,
// and a device whose account was vanished from another device sat signed in,
// unable even to connect (seen on a phone). "Your session is invalid"
// and "your account does not exist" are two facts: this is the second one's
// name, said once, here, before any function is asked.
func accountMissing(f inboundFrame) bool {
	if wallet == "" || callerUserID != "" {
		return false
	}
	// Asked again: the lookup at open may have failed, and an account created
	// after the socket opened must not be refused for the rest of it.
	id, ok := resolveUserID(wallet)
	if !ok {
		oh.LogError("rpc-router: account lookup failed client=" + clientID)
		sendError(f.ID, "STORAGE_ERROR", "account lookup failed", true)
		return true
	}
	if id != "" {
		callerUserID = id
		return false
	}
	if f.Kind == "rpc" && f.Op == opOpenWithoutAccount {
		return false
	}
	sendError(f.ID, "ACCOUNT_NOT_FOUND", "no account exists for this wallet", false)
	return true
}

// isPrivateEventTopic reports whether a topic is one only its reader may hear,
// so the subscribe gate must check who asks (oh.TopicAccess):
//
//   - conversation/<id> — the conversation's events, for its members.
//   - group/<id>/admins — the group's bans and join requests, for its owner and
//     admins.
//   - user/<uid>/… — EVERY topic under a user, for that user alone. Among them
//     the user's call-signal inbox, `user/<uid>/call-signal`, where
//     signaling-relay delivers a call's frames to each current party.
//
// It used to name only user/<uid>/feed|settings|account, so any signed-in
// account could subscribe to another's /blocks (whom they block, live),
// /requests (who asks to join their groups), /devices, /profile and /calls
// (their incoming call invitations). Every
// client subscribes to its OWN user topics only; a call to someone else is
// published through the signaling relay, never by subscribing to theirs.
//
// A user's presence is no topic any more: a contact polls
// it on the door it holds (`door.presence`), and a subscription to the old
// presence topic is refused as no topic.
func isPrivateEventTopic(topic string) bool {
	// A group's admins' topic, where its bans and join requests ride: its current owner and admins alone (oh.TopicAccess). It was
	// refused here as "not a topic", so an admin's device learned of a request
	// only on its next pull, never live.
	if oh.GroupAdminsTopicOf(topic) != "" {
		return true
	}
	if strings.HasPrefix(topic, "conversation/") {
		// conversation/<id> (the events feed) = exactly one segment after the
		// prefix; conversation/<id>/call and friends carry a further "/".
		return !strings.Contains(strings.TrimPrefix(topic, "conversation/"), "/")
	}
	return strings.HasPrefix(topic, "user/")
}

// isRetiredCallTopic reports whether a topic is a call's own, `call/…`, which
// nobody subscribes to any more. It was shared by every party's
// socket and checked once, at the subscribe: the bridge then lived
// as long as the socket, on the node holding it, where no function can reach
// it — so a party whose partyhood ended kept hearing the call. A call's frames
// now reach each current party's own inbox, decided when each is sent
// (signaling-relay). A subscription to one is refused, by its own name.
func isRetiredCallTopic(topic string) bool {
	return strings.HasPrefix(topic, "call/")
}

// THERE IS NO SHARED TOPIC. `users/global`
// was the one topic every signed-in socket could hear — every profile edit, tier
// and vanish — and it is closed: no function publishes on it, and a subscription
// to it is refused like any other name that is no topic. Presence is not shared
// either: it is read through a door (`door.presence`).
//
// EVERYTHING THAT IS NOT A PRIVATE EVENT TOPIC IS REFUSED. The server's own
// push-trigger topics — `messages:new`, `badges:cursor-advanced`,
// `calls:invite`, `requests:*` — were bridged to any socket that asked, and
// carry who writes to, reads in, or calls into which conversation, live. No client subscribes to them; the triggers
// that consume them are registered server-side and never pass through here.

// Why a subscription was refused, named per topic in the answer's `reasons`: three facts, never one list. `refused` stays the list of
// every refused topic, which is what the client re-takes once it may read one.
const (
	// reasonNotAReader: a topic only its reader may hear, and the caller is
	// not one (not a member, another user's, not a DM peer).
	reasonNotAReader = "not_a_reader"
	// reasonCallTopicRemoved: a call's own topic — there is none any more; its
	// frames arrive on the caller's call-signal inbox.
	reasonCallTopicRemoved = "call_topic_removed"
	// reasonNotATopic: no client subscribes to it.
	reasonNotATopic = "not_a_topic"
)

// inboundFrame is the union of every {kind} we accept on the wire. JSON
// unmarshal into a single struct + dispatch on Kind keeps the parse path
// allocation-free.
type inboundFrame struct {
	Kind  string `json:"kind"`
	ID    string `json:"id,omitempty"`
	Op    string `json:"op,omitempty"`
	Topic string `json:"topic,omitempty"`
	// Lists / maps used by subscribe / unsubscribe / resume.
	Topics  []string          `json:"topics,omitempty"`
	Since   map[string]uint64 `json:"since,omitempty"`
	Payload json.RawMessage   `json:"payload,omitempty"`
	// The device this frame is sent from — the id of its key set, stated by
	// the client on every frame. Empty before the device has one.
	DeviceID string `json:"device_id,omitempty"`
	// The build the client runs and its platform, stated on every frame: held to the namespace's minimum (buildRefused).
	AppBuild    string `json:"app_build,omitempty"`
	AppPlatform string `json:"app_platform,omitempty"`
}

// ws_frame is called once per inbound frame. Return 0 to keep the
// connection open, 1 to request close.
//
//go:wasmexport ws_frame
func wsFrame(ptr, length uint32) uint32 {
	defer releaseAllocs()
	return framePayload(readPayload(ptr, length))
}

// framePayload decodes one inbound frame and serves it.
func framePayload(payload []byte) uint32 {
	var in inboundFrame
	if err := json.Unmarshal(payload, &in); err != nil {
		sendError("", "BAD_FRAME", "invalid JSON: "+err.Error(), false)
		// Don't close the socket on a single bad frame — the client retries.
		return 0
	}
	serveFrame(in)
	return 0
}

// serveFrame serves one parsed inbound frame.
func serveFrame(in inboundFrame) {
	// A door socket is served its two frames and nothing else, before any of
	// what a credential socket is asked (THE DOOR SOCKET).
	if capSocket {
		handleDoorFrame(in)
		return
	}

	// On EVERY frame, not only a ping: a client that never pings must not keep
	// a bridge its membership, role or relationship no longer allows. At most once a minute, so the cost is one
	// batched read a minute.
	recheckPrivateBridges()

	switch in.Kind {
	case "ping":
		send(map[string]string{"kind": "pong"})
	case "subscribe":
		if buildRefused(in) || accountMissing(in) || deviceRefused(in) {
			return
		}
		handleSubscribe(in)
	case "unsubscribe":
		handleUnsubscribe(in)
	case "resume":
		handleResume(in)
	case "rpc":
		if buildRefused(in) || accountMissing(in) || deviceRefused(in) || suspensionRefused(in) {
			return
		}
		handleRPC(in)
	default:
		sendError(in.ID, "BAD_FRAME", "unknown kind: "+in.Kind, false)
	}
}

// ws_close is invoked once when the host tears the connection down. Best
// effort logging — any error here can't propagate.
//
//go:wasmexport ws_close
func wsClose(ptr, length uint32) {
	defer releaseAllocs()
	reason := string(readPayload(ptr, length))
	oh.LogInfo("rpc-router: ws_close client=" + clientID + " reason=" + reason)
	// The host invalidates the (clientID, *) bridge entries on disconnect;
	// no per-topic unbridge needed here.
}

// deviceRefused answers a frame from a device its account removed — or one
// still waiting for approval, or denied, or named by a session it is
// not bound to (oh.CallerDeviceStanding) — and reports whether it did
// (oh.ConnectionRefusal). Every call and every
// subscription passes here: a removed phone could otherwise still change a
// group's settings, delete conversations, reach the wallet and vanish — all
// of it through functions that never asked which device was calling. A frame naming no device from a session bound to none (not
// provisioned yet) is not asked about, and neither is the one call a removed
// device learns its removal by.
func deviceRefused(f inboundFrame) bool {
	if accountDeviceRefused(f) {
		return true
	}
	// Then the gateway's own question, for every frame the account's rules let
	// through: a session it holds restricted (a device the namespace has yet to
	// admit) is served the calls open to it and nothing else. The
	// router carries that socket, and what it does itself — bridging a topic —
	// is no function hop the gateway would refuse. After the account's rules,
	// not before: a device no roster lists is told DEVICE_PENDING, the fact the
	// client waits on; this one is the other fact (the roster lists the device, or
	// names none, and the gateway has not opened the session yet).
	op := ""
	if f.Kind == "rpc" {
		op = f.Op
	}
	if code, message, refused := oh.PendingSessionRefusal(op); refused {
		// Retryable: a refresh after the approval ends it, and the client does one.
		sendError(f.ID, code, message, true)
		return true
	}
	return false
}

// suspensionRefused answers a call of a suspended account that is not open to
// one, and reports whether it did. After the device's
// checks, on rpc frames only: a subscription is never gated (reading is open),
// and a socket with no account has no suspension to ask about. The open list is
// asked FIRST, so an open op costs no read (oh.OpOpenToSuspended). Of the ops
// judged by what they carry, `door.mint` is judged by its kind in
// handleDoorMint, `intro.issue` by its purpose in intro-issue, and
// `participant.remove` here: leaving (the caller is the target) is open,
// removing someone else is not.
func suspensionRefused(f inboundFrame) bool {
	fn := opToHandlerName(f.Op)
	if callerUserID == "" || oh.OpOpenToSuspended(fn) {
		return false
	}
	switch fn {
	case fnDoorMint, fnIntroIssue:
		return false
	case fnParticipantRemove:
		if removesItself(f.Payload) {
			return false
		}
	}
	return refusedAsSuspended(f)
}

// The functions a suspension judges by payload (oh.OpJudgedByPayloadWhenSuspended).
const (
	fnDoorMint          = "door-mint"
	fnIntroIssue        = "intro-issue"
	fnParticipantRemove = "participant-remove"
)

// removesItself: a participant.remove whose target is the caller — a leave.
// A payload that does not read is no leave (the function refuses it anyway).
func removesItself(payload json.RawMessage) bool {
	var p struct {
		TargetUserID string `json:"target_user_id"`
	}
	if len(payload) == 0 || json.Unmarshal(payload, &p) != nil {
		return false
	}
	return p.TargetUserID != "" && p.TargetUserID == callerUserID
}

// refusedAsSuspended reads whether a suspension holds for this socket's
// account and, when one does, answers ACCOUNT_SUSPENDED (never retryable: the
// lift is an event the device hears). A read that failed is STORAGE_ERROR,
// retryable: never "not suspended".
func refusedAsSuspended(f inboundFrame) bool {
	holds, ok := oh.CallerSuspended(callerUserID)
	if !ok {
		oh.LogError("rpc-router: suspension lookup failed client=" + clientID)
		sendError(f.ID, "STORAGE_ERROR", "suspension lookup failed", true)
		return true
	}
	if !holds {
		return false
	}
	sendErrorDetails(f.ID, oh.CodeAccountSuspended, oh.AccountSuspendedMessage, false,
		reasonDetails(oh.ReasonAccountSuspended))
	return true
}

// accountDeviceRefused is the account's side of deviceRefused: the device this
// frame names (or its session is bound to) against the account's roster.
func accountDeviceRefused(f inboundFrame) bool {
	if callerUserID == "" {
		return false
	}
	// A frame that names no device is sent from the session's own all the
	// same: a session bound to a device is judged as that device (a removed
	// one's binding is kept), whatever it leaves out. A session bound to none
	// names nothing yet — a phone still provisioning.
	if f.DeviceID == "" {
		own, ok := oh.SessionDeviceOf(callerUserID, "none")
		if !ok {
			oh.LogError("rpc-router: session device lookup failed client=" + clientID)
			sendError(f.ID, "STORAGE_ERROR", "device standing lookup failed", true)
			return true
		}
		if own == "" {
			return false
		}
		f.DeviceID = own
	}
	// An op is a call's alone; a subscription is asked about under none.
	op := ""
	if f.Kind == "rpc" {
		op = f.Op
	}
	// Before the cache below: a device already known to be removed must still
	// be able to read the roster that says so.
	if oh.OpOpenToRemovedDevice(op) {
		return false
	}
	if f.DeviceID == removedDevice {
		sendError(f.ID, "DEVICE_REVOKED", "this device was removed from your account", false)
		return true
	}
	standing, ok := oh.CallerDeviceStanding(callerUserID, f.DeviceID, "none")
	code, message, retryable, refused := oh.ConnectionRefusal(op, standing, ok)
	if !refused {
		return false
	}
	// Only a removal is remembered for the connection: it is final. A device
	// waiting for approval (DEVICE_PENDING) becomes a device the moment a
	// roster lists it, and must be asked again on its next frame. Only a
	// failed lookup is logged as one — a pending or denied device is an
	// answer, not a fault.
	switch code {
	case "DEVICE_REVOKED":
		removedDevice = f.DeviceID
	case "STORAGE_ERROR":
		oh.LogError("rpc-router: device standing lookup failed client=" + clientID)
	}
	sendError(f.ID, code, message, retryable)
	return true
}

// handleSubscribe bridges every requested topic this caller may read, then
// answers which ones it did NOT, by name.
//
// THE ANSWER SAYS WHAT WAS DONE. A topic the caller may not read
// was skipped and the answer still listed it as subscribed, so "bridged" and
// "refused" were the same reply. A member re-admitted to a group opened it
// before their acceptance landed: the subscription was refused, the client was
// told it held, and it never asked again — nothing published on that topic
// reached the device, a key handed over to it included, until the chat was
// opened afresh. The client re-takes a refused
// subscription once it learns it is a member, which it can only do if it is
// told the subscription was refused.
//
//   - subscribed: bridged now
//   - refused:    the caller may not read it (not a participant, not theirs),
//     each named in `reasons` (not_a_reader, call_topic_removed, not_a_topic)
//   - failed:     could not be done — the membership read or the bridge itself
//     failed; retryable, and never reported as a refusal
func handleSubscribe(f inboundFrame) {
	// A bounded frame: the client sends its topics in frames
	// of at most this many (WsRpcClient), and a frame past it is refused whole,
	// before anything is read.
	if len(f.Topics) > maxTopicsPerSubscribe {
		sendError(f.ID, "BAD_FRAME", "a subscribe names at most "+strconv.Itoa(maxTopicsPerSubscribe)+" topics", false)
		return
	}
	subscribed := []string{}
	refused := []string{}
	reasons := map[string]string{}
	failed := []string{}
	// Every topic in the frame is judged from ONE batched read of what the
	// caller may hear (oh.ReadReadableTopics), made only when
	// the frame names a topic that needs it: a reconnect re-sends every topic,
	// and a read each, in turn, on this single-threaded socket held up
	// everything behind them.
	var readable oh.ReadableTopics
	read, readOk := false, false
	topicAccess := func(topic string) (bool, bool) {
		if !oh.NeedsRead(callerUserID, topic) {
			return oh.TopicAccess(callerUserID, topic)
		}
		if !read {
			readable, readOk = oh.ReadReadableTopics(callerUserID)
			read = true
		}
		if !readOk {
			return false, false
		}
		return readable.Allows(topic), true
	}
	for _, topic := range f.Topics {
		if topic == "" {
			continue
		}
		// Gate the topics only their reader may hear (isPrivateEventTopic). A
		// user's own calls topic and call-signal inbox are theirs alone, like
		// every topic under a user.
		if isRetiredCallTopic(topic) {
			refused = append(refused, topic)
			reasons[topic] = reasonCallTopicRemoved
			continue
		}
		if isPrivateEventTopic(topic) {
			allowed, ok := topicAccess(topic)
			if !ok {
				failed = append(failed, topic)
				continue
			}
			if !allowed {
				refused = append(refused, topic)
				reasons[topic] = reasonNotAReader
				continue
			}
		} else {
			// Not a topic any client subscribes to (isPrivateEventTopic): refused
			// by name, never bridged.
			refused = append(refused, topic)
			reasons[topic] = reasonNotATopic
			continue
		}
		if !oh.WSPubSubBridge(clientID, topic) {
			failed = append(failed, topic)
			continue
		}
		if oh.IsRevocableTopic(callerUserID, topic) {
			privateBridged[topic] = true
		}
		subscribed = append(subscribed, topic)
	}
	if len(failed) == 0 {
		sendResult(f.ID, map[string]interface{}{
			"subscribed": subscribed,
			"refused":    refused,
			"reasons":    reasons,
		})
		return
	}
	details, _ := json.Marshal(map[string]interface{}{
		"subscribed": subscribed,
		"refused":    refused,
		"reasons":    reasons,
		"failed":     failed,
	})
	sendErrorDetails(f.ID, "SUBSCRIBE_FAILED", "failed to bridge "+joinComma(failed), true, details)
}

// handleUnsubscribe is the inverse: tear bridges down + ack.
func handleUnsubscribe(f inboundFrame) {
	for _, topic := range f.Topics {
		if topic == "" {
			continue
		}
		oh.WSPubSubUnbridge(clientID, topic)
		delete(privateBridged, topic)
	}
	sendResult(f.ID, map[string]interface{}{
		"unsubscribed": f.Topics,
	})
}

// handleRPC dispatches a kind:"rpc" frame to the matching serverless
// function via the function_invoke host fn and forwards the result back
// to the client as rpc_result or rpc_error.
//
// op-name convention: "message.create" → "message-create" (mirror of
// HttpRpcClient.opToHandlerName so clients can use the same op string
// regardless of transport).
func handleRPC(f inboundFrame) {
	if f.Op == "" {
		sendError(f.ID, "BAD_FRAME", "rpc frame requires op", false)
		return
	}
	payload := []byte(f.Payload)
	if len(payload) == 0 {
		payload = []byte("{}")
	}
	// `__reply_id`, `__cap` and `__doors` are the router's alone: a client's
	// own reply id would make the handler answer on the socket with an id of
	// the client's choosing, and a client's own grant or doors would be read as
	// what the gateway granted and minted.
	payload = withoutReserved(payload)
	switch f.Op {
	case opDeposit, opRelay:
		// A deposit (and a call frame relayed like one) is made through
		// a door, on the socket the door opened: on a credential socket it would
		// carry the sender's account beside the recipient's mailbox — the pair
		// the delivery plane exists not to hold.
		sendError(f.ID, "DEPOSIT_NEEDS_CAP_SOCKET", "a deposit is sent on a door socket", false)
		return
	case opDoorKeys, opDoorProfile, opDoorPresence:
		// A read of a door's account, likewise: on a credential socket
		// it would say "account A read the keys behind B's door".
		sendError(f.ID, "DOOR_OP_NEEDS_CAP_SOCKET", "a door's account is read on its door socket", false)
		return
	case opDoorMint:
		handleDoorMint(f, payload)
		return
	case opCallCapMint:
		handleCallCapMint(f, payload)
		return
	}
	if callCapSocketOps[f.Op] {
		// A group call's seat op runs on a call-cap socket, which
		// carries no account: here it would name the seat's person.
		sendError(f.ID, "SEAT_OP_NEEDS_CAP_SOCKET", "a group call's seat op is sent on a call-cap socket", false)
		return
	}
	if f.Op == opTurnCredentials {
		// A TURN credential is minted on a TURN-cap socket, which
		// carries no account and draws a random subject per credential: here it
		// would be the account's, and link every call it makes. One path only.
		sendError(f.ID, "TURN_NEEDS_CAP_SOCKET", "a TURN credential is minted on a TURN-cap socket", false)
		return
	}
	dispatch(f, payload)
}

// dispatch sends a frame's payload (its reserved fields already the router's)
// to the op's function, and forwards what it answers.
func dispatch(f inboundFrame, payload []byte) {
	handler := opToHandlerName(f.Op)

	// Async fast-path: for every op but the roster writers
	// (runsInOrder), dispatch the handler
	// CONCURRENTLY so this per-connection wazero instance isn't frozen for the
	// handler's full runtime (the head-of-line block behind a ~6s write). The
	// handler inherits this WS client id and ws_sends its own reply keyed to
	// f.ID (injected as __reply_id). On backpressure we fall through to the
	// synchronous path below.
	if f.ID != "" && !runsInOrder[f.Op] {
		if withID := injectReplyID(payload, f.ID); withID != nil {
			if oh.FunctionInvokeAsync(handler, withID) {
				return
			}
			// Not accepted. The gateway's rate limit is answered by name, and
			// the call is not made again here: a synchronous second try would be
			// charged to the same limit and refused the same way. Anything else
			// (backpressure) falls through to the synchronous call, as before.
			// MUTATION: fall through on a rate limit — a second charge, and the
			// client reads INVOKE_FAILED where the gateway named a wait.
			if answeredGatewayRefusal(f, "dispatch") {
				return
			}
		}
	}

	out := oh.FunctionInvoke(handler, payload)
	if out == nil {
		if answeredGatewayRefusal(f, "invoke") {
			return
		}
		// Host returned 0 — function not found, unauthorized, or runtime
		// failure. Surface as retriable so the client may fall back to the
		// HTTP transport on next attempt.
		sendError(f.ID, "INVOKE_FAILED",
			"function_invoke failed for op="+f.Op, true)
		return
	}

	// Functions ack with {"ok": true|false, "result"|"error": ...}. Forward
	// each shape to the matching frame kind. Any other shape (raw payload,
	// non-JSON) is treated as an opaque rpc_result.
	var env struct {
		Ok     bool            `json:"ok"`
		Result json.RawMessage `json:"result,omitempty"`
		Error  *struct {
			Code      string          `json:"code"`
			Message   string          `json:"message"`
			Retryable bool            `json:"retryable"`
			Details   json.RawMessage `json:"details,omitempty"`
		} `json:"error,omitempty"`
	}
	if err := json.Unmarshal(out, &env); err != nil {
		// Pass raw bytes through as a string-typed result.
		sendResult(f.ID, string(out))
		return
	}
	if env.Ok {
		var result interface{}
		if len(env.Result) > 0 {
			_ = json.Unmarshal(env.Result, &result)
		}
		sendResult(f.ID, result)
		return
	}
	// Function reported a domain error.
	code := "FUNCTION_ERROR"
	msg := "function returned ok=false"
	retriable := false
	var details json.RawMessage
	if env.Error != nil {
		if env.Error.Code != "" {
			code = env.Error.Code
		}
		if env.Error.Message != "" {
			msg = env.Error.Message
		}
		retriable = env.Error.Retryable
		details = env.Error.Details
	}
	sendErrorDetails(f.ID, code, msg, retriable, details)
}

// gatewayRateLimitReason names, in `details.reason`, a request the gateway's
// own rate limit refused before any function ran: nothing landed, and the
// same request may be sent again after `details.retry_after` seconds. A
// function's own budget answers with its own reason, never this one.
const gatewayRateLimitReason = "gateway_rate_limit"

// answeredGatewayRefusal answers f by name when the invoke just made was
// refused by the gateway's rate limit, and says whether it did. Any other
// failure is left to the caller, as it was.
//
// The answer is a public call's refusal, as the gateway's HTTP route gives it:
// the code, whole seconds to wait (at least one: the outbox's rule for every
// named wait), and the limiter's scope when the host names it as a field. It
// names no door, no capability and no other caller.
func answeredGatewayRefusal(f inboundFrame, step string) bool {
	failure, ok := oh.LastInvokeFailure()
	// MUTATION: any failure named a rate limit — a missing function or a refused
	// caller read as a wait, and retried for ever.
	if !ok || failure.Code != "RATE_LIMITED" {
		return false
	}
	retryAfter := failure.RetryAfter
	if retryAfter < 1 {
		retryAfter = 1
	}
	details := map[string]interface{}{
		"reason":      gatewayRateLimitReason,
		"retry_after": retryAfter,
	}
	if limiterScope(failure.Scope) {
		details["scope"] = failure.Scope
	}
	raw, err := json.Marshal(details)
	if err != nil {
		return false
	}
	oh.LogInfo("rpc-router: rate limited step:" + step + " op=" + loggedOp(f.Op))
	sendErrorDetails(f.ID, "RATE_LIMITED", gatewayRateLimitReason, true, raw)
	return true
}

// limiterScope: a scope fit to hand on is a limiter's tier name (`per_ip`,
// `per_function`…), nothing longer and nothing else: never a key it counts.
func limiterScope(s string) bool {
	if s == "" || len(s) > 40 {
		return false
	}
	for _, c := range s {
		if (c < 'a' || c > 'z') && c != '_' {
			return false
		}
	}
	return true
}

// loggedOp is the client's op as a log line may carry it: an op name, or a
// placeholder for anything that is not one.
func loggedOp(op string) string {
	if op == "" || len(op) > 64 {
		return "(unnamed)"
	}
	for _, c := range op {
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '.' && c != '-' && c != '_' {
			return "(unnamed)"
		}
	}
	return op
}

// handleResume answers a resume frame WITHOUT replaying anything.
//
// It used to replay up to 500 events-log rows per topic from the client's
// `since` — and it applied none of the floors `sync-deltas` applies: not the
// join floor (a member's view of a private conversation begins where they
// joined), not the device floor (a device's begins at its registration). A new
// device's cursors are 0, and every (re)connect sent this frame: a restored
// phone was handed the private history of every group it had just joined —
// rows it can never open — and a new member the history of a room it was not
// in, which the join floor exists to withhold.
//
// Catch-up has ONE path, and it is `sync.deltas`: the client runs it on every
// (re)connect, and it is where the floors live. A resume frame — from an older
// client, or any client — is acknowledged at the cursor it named, which tells
// it "nothing here; catch up the ordinary way".
func handleResume(f inboundFrame) {
	for topic, since := range f.Since {
		send(map[string]interface{}{
			"kind":      "resume_complete",
			"topic":     topic,
			"up_to_seq": since,
		})
	}
}

// opToHandlerName mirrors HttpRpcClient.opToHandlerName: dot-segmented op
// strings map to hyphen-segmented function names. Avoids importing
// "strings" purely for one Replace call (TinyGo binary size).
func opToHandlerName(op string) string {
	if op == "" {
		return ""
	}
	buf := make([]byte, len(op))
	for i := 0; i < len(op); i++ {
		c := op[i]
		if c == '.' {
			buf[i] = '-'
		} else {
			buf[i] = c
		}
	}
	return string(buf)
}

// runsInOrder names the ops the router runs synchronously, in their place on
// the socket, because what follows them depends on them having landed:
//   - the roster writers: an op sent after one of them reads
//     the roster it wrote;
//   - the writes that change an earlier write — both halves of every toggle
//     (a reaction, a message's pin, a block of a group, a member's
//     promotion, and a Space's mute, stage
//     and raised hand, whose halves are one op each and stamped with the
//     server's time as they land), a message's edit and
//     delete, and the writes of a setting — the account's, its profile, a
//     conversation's, a room's, a privacy exception, a device's name, the
//     account's tier for testing — which write the columns they name, last one
//     wins. (A conversation's pin and mute and a person's block are the
//     account's sealed records: compare-and-set on their version,
//     which is their order — `account-record.put` is not here.) The
//     outbox sends a conversation's next write once the previous one is
//     answered — or has timed out and waits in backoff, while the server may
//     still be running it. In their place on the socket, a later toggle
//     queues behind it there; sent off, the remove could land before the add
//     and leave the reaction on for good.
//   - the ops that may run longer than an async invocation is given (the
//     gateway's 30 s, `asyncInvokeTimeout`): their function.yaml allows 60
//     (tests/specs/rpc-async-replies.test.ts holds every such function here).
//
// Every other op is dispatched with function_invoke_async: a
// synchronous op holds this connection's frame loop for its whole runtime,
// and every frame behind it waits — at sign-in, 20-40 ops queued 10-25 s
// behind ops that run in 200 ms. A read
// answers whatever is committed, and a write that starts something new
// depends on nothing still running.
//
// The async path needs the handler to answer on the socket: it captures the
// injected `__reply_id` (ReadStdin, or CaptureAsyncReply for an input-less
// handler) before its first answer, and answers only through the oramahost
// acks. tests/specs/rpc-async-replies.test.ts holds every client-callable
// function to that — an earlier rollback of async-by-default was handlers
// that did not, whose answers went to stdout and were lost.
var runsInOrder = map[string]bool{
	"roster.publish":    true,
	"device.revoke":     true,
	"device.approve":    true,
	"recovery.complete": true,
	// Everything the device sends after it is taken only once it has landed
	// (oh.ConnectionRefusal, DEVICE_UNBOUND).
	"device.bind": true,

	"reaction.add":                       true,
	"reaction.remove":                    true,
	"message.edit":                       true,
	"message.delete":                     true,
	"message.delete-bulk":                true,
	"message.pin":                        true,
	"message.unpin":                      true,
	"user-settings.update":               true,
	"conversation.update":                true,
	"conversation.privacy-exception-set": true,
	"room.update":                        true,
	"profile.publish":                    true,
	"device.rename":                      true,
	"participant.promote":                true,
	"participant.demote":                 true,
	// A group's ban and its lifting are one value, the person's.
	"group.ban":          true,
	"group.unban":        true,
	"block.group":        true,
	"block.group-remove": true,
	// An account's door presence flags are one value of the account, last one
	// wins (the outbox orders them per account, outboxOrder.ts).
	// `door.revoke` is not here: closing doors is idempotent and commutes. The
	// ring flags of a person's doors (a call block) and the account's calls off
	// are values the same way.
	// `report.create` is not here: one report sets no value, and is its own
	// (the outbox's UNORDERED says the same).
	"door.presence-flags": true,
	"door.ring-flags":     true,
	"mailbox.rings-off":   true,
	"space.mute":          true,
	"space.stage":         true,
	"space.hand":          true,

	"account.vanish":            true,
	"nft.reconcile":             true,
	"storage.clear-attachments": true,
	// The development tier switch (the development namespace only): the account's tier
	// is the last switch's, so two switches land in the order they were sent.
	"subscription.tier-switch": true,
	// The reservations of one account are judged in the order it sends them: two uploads near the quota get the answers their order gives.
	"attachment.reserve": true,
}

// reservedFields are the payload fields only the router writes: the async
// reply id, a door socket's grant, and the doors the router minted.
var reservedFields = []string{"__reply_id", "__cap", "__doors"}

// withoutReserved returns `payload` without any reserved field (every
// spelling). A payload that is not a JSON object carries none and is returned
// as it is (the handler refuses it).
func withoutReserved(payload []byte) []byte {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(payload, &obj); err != nil || obj == nil {
		return payload
	}
	// Every spelling of it: oramahost reads it into a struct field, which
	// encoding/json matches without regard to case — so this, here, is what
	// keeps it the router's for every handler, whatever it was built with.
	found := false
	for k := range obj {
		for _, reserved := range reservedFields {
			if strings.EqualFold(k, reserved) {
				delete(obj, k)
				found = true
			}
		}
	}
	if !found {
		return payload
	}
	out, err := json.Marshal(obj)
	if err != nil {
		return payload
	}
	return out
}

// injectReplyID returns `payload` with a reserved `__reply_id` field added so
// the async-dispatched handler can correlate its ws_send reply to the client's
// pending RPC (it ws_sends to its own inherited connection via GetWSClientID).
// Returns nil when the payload isn't a JSON object (caller falls back to
// synchronous dispatch).
func injectReplyID(payload []byte, id string) []byte {
	return injectField(payload, "__reply_id", id)
}

// injectField returns `payload` with the reserved field `key` set to `value`,
// nil when the payload is not a JSON object.
func injectField(payload []byte, key string, value interface{}) []byte {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(payload, &obj); err != nil || obj == nil {
		return nil
	}
	valueBytes, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	obj[key] = valueBytes
	out, err := json.Marshal(obj)
	if err != nil {
		return nil
	}
	return out
}

func send(frame interface{}) {
	data, err := json.Marshal(frame)
	if err != nil {
		oh.LogError("rpc-router: marshal frame: " + err.Error())
		return
	}
	if !oh.WSSend(clientID, data) {
		oh.LogError("rpc-router: ws_send failed for client=" + clientID)
	}
}

func sendResult(id string, result interface{}) {
	send(map[string]interface{}{
		"kind":   "rpc_result",
		"id":     id,
		"ok":     true,
		"result": result,
	})
}

func sendError(id, code, message string, retriable bool) {
	sendErrorDetails(id, code, message, retriable, nil)
}

// sendErrorDetails is sendError that forwards the function's `details`
// VERBATIM. They were dropped here, so over the
// WebSocket a client never saw `details.reason` — the machine-readable
// refusal a function answers with, and the one thing that tells a
// writer to rebuild (a chain race) from a state it must not rebuild on — nor
// `details.retry_after_ms`. The async path (oramahost.ReplyWSError) and the
// HTTP envelope already carried them.
func sendErrorDetails(id, code, message string, retriable bool, details json.RawMessage) {
	body := map[string]interface{}{
		"code":    code,
		"message": message,
		// Wire key is "retryable" to match the client's RpcError parser
		// (WsRpcClient) and the HTTP envelope. Was "retriable" — a divergence
		// that made err.retryable undefined for every WS-transport error, so
		// a server explicitly marking a business code retryable never round-
		// tripped. Aligned across sendError + oramahost.ReplyWSError.
		"retryable": retriable,
	}
	if len(details) > 0 && string(details) != "null" {
		body["details"] = details
	}
	send(map[string]interface{}{
		"kind":  "rpc_error",
		"id":    id,
		"ok":    false,
		"error": body,
	})
}

// joinComma is a tiny strings.Join replacement that avoids importing
// "strings" purely for this one call (TinyGo binary size).
func joinComma(items []string) string {
	if len(items) == 0 {
		return ""
	}
	out := items[0]
	for _, s := range items[1:] {
		out += "," + s
	}
	return out
}

// A PRIVATE BRIDGE IS JUDGED AGAIN WHILE IT LIVES.
//
// A bridge is checked when it is made, and then the gateway forwards every
// event on its topic to this socket without asking again: a member removed or
// gone, an admin demoted, a DM deleted or blocked kept hearing the
// conversation's events (message ids, senders, seqs, typing), the admins' join
// requests and bans, or the peer's presence, for as long as the socket lived.
// So every bridge that can stop being the caller's (oh.IsRevocableTopic) is
// judged again, at most once a minute, on any frame the client sends (its ping
// comes every 30 s), from one batched read of what it may still hear; one it
// may not is torn down, and the client is told by name (`subscriptions_ended`,
// the refusal's reason), so it takes the topic again once it may read it —
// exactly as a refused subscribe. A read that failed changes nothing and is
// asked again at the next minute.
//
// What this cannot reach is a socket that sends nothing at all: the gateway
// keeps its bridges and calls nothing of the router (ws_idle_timeout_sec is not
// enforced, Orama 0.3.13). That half is the gateway's to close: a bridge judged
// at delivery, or a guest tick (Orama ticket).
const privateRecheckMs = 60_000

var (
	privateBridged     = map[string]bool{}
	privateCheckedAtMs int64
)

// maxTopicsPerSubscribe bounds a subscribe frame: what one
// frame may make the router judge and bridge. The client sends its topics in
// frames of at most this many (WsRpcClient.SUBSCRIBE_FRAME_TOPICS).
const maxTopicsPerSubscribe = 200

func recheckPrivateBridges() {
	if len(privateBridged) == 0 || callerUserID == "" {
		return
	}
	now := oh.NowMillis()
	if now-privateCheckedAtMs < privateRecheckMs {
		return
	}
	privateCheckedAtMs = now
	held := make([]string, 0, len(privateBridged))
	for topic := range privateBridged {
		held = append(held, topic)
	}
	readable, ok := oh.ReadReadableTopics(callerUserID)
	if !ok {
		oh.LogError("rpc-router: private bridge recheck read failed; kept until the next minute")
		return
	}
	ended := []string{}
	reasons := map[string]string{}
	for _, topic := range held {
		if readable.Allows(topic) {
			continue
		}
		oh.WSPubSubUnbridge(clientID, topic)
		delete(privateBridged, topic)
		ended = append(ended, topic)
		reasons[topic] = reasonNotAReader
	}
	if len(ended) > 0 {
		send(map[string]interface{}{"kind": "subscriptions_ended", "topics": ended, "reasons": reasons})
	}
}
