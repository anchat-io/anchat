package oramahost

import "strings"

// TURN ON AN ANONYMOUS SOCKET.
//
// A TURN credential used to be minted for the ACCOUNT on its credential socket
// (`turn.credentials`, its subject the caller's wallet): the TURN node could
// link every call of an account, and the two accounts of a call as a stable
// pair. Now it is minted on a TURN-CAP socket: a pooled, concealed capability,
// resource `t1.pool.<random>`, minted with the call caps (`call-cap.mint`,
// rpc-router) and bound to no device. Such a socket may send `ping` and `rpc
// turn.credentials {}` and nothing else, and no other socket may send
// `turn.credentials` (a credential socket is refused TURN_NEEDS_CAP_SOCKET, a
// door or call-cap socket CAP_SOCKET_OP_REFUSED). The ROUTER answers it itself:
// the gateway draws a random subject for each credential and counts the
// capability's budget only when `turn_credentials` is called in the
// invocation the cap socket opened — a nested function_invoke does not carry
// the socket's capability (Orama 0.4.7 hostfunctions/context.go builds the
// nested request without CallerCapability), and the host would mint a
// credential under a fixed subject, unbounded. So no function is told which
// account asked, and none is asked at all.
//
// THE BOUND: Orama lets one capability take 16 credentials in any 24 h
// (turnCapabilityBudget, per gateway). A TURN cap lives TurnCapTTLSeconds (24
// h, one budget window), and a device is handed TurnCapBatch of them at most
// TurnCapBatchesPerDay times a day: 2 × 4 × 16 = 128 credentials a day per
// device, about 120 calls (a mesh call takes one for all its pairs). Past it
// the gateway refuses and the router says so by name: RATE_LIMITED
// `turn_cap_budget`, never a fallback (the client sends no non-relay ICE).

const (
	// TurnCapResourcePrefix is what a TURN cap's resource names before its
	// random id: the router opens such a socket as a TURN-cap socket.
	TurnCapResourcePrefix = "t1.pool."
	// TurnCapTTLSeconds: a TURN cap's life — one window of Orama's per-cap
	// budget, so a cap takes at most 16 credentials in all.
	TurnCapTTLSeconds = 24 * 3600
	// TurnCapBatch: the TURN caps one `call-cap.mint` hands out with its call
	// caps, while the device's TURN-cap budget allows.
	TurnCapBatch = 4
	// TurnCapBatchesPerDay: the batches of TURN caps one device may take in a
	// day. Kept apart from CallCapBatchesPerDay: a call-cap batch past these
	// two (the 24 h call caps) comes without TURN caps, so D6's bound holds.
	TurnCapBatchesPerDay = 2
	// TurnCredentialsPerCap is Orama's budget of one capability (turnCapabilityBudget): stated here for the bound above; the gateway
	// counts it.
	TurnCredentialsPerCap = 16
)

// The refusals of TURN.
const (
	// ReasonTurnCapBudget: the TURN cap of this socket has taken its
	// credentials for now (RATE_LIMITED, not retryable on this cap: the device
	// opens the next one, and when none is left says so by name).
	ReasonTurnCapBudget = "turn_cap_budget"
	// ReasonTurnCapsWithheld: a call-cap batch handed out without TURN caps,
	// the device's TURN-cap budget spent (`turn_caps_withheld` in the mint's
	// answer, with `retry_after`).
	ReasonTurnCapsWithheld = "turn_cap_mint_budget"
)

// TurnCapIDOfResource is the pool id a capability's resource names, "" when
// it is not a TURN cap.
func TurnCapIDOfResource(resource string) string {
	if !strings.HasPrefix(resource, TurnCapResourcePrefix) {
		return ""
	}
	id := strings.TrimPrefix(resource, TurnCapResourcePrefix)
	if !IsHex32(id) {
		return ""
	}
	return id
}

// TurnCapMintBudgetKey is a device's TURN-cap batch budget in user_lookups:
// disjoint from `ccapmint:` (its own prefix).
func TurnCapMintBudgetKey(userID, deviceID string) string {
	return "tcapmint:" + userID + ":" + deviceID
}

// SpendTurnCapBatch charges one batch of TURN caps to the device. allowed false
// with retryAfter (seconds) when its budget is spent; an error when the budget
// could not be read or written (the caller answers it, never "allowed").
func SpendTurnCapBatch(userID, deviceID string) (retryAfter int, allowed bool, err error) {
	return spendUnits(TurnCapMintBudgetKey(userID, deviceID), 1, TurnCapBatchesPerDay, TurnCapBatchesPerDay)
}
