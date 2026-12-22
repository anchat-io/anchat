package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

// THE DOOR SOCKET.
//
// The router's function.yaml says `ws_auth: capability`: its socket may be
// opened with a credential, as always, or with a capability — a door into a
// mailbox that a recipient's device minted here and handed to a
// correspondent. A socket opened with one carries no account and no session,
// and it may do exactly this:
//
//   - `ping` (→ `pong`), to keep it open;
//   - `rpc` with one of the door's ops (doorSocketOps): `mailbox.deposit`,
//     `mailbox.relay` (a 1:1 call's frame after its ring, relayed to the door's
//     account's device and stored nowhere), and the three reads of the
//     door's account (the door IS the relation) — `door.keys` (its
//     roster and its devices' bundles and mailboxes), `door.profile` (its
//     profile, tier and username tag), `door.presence`. The router hands each to its function with the grant
//     the gateway attached to the socket (`__cap`: its id and resource) —
//     never one the client wrote, and never the grant's `issuer_device`,
//     which none of them has a use for. Each function judges the door with
//     the one gate they share (oh.DoorGate).
//
// Everything else — a subscription, a resume, any other op, any other kind —
// is CAP_SOCKET_OP_REFUSED, by name. None of what a credential socket is asked
// is asked here: not the build (a build and a platform stated on an anonymous
// socket would fingerprint it), not the account, not the device, not the
// bridges — there are none to ask about.
//
// There is no op to refresh a door here: Orama mints a capability only from a
// session bound to a device, which a door socket does not have. Doors are
// minted on the RECIPIENT's credential socket (`door.mint`, below) and renewed
// by the recipient handing over new ones.
//
// THE CALL-CAP SOCKET. The other kind of capability
// socket: opened with a CALL CAP — a pooled, concealed capability, resource
// `c1.pool.<random>`, that names no door and no device — and serving a group
// call's seat ops alone (callCapSocketOps: `group-call.create|add|join|
// decline|leave|heartbeat|remove`), each handed the socket's grant as `__cap` (its
// id, resource and end). Anything else — a door's op among them — is
// CAP_SOCKET_OP_REFUSED; and a seat op on a credential or door socket is
// refused by name (SEAT_OP_NEEDS_CAP_SOCKET / CAP_SOCKET_OP_REFUSED): a seat
// op carrying an account would name a seat's person. Call caps are minted
// here, on the device's credential socket (`call-cap.mint`, below).
//
// THE TURN-CAP SOCKET (oramahost/turncap.go). The
// third kind: opened with a TURN cap (`t1.pool.<random>`, concealed, minted
// with the call caps) and serving `ping` and `turn.credentials` alone, which
// the ROUTER answers itself with the host's `turn_credentials`: only in the
// invocation the cap socket opened does the gateway draw the credential's
// random subject and count the cap's budget (a nested invoke does not carry
// the capability). Anything else is CAP_SOCKET_OP_REFUSED; `turn.credentials`
// on a door or call-cap socket is CAP_SOCKET_OP_REFUSED too, and on a
// credential socket TURN_NEEDS_CAP_SOCKET (function.go): one path, not two.

const (
	opDeposit      = "mailbox.deposit"
	opRelay        = "mailbox.relay"
	opDoorKeys     = "door.keys"
	opDoorProfile  = "door.profile"
	opDoorPresence = "door.presence"
	opDoorMint     = "door.mint"
)

// The seat ops of a group call and the mint of the caps they run on,
// and the one op of a TURN-cap socket.
const (
	opTurnCredentials    = "turn.credentials"
	opCallCapMint        = "call-cap.mint"
	opGroupCallCreate    = "group-call.create"
	opGroupCallAdd       = "group-call.add"
	opGroupCallJoin      = "group-call.join"
	opGroupCallDecline   = "group-call.decline"
	opGroupCallLeave     = "group-call.leave"
	opGroupCallHeartbeat = "group-call.heartbeat"
	opGroupCallRemove    = "group-call.remove"
)

// callCapSocketOps is the whole of what a call-cap socket may call, and what
// no other socket may.
var callCapSocketOps = map[string]bool{opGroupCallCreate: true, opGroupCallAdd: true, opGroupCallJoin: true,
	opGroupCallDecline: true, opGroupCallLeave: true, opGroupCallHeartbeat: true, opGroupCallRemove: true}

// callCapSocket: this capability socket was opened with a call cap, not a door.
var callCapSocket bool

// turnCapSocket: this capability socket was opened with a TURN cap.
var turnCapSocket bool

// doorSocketOps is the whole of what a door socket may call. A credential
// socket may call none of them (handleRPC): it would put an account beside a
// door.
var doorSocketOps = map[string]bool{opDeposit: true, opRelay: true, opDoorKeys: true, opDoorProfile: true, opDoorPresence: true}

// openDoorSocket accepts a socket opened with a capability. A door socket has
// no wallet; one that came with a wallet as well, or with a grant this code
// cannot read, is refused — never served as the other kind of socket.
func openDoorSocket(in wsOpenInput, grant oh.CapabilityGrant) uint32 {
	if in.Wallet != "" {
		oh.LogError("rpc-router: ws_open refused client=" + clientID + " cap: a capability socket with a wallet")
		return 1
	}
	isCallCap := oh.CallCapIDOfResource(grant.Resource) != ""
	isTurnCap := oh.TurnCapIDOfResource(grant.Resource) != ""
	if grant.CapID == "" || (oh.DoorIDOfResource(grant.Resource) == "" && !isCallCap && !isTurnCap) {
		oh.LogError("rpc-router: ws_open refused client=" + clientID + " cap: unreadable grant")
		return 1
	}
	capSocket, capGrant, callCapSocket, turnCapSocket = true, grant, isCallCap, isTurnCap
	// Nothing of the grant: the door and the capability would name a mailbox
	// next to a connection.
	oh.LogInfo("rpc-router: ws_open accepted client=" + clientID + " cap")
	return 0
}

// handleDoorFrame serves one frame of a door socket (or of a call-cap or
// TURN-cap socket).
func handleDoorFrame(f inboundFrame) {
	if callCapSocket {
		handleCallCapFrame(f)
		return
	}
	if turnCapSocket {
		handleTurnCapFrame(f)
		return
	}
	switch {
	case f.Kind == "ping":
		send(map[string]string{"kind": "pong"})
	case f.Kind == "rpc" && f.Op == opRelay && relayRefused(f):
	case f.Kind == "rpc" && doorSocketOps[f.Op]:
		handleDoorOp(f)
	default:
		details, _ := json.Marshal(map[string]string{"kind": f.Kind, "op": f.Op})
		sendErrorDetails(f.ID, "CAP_SOCKET_OP_REFUSED",
			"a door socket sends only mailbox.deposit, mailbox.relay, door.keys, door.profile and door.presence", false, details)
	}
}

// doorGrant is what a door op's function is told of the door: the
// capability's id and resource, as the gateway attached them to the socket.
type doorGrant struct {
	CapID    string `json:"cap_id"`
	Resource string `json:"resource"`
}

// handleDoorOp hands a door op to its function with the socket's grant.
func handleDoorOp(f inboundFrame) {
	payload := []byte(f.Payload)
	if len(payload) == 0 {
		payload = []byte("{}")
	}
	payload = injectField(withoutReserved(payload), "__cap", doorGrant{CapID: capGrant.CapID, Resource: capGrant.Resource})
	if payload == nil {
		sendError(f.ID, "BAD_FRAME", "a door op's payload is a JSON object", false)
		return
	}
	dispatch(f, payload)
}

// DOOR MINTING, ON THE RECIPIENT'S CREDENTIAL SOCKET.
//
// A capability opens the function that minted it, so a door the router's
// socket must take is minted by the router: here, for each door, under a
// random id. door-mint then records the doors for the account (who issued
// them, until when) — and if it refuses, the capabilities have no row, and
// every deposit through them is DOOR_CLOSED: nothing half-made matters.

// The sizes of a batch: contact doors in batches padded to 32 (design S4), an
// intro door one at a time, a QR door one at a time and for ten minutes (a one-shot door for a friend QR, never part of the contact pool).
var contactDoorCounts = map[int]bool{32: true, 64: true, 96: true, 128: true}

// reasonQRDoorCount: a QR door is minted one at a time; any other count for
// one is refused by this name (never read as another kind's batch).
const reasonQRDoorCount = "qr_door_count"

// doorMintFramesPerMinute bounds what one socket may make the router mint.
const doorMintFramesPerMinute = 4

// mintedDoor is one door as the router hands it to door-mint.
type mintedDoor struct {
	DoorID    string `json:"door_id"`
	CapID     string `json:"cap_id"`
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expires_at"`
}

func handleDoorMint(f inboundFrame, payload []byte) {
	if doorMintRefused(f) {
		return
	}
	var req struct {
		Kind  string `json:"kind"`
		Count int    `json:"count"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		sendErrorDetails(f.ID, "VALIDATION_FAILED", "door_mint_request", false, reasonDetails("door_mint_request"))
		return
	}
	ttl := int64(oh.DoorTTLSeconds)
	switch {
	case req.Kind == "contact" && contactDoorCounts[req.Count]:
	case req.Kind == "intro" && req.Count == 1:
	case req.Kind == oh.DoorKindQR && req.Count == 1:
		ttl = oh.QRDoorTTLSeconds
	case req.Kind == oh.DoorKindQR:
		sendErrorDetails(f.ID, "VALIDATION_FAILED", reasonQRDoorCount, false, reasonDetails(reasonQRDoorCount))
		return
	default:
		sendErrorDetails(f.ID, "VALIDATION_FAILED", "door_batch", false, reasonDetails("door_batch"))
		return
	}
	// A suspended account mints its contacts' doors, never a door to someone
	// new (oh.DoorKindOpenToSuspended).
	if callerUserID != "" && !oh.DoorKindOpenToSuspended(req.Kind) && refusedAsSuspended(f) {
		return
	}
	doors := make([]mintedDoor, 0, req.Count)
	for i := 0; i < req.Count; i++ {
		id, ok := oh.NewHex32()
		if !ok {
			oh.LogError("rpc-router: door.mint step:door_id randomness failed")
			sendError(f.ID, "SERVER_ERROR", "a door id could not be drawn", true)
			return
		}
		m, ok := oh.CapabilityMint(oh.DoorResourcePrefix+id, ttl)
		if !ok {
			// The gateway's log has the cause (an unattested device where
			// attestation is enforced, no cluster secret); this one names the step.
			oh.LogError("rpc-router: door.mint step:capability_mint refused")
			sendError(f.ID, "CAPABILITY_MINT_REFUSED", "the gateway did not mint the door", true)
			return
		}
		doors = append(doors, mintedDoor{DoorID: id, CapID: m.CapID, Token: m.Token, ExpiresAt: m.ExpiresAt})
	}
	withDoors := injectField(payload, "__doors", doors)
	if withDoors == nil {
		sendError(f.ID, "BAD_FRAME", "a door.mint payload is a JSON object", false)
		return
	}
	dispatch(f, withDoors)
}

// doorMintRefused counts a door.mint frame against the socket's minute and
// answers RATE_LIMITED `door_mint_socket` (with `retry_after`) when it is
// past doorMintFramesPerMinute.
func doorMintRefused(f inboundFrame) bool {
	now := oh.NowMillis()
	kept := doorMintAtMs[:0]
	for _, at := range doorMintAtMs {
		if at > now-60_000 {
			kept = append(kept, at)
		}
	}
	doorMintAtMs = kept
	if len(doorMintAtMs) >= doorMintFramesPerMinute {
		wait := int((doorMintAtMs[0] + 60_000 - now + 999) / 1000)
		if wait < 1 {
			wait = 1
		}
		details, _ := json.Marshal(map[string]interface{}{"reason": oh.ReasonDoorMintSocketLimit, "retry_after": wait})
		sendErrorDetails(f.ID, "RATE_LIMITED", oh.ReasonDoorMintSocketLimit, true, details)
		return true
	}
	doorMintAtMs = append(doorMintAtMs, now)
	return false
}

// relayRefused answers RATE_LIMITED `relay_socket` and reports true for a
// mailbox.relay frame past oh.RelaysPerSocketPerMinute on this door socket:
// the limit is kept in this socket's memory, so no stamp names the door at
// rest; the mailbox's own hourly count (mailbox-relay) bounds what many
// sockets send to one device.
func relayRefused(f inboundFrame) bool {
	now := oh.NowMillis()
	kept := relayAtMs[:0]
	for _, at := range relayAtMs {
		if at > now-60_000 {
			kept = append(kept, at)
		}
	}
	relayAtMs = kept
	if len(relayAtMs) >= oh.RelaysPerSocketPerMinute {
		wait := int((relayAtMs[0] + 60_000 - now + 999) / 1000)
		if wait < 1 {
			wait = 1
		}
		details, _ := json.Marshal(map[string]interface{}{"reason": reasonRelaySocket, "retry_after": wait})
		sendErrorDetails(f.ID, "RATE_LIMITED", reasonRelaySocket, true, details)
		return true
	}
	relayAtMs = append(relayAtMs, now)
	return false
}

// reasonRelaySocket names a relay refused by the socket's own limit.
const reasonRelaySocket = "relay_socket"

func reasonDetails(reason string) json.RawMessage {
	out, _ := json.Marshal(map[string]string{"reason": reason})
	return out
}

// handleCallCapFrame serves one frame of a call-cap socket: a ping, or a seat
// op handed to its function with the socket's grant.
func handleCallCapFrame(f inboundFrame) {
	switch {
	case f.Kind == "ping":
		send(map[string]string{"kind": "pong"})
	case f.Kind == "rpc" && callCapSocketOps[f.Op]:
		payload := []byte(f.Payload)
		if len(payload) == 0 {
			payload = []byte("{}")
		}
		payload = injectField(withoutReserved(payload), "__cap", oh.CallCapGrant{
			CapID: capGrant.CapID, Resource: capGrant.Resource, ExpiresAt: capGrant.ExpiresAt})
		if payload == nil {
			sendError(f.ID, "BAD_FRAME", "a seat op's payload is a JSON object", false)
			return
		}
		dispatch(f, payload)
	default:
		details, _ := json.Marshal(map[string]string{"kind": f.Kind, "op": f.Op})
		sendErrorDetails(f.ID, "CAP_SOCKET_OP_REFUSED",
			"a call-cap socket sends only a group call's seat ops", false, details)
	}
}

// handleCallCapMint mints a batch of call caps on the device's credential
// socket: call-cap-mint first spends the device's budgets (and
// stores nothing); then the router — a capability opens the function that
// minted it — mints oh.CallCapBatch concealed call caps under random pool ids
// and, when the TURN-cap budget allowed, oh.TurnCapBatch concealed TURN caps,
// and hands them to the device, which keeps them in stores of its own. Always
// the whole batch: how many a device asks for says nothing of its calls.
//
// The answer: `{caps: [8], turn_caps: [4] | [], turn_caps_withheld?: {reason,
// retry_after? | retryable?}}` — `turn_caps` is never absent, and empty only
// with the reason it was withheld. The two halves are two facts: the call caps
// are delivered whatever became of the TURN caps. A TURN mint the gateway
// refused after the call caps were minted (both budgets already spent) does not
// throw the call caps away: they are handed out, and the TURN half is withheld
// by its own name (`turn_cap_mint_refused`, retryable). The TURN batch it was
// charged for is not given back — the budget is call-cap-mint's, spent before
// the router mints — so a refused TURN mint costs one of the device's TURN
// batches of the day, said in the log by its step.
func handleCallCapMint(f inboundFrame, payload []byte) {
	if doorMintRefused(f) {
		return
	}
	out := oh.FunctionInvoke(opToHandlerName(opCallCapMint), payload)
	if out == nil {
		if answeredGatewayRefusal(f, "budget") {
			return
		}
		sendError(f.ID, "INVOKE_FAILED", "function_invoke failed for op="+f.Op, true)
		return
	}
	var env struct {
		Ok     bool `json:"ok"`
		Result *struct {
			TurnCaps bool            `json:"turn_caps"`
			Withheld json.RawMessage `json:"turn_caps_withheld,omitempty"`
		} `json:"result,omitempty"`
		Error *struct {
			Code      string          `json:"code"`
			Message   string          `json:"message"`
			Retryable bool            `json:"retryable"`
			Details   json.RawMessage `json:"details,omitempty"`
		} `json:"error,omitempty"`
	}
	if err := json.Unmarshal(out, &env); err != nil || (!env.Ok && env.Error == nil) || (env.Ok && env.Result == nil) {
		oh.LogError("rpc-router: call-cap.mint step:budget unreadable answer")
		sendError(f.ID, "SERVER_ERROR", "the call-cap budget answered nothing readable", true)
		return
	}
	if !env.Ok {
		sendErrorDetails(f.ID, env.Error.Code, env.Error.Message, env.Error.Retryable, env.Error.Details)
		return
	}
	if !env.Result.TurnCaps && len(env.Result.Withheld) == 0 {
		oh.LogError("rpc-router: call-cap.mint step:budget answered no TURN caps and no reason")
		sendError(f.ID, "SERVER_ERROR", "the call-cap budget answered nothing readable", true)
		return
	}
	caps, refused := mintPool(oh.CallCapResourcePrefix, oh.CallCapTTLSeconds, oh.CallCapBatch, "call")
	if refused != nil {
		sendError(f.ID, refused.code, refused.message, true)
		return
	}
	turnCaps := []callCap{}
	var withheld interface{}
	if !env.Result.TurnCaps {
		withheld = env.Result.Withheld
	} else if minted, turnRefused := mintPool(oh.TurnCapResourcePrefix, oh.TurnCapTTLSeconds, oh.TurnCapBatch, "TURN"); turnRefused != nil {
		withheld = map[string]interface{}{"reason": reasonTurnCapMintRefused, "retryable": true}
	} else {
		turnCaps = minted
	}
	result := map[string]interface{}{"caps": caps, "turn_caps": turnCaps}
	if withheld != nil {
		result["turn_caps_withheld"] = withheld
	}
	sendResult(f.ID, result)
}

// reasonTurnCapMintRefused: the gateway refused the TURN caps of a batch whose
// call caps it minted (`turn_caps_withheld`, retryable at the next batch).
const reasonTurnCapMintRefused = "turn_cap_mint_refused"

// poolRefusal is why a pool's batch was not minted: the frame's error code and
// message. No part of a batch is ever handed out.
type poolRefusal struct{ code, message string }

// mintPool mints `n` concealed caps of a pool (`prefix` and a random id each)
// for `ttl` seconds, or says why it could not (logged by its step; the caller
// answers the frame).
func mintPool(prefix string, ttl int64, n int, kind string) ([]callCap, *poolRefusal) {
	caps := make([]callCap, 0, n)
	for i := 0; i < n; i++ {
		id, ok := oh.NewHex32()
		if !ok {
			oh.LogError("rpc-router: call-cap.mint step:pool_id randomness failed kind=" + kind)
			return nil, &poolRefusal{"SERVER_ERROR", "a " + kind + " cap's id could not be drawn"}
		}
		m, ok := oh.CapabilityMintConcealed(prefix+id, ttl)
		if !ok {
			oh.LogError("rpc-router: call-cap.mint step:capability_mint_concealed refused kind=" + kind)
			return nil, &poolRefusal{"CAPABILITY_MINT_REFUSED", "the gateway did not mint the " + kind + " caps"}
		}
		caps = append(caps, callCap{CapID: m.CapID, Resource: m.Resource, Token: m.Token, ExpiresAt: m.ExpiresAt})
	}
	return caps, nil
}

// handleTurnCapFrame serves one frame of a TURN-cap socket: a ping, or
// `turn.credentials`, answered here with the host's turn_credentials — in this
// invocation, the one the cap socket opened, so the gateway draws a random
// subject and counts the cap's budget (oramahost/turncap.go). The payload is
// not read: a credential is the same for every caller.
func handleTurnCapFrame(f inboundFrame) {
	switch {
	case f.Kind == "ping":
		send(map[string]string{"kind": "pong"})
	case f.Kind == "rpc" && f.Op == opTurnCredentials:
		answerTurnCredentials(f)
	default:
		details, _ := json.Marshal(map[string]string{"kind": f.Kind, "op": f.Op})
		sendErrorDetails(f.ID, "CAP_SOCKET_OP_REFUSED",
			"a TURN-cap socket sends only turn.credentials", false, details)
	}
}

// turnRemainingLeft is what the last credential of this socket said was left
// of its cap's budget (-1: none taken yet). The gateway's refusal of a spent
// budget reaches a function only as an empty answer — the same as any failure
// of the host call — so the router tells them apart by this: the answer before
// said none was left. The device reads the same `remaining` and passes a cap
// over at 0 by itself (TurnService), so it opens no fresh socket on a cap it
// knows is spent.
var turnRemainingLeft = -1

// answerTurnCredentials mints one TURN credential for this socket's cap.
//
// Answers: `{username, password, ttl, uris, remaining}`, or by name:
//   - RATE_LIMITED `turn_cap_budget` with `retry_after` (not retryable on this
//     cap): the last credential of this socket said none was left. A cap lives
//     one budget window (oh.TurnCapTTLSeconds) and every credential of it is
//     minted after it was, so its budget comes back only once the cap is gone:
//     `retry_after` is the cap's own life left;
//   - SERVER_ERROR `turn_cap_refused` (not retryable on this cap): the host gave
//     no credential. On a cap socket that is the cap's spent budget, or a fault
//     of the host (randomness, the guest write): Orama answers both with the
//     same empty buffer (hostfunctions/turn.go returns an error, the engine
//     writes nothing), so the router cannot tell them apart and does not
//     pretend to (naming it on every socket needs Orama to answer a spent
//     budget as an envelope of its own). Either way the device passes the cap
//     over and takes its next;
//   - SERVER_ERROR `turn_uncounted` (retryable): an answer with no budget
//     count — the host did not treat the socket as a capability's, and the
//     credential would carry a fixed subject, so it is not handed out;
//   - SERVICE_UNAVAILABLE `turn_not_configured`: the namespace has no TURN.
//
// Never a hint to fall back: the device sends no non-relay ICE.
func answerTurnCredentials(f inboundFrame) {
	if turnRemainingLeft == 0 {
		details, _ := json.Marshal(map[string]interface{}{"reason": oh.ReasonTurnCapBudget, "retry_after": turnCapLifeLeft()})
		sendErrorDetails(f.ID, "RATE_LIMITED", oh.ReasonTurnCapBudget, false, details)
		return
	}
	result, err := oh.TURNCredentials()
	if err != nil {
		// Only the step: the host's text could name the cap.
		oh.LogError("rpc-router: turn.credentials step:host_refused")
		sendErrorDetails(f.ID, "SERVER_ERROR", reasonTurnCapRefused, false, reasonDetails(reasonTurnCapRefused))
		return
	}
	if !result.Configured {
		sendErrorDetails(f.ID, "SERVICE_UNAVAILABLE", reasonTurnNotConfigured, false, reasonDetails(reasonTurnNotConfigured))
		return
	}
	if result.Remaining == nil {
		oh.LogError("rpc-router: turn.credentials step:no_budget_count")
		sendErrorDetails(f.ID, "SERVER_ERROR", reasonTurnUncounted, true, reasonDetails(reasonTurnUncounted))
		return
	}
	turnRemainingLeft = *result.Remaining
	sendResult(f.ID, map[string]interface{}{
		"username":  result.Username,
		"password":  result.Password,
		"ttl":       result.TTL,
		"uris":      result.URIs,
		"remaining": *result.Remaining,
	})
}

// turnCapLifeLeft is the seconds this socket's TURN cap has left, at least 1.
func turnCapLifeLeft() int64 {
	if left := capGrant.ExpiresAt - oh.NowMillis()/1000; left > 1 {
		return left
	}
	return 1
}

// The refusals of turn.credentials besides the budget's (oh.ReasonTurnCapBudget).
const (
	reasonTurnCapRefused    = "turn_cap_refused"
	reasonTurnUncounted     = "turn_uncounted"
	reasonTurnNotConfigured = "turn_not_configured"
)

// callCap is one call cap as the device receives it.
type callCap struct {
	CapID     string `json:"cap_id"`
	Resource  string `json:"resource"`
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expires_at"`
}
