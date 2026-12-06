// prekeys-fetch — handler for `prekeys.fetch`.
//
// Serves the prekey bundle for ONE device: its identity keys, its current
// signed prekey, and — when one is available — a one-time prekey that this
// call CONSUMES. The initiator combines them into the PQXDH session root.
//
// This is the most safety-critical endpoint in B1. Everything below about the
// consume is load-bearing.
//
// ─────────────────────────────────────────────────────────────────────────
// WHY THE CONSUME IS SHAPED THIS WAY
// ─────────────────────────────────────────────────────────────────────────
//
// A one-time prekey must be handed to exactly one fetcher, ever. Hand the same
// OPK to two initiators and DH4 collapses to a shared value across two
// sessions: the first message of each loses its forward secrecy, and the two
// sessions become correlatable.
//
// The claim is therefore a SINGLE CONDITIONAL WRITE whose `rows_affected` is
// the sole authority for "I got it". Writes in rqlite execute on the leader,
// so the conditional UPDATE is linearizable by construction. Two concurrent
// fetchers targeting the same opk_id cannot both see 1.
//
// WE DO READ BEFORE WE WRITE, AND THAT IS SAFE — for one specific reason.
//
// Read-then-write is a known hazard, and a real one: there was
// a follower-divergence incident where `none`-consistency reads served stale
// data. But the hazard is a read whose result the write then TRUSTS. Here the
// read only proposes a candidate; the write re-checks `used = 0` itself. A
// stale read can propose an opk_id that is already taken, and the only
// consequence is `rows_affected = 0` and another candidate. It cannot produce
// a double-claim, because the claim never trusts the read.
//
// That is why the candidate query needs no consistency ceremony: being wrong
// costs a retry, never a key. The alternative — a single statement selecting
// and updating in one shot — would not tell us WHICH row it claimed, since
// `db_execute_v2` returns only `rows_affected` and no rows.
//
// THE CLAIM IS ONE COMMIT WITH THE WAKE IT MAY OWE.
//
// The key is spent here, at the fetch, and a fetch no first message follows
// spends one its device never hears of — so this is the only place that knows a
// pool just fell below its low-water mark. The claim and the device's wake are
// therefore one transaction: the UPDATE below, then the statements of
// oh.PrekeyLowWakeOps, which owe the wake (a live frame and a silent push) and
// note that the device was woken, each only where the pool, as the commit leaves
// it, is below the mark and the device has not been woken since it was last
// filled. They read the pool AFTER the claim in the same transaction, so what
// they judge is the pool this fetch left. `rows_affected` of the UPDATE stays the
// only authority for "I got the key": the wake statements judge the state and
// never trust the read of the candidates. The wake is sent after the commit; a
// failure to send is said and never fails the fetch (oh.SendPrekeyLowWake).
//
// A CLAIM IS CHARGED BEFORE IT IS MADE ("rate-limited per
// requester"): oramahost/prekeybudget.go. A caller over its budget on this
// account, or a device pool over what it may lose in an hour, is refused
// RATE_LIMITED by name with `retry_after` — not served a bundle without a key.
// A read of the signed prekey alone claims nothing and is not charged.
//
// THE READ AND THE CLAIM ARE oramahost's (oh.KeyBundleFor,
// oh.ClaimOneTimePrekey): `door.keys` serves a contact the same
// bundles through a door, and a claim whose failure is silent must exist once.
// What stays here is this path's gate (the caller, key access, its budget).
//
// EXHAUSTION IS NOT AN ERROR, AND IS NOT SILENT.
//
// If no OPK can be claimed, the bundle is served WITHOUT one. That path is
// still PQXDH-secure — it simply loses the forward secrecy DH4 contributes on
// the first message. This is an adversary-inducible degraded
// state, not a fault: anyone able to call this endpoint can drain a pool. So
// the response says plainly that it happened (`opk_exhausted: true`) and the
// event is logged for the low-water alarm. Failing the request instead would
// be worse — it would turn a drained pool into a denial of service on the
// victim's ability to receive first messages at all.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID   string `json:"user_id"`
	DeviceID string `json:"device_id"`
	Pool     string `json:"pool"` // "msg" | "call" — separate pools
	// False: serve the bundle WITHOUT claiming a one-time prekey. An
	// initiator whose handshake is unanswered asks which signed prekey the
	// device is served with now — if it moved on, the session is replaced —
	// and that question must not spend a key the device cannot replenish
	// while it is offline. Absent means true: every other fetch is for a
	// handshake, which claims one.
	ClaimOneTime *bool `json:"claim_one_time"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id and device_id are required", false)
		return
	}
	if req.Pool != "msg" && req.Pool != "call" {
		oh.AckError("VALIDATION_FAILED", "pool must be 'msg' or 'call'", false)
		return
	}

	// Authenticated callers only. This is the rate-limiting anchor that
	// makes pool drainage attributable: an anonymous fetch would make
	// exhaustion both free and untraceable. A contact reaches the same bundles
	// through a door (`door.keys`), charged to the door.
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// Only the account itself, or a caller sharing a conversation with it
	// (oh.KeyAccess) — before a one-time prekey is claimed,
	// so a stranger can neither watch the pool refill nor drain it.
	if oh.AckIfNoKeyAccess(caller, req.UserID) {
		return
	}

	// 1-2. The credential and the current signed prekey (oh.KeyBundleFor). A
	// device not served is named, like every refusal a sender acts on for one
	// device alone: a device its account just admitted may not have
	// registered or published yet.
	kb, err := oh.KeyBundleFor(req.UserID, req.DeviceID, req.Pool)
	if err != nil {
		oh.AckError("STORAGE_ERROR", "prekey bundle lookup failed", true)
		return
	}
	switch kb.NotPublished {
	case "":
	case oh.PrekeyNotPublishedLapsed:
		// A LAPSED device is handed to nobody. PEER_, never
		// DEVICE_EXPIRED: that code says the CALLER has lapsed.
		oh.AckError("PEER_DEVICE_EXPIRED", "that device was signed out after a long time without use", false)
		return
	default:
		oh.AckReason("NOT_FOUND", kb.NotPublished, false, nil)
		return
	}
	result := kb.Bundle
	// The exact moment the server accepted this pair is the device's OWN fact.
	// Served to anyone with key access it would tell them to the millisecond
	// when the device last ran (the rotation happens on a run), a presence
	// signal the signed day deliberately hides — so only the account
	// itself is told, and only for its reconcile on boot.
	if caller == req.UserID {
		result["spk_accepted_at"] = kb.SpkAcceptedAt
	}

	// A read of the signed prekey alone: no claim, and no opk fields — a
	// bundle without them must not read as a pool that ran dry.
	if req.ClaimOneTime != nil && !*req.ClaimOneTime {
		oh.AckOk(result)
		return
	}

	// 3. The claim is charged first: to this caller on
	//    this account, and to everyone on this device's pool
	//    (oh.AckPrekeyBudgetSpent). Over either it is refused by name, never
	//    served without a key — a bundle without one is the downgrade the budget
	//    bounds, and its sender could not tell it from a pool that ran dry.
	if !oh.AckPrekeyBudgetSpent(caller, req.UserID, req.DeviceID, req.Pool) {
		return
	}

	// 4. Claim one OPK (oh.ClaimOneTimePrekey).
	claimed, err := oh.ClaimOneTimePrekey(req.UserID, req.DeviceID, req.Pool)
	if err != nil {
		// The database's own text stays in the log: it names tables and
		// statements, which are nobody's business on the wire.
		oh.LogError("prekeys-fetch: claim failed user=" + req.UserID + " device=" + req.DeviceID +
			" pool=" + req.Pool + ": " + err.Error())
		oh.AckError("STORAGE_ERROR", "prekey claim failed", true)
		return
	}
	exhausted := claimed == nil

	if exhausted {
		// Visible, so the low-water alarm has something to fire on.
		// Not an error: the caller still receives a usable bundle.
		oh.LogInfo("prekeys.opk_exhausted user=" + req.UserID +
			" device=" + req.DeviceID + " pool=" + req.Pool)
	}

	result["opk_exhausted"] = exhausted
	if !exhausted {
		result["opk"] = claimed
	}
	oh.AckOk(result)
}
