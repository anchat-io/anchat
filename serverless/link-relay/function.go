// link-relay — a device link's relay (oramahost/linkrelay.go).
//
// An existing device A shows a QR; a new phone D scans it, and the two exchange
// five sealed slots here: HELLO (D), CHALLENGE (A), REVEAL (D), GRANT or abort
// (A), DONE (D). The QR's secret gives both the rendezvous id and a bearer
// secret (`relay_auth`); each slot is sealed under a key of its own from the
// same secret and is exactly 4096 bytes, so this function stores five opaque
// blobs of one size.
//
// WHAT THE SERVER LEARNS. Nothing that names an account. `public: true`, called
// with no session: D has none, and A must not tie the rendezvous to its account
// before the admission that follows does. Opening is paid with a LINK token, a
// POPRF token the account was issued blind (`intro.issue` purpose "link", its
// own root introvoprf.DeriveLinkRoot), so the spend cannot be linked to the
// issuance; its hash is recorded in the rendezvous row, once. The rows hold the
// rendezvous id, the SHA-256 of the bearer secret, the token's spend hash and
// month, the blobs and their hashes, an expiry and a count of gets.
//
// Three actions:
//
//	open  rv_id, auth_hash, token        → { expires_at_ms }   (now + 5 min)
//	put   rv_id, auth, slot 1..5, blob   → { ok, expires_at_ms }
//	get   rv_id, auth, after_slot 0..5   → { slots: [{slot, blob}], expires_at_ms }
//
// The bearer secret is compared with the stored hash in constant time
// (crypto/subtle); a wrong secret and an unknown rendezvous are one answer,
// `rendezvous_unknown`. Every other judgement is made in the commit, on the rows
// as it finds them: the first writer of a slot wins (the same bytes again are a
// retry, answered ok and writing nothing; other bytes `slot_taken`), slot i needs
// slot i−1 (`slot_out_of_order`), an accepted put moves the expiry to now + 5
// minutes ("five minutes without the next slot"), a put of slot 4 erases slots
// 1-3 and a put of slot 5 slots 1-4 (the blob goes, its hash stays: a retry of
// an erased slot is still told from a second writer; the server cannot tell a
// grant from an abort, so both erase), and a get is counted, at most 600 per
// rendezvous (`link_get_budget`).
//
// An open sent again with the same token, rendezvous and secret (a lost answer)
// is answered with the rendezvous it opened; the token is never spent twice
// (`token_spent` for another rendezvous, `rendezvous_exists` for an id taken by
// another token).
//
// Refusals, by details.reason: VALIDATION_FAILED (action, rv_id, auth,
// auth_hash, slot, after_slot, token, blob_size), NOT_FOUND
// (rendezvous_unknown, rendezvous_expired), CONFLICT (slot_taken,
// slot_out_of_order, rendezvous_exists, token_spent), AUTH_FORBIDDEN
// (token_invalid), RATE_LIMITED (link_get_budget), NAMESPACE_MISCONFIGURED
// (intro_seed_missing / intro_seed_malformed, retryable), STORAGE_ERROR
// (retryable).
//
// LOGGING: steps only. Never a rendezvous id, a secret, a blob or a token.
package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Action    string          `json:"action"`
	RvID      string          `json:"rv_id"`
	AuthHash  string          `json:"auth_hash"`
	Auth      string          `json:"auth"`
	Token     *oh.LookupToken `json:"token"`
	Slot      *int            `json:"slot"`
	AfterSlot *int            `json:"after_slot"`
	Blob      string          `json:"blob"`
}

// The statements, fixed (db:lint:server). Every value a bound argument.
const (
	// openSQL opens a rendezvous; a taken id or a spent token inserts nothing.
	openSQL = `INSERT INTO link_rendezvous (rv_id, auth_hash, token_hash, key_epoch, expires_at_ms, gets)
 VALUES (?, ?, ?, ?, ?, 0)
 ON CONFLICT DO NOTHING`
	// openStateSQL: the rows an open that inserted nothing collided with.
	openStateSQL = `SELECT rv_id, auth_hash, token_hash, expires_at_ms FROM link_rendezvous
 WHERE rv_id = ? OR token_hash = ?`
	// authSQL: the stored hash of a rendezvous's bearer secret.
	authSQL = `SELECT auth_hash FROM link_rendezvous WHERE rv_id = ?`
	// putSQL fills an empty slot of a live rendezvous whose previous slot
	// exists (slot 1 needs none). A filled slot inserts nothing.
	putSQL = `INSERT INTO link_slots (rv_id, slot, blob, blob_hash)
 SELECT ?, ?, ?, ?
  WHERE EXISTS (SELECT 1 FROM link_rendezvous r WHERE r.rv_id = ? AND r.expires_at_ms > ?)
    AND (? = 1 OR EXISTS (SELECT 1 FROM link_slots p WHERE p.rv_id = ? AND p.slot = ? - 1))
 ON CONFLICT(rv_id, slot) DO NOTHING`
	// eraseSQL erases the slots below a slot 4 or 5 that holds these bytes.
	eraseSQL = `UPDATE link_slots SET blob = ''
 WHERE rv_id = ? AND slot < ? AND ? >= 4 AND blob <> ''
   AND EXISTS (SELECT 1 FROM link_slots h WHERE h.rv_id = ? AND h.slot = ? AND h.blob_hash = ?)`
	// extendSQL moves a live rendezvous's expiry once its slot holds these bytes
	// (never earlier: a node whose clock runs behind cannot shorten it).
	extendSQL = `UPDATE link_rendezvous SET expires_at_ms = MAX(expires_at_ms, ?)
 WHERE rv_id = ? AND expires_at_ms > ?
   AND EXISTS (SELECT 1 FROM link_slots h WHERE h.rv_id = ? AND h.slot = ? AND h.blob_hash = ?)`
	// putStateSQL: what the put's commit left, for its answer.
	putStateSQL = `SELECT r.expires_at_ms AS expires_at_ms,
        (SELECT h.blob_hash FROM link_slots h WHERE h.rv_id = r.rv_id AND h.slot = ?) AS held,
        EXISTS (SELECT 1 FROM link_slots p WHERE p.rv_id = r.rv_id AND p.slot = ? - 1) AS prev
   FROM link_rendezvous r WHERE r.rv_id = ?`
	// countGetSQL counts a get of a live rendezvous within its budget.
	countGetSQL = `UPDATE link_rendezvous SET gets = gets + 1
 WHERE rv_id = ? AND expires_at_ms > ? AND gets < ?`
	// slotsSQL: the slots above `after_slot` that still hold their bytes.
	slotsSQL = `SELECT slot, blob FROM link_slots
 WHERE rv_id = ? AND slot > ? AND blob <> '' ORDER BY slot`
	// getStateSQL: the rendezvous a get that was not counted found.
	getStateSQL = `SELECT expires_at_ms, gets FROM link_rendezvous WHERE rv_id = ?`
)

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if !oh.IsLowerHex(req.RvID, oh.LinkRvIDHexLen) && (req.Action == "open" || req.Action == "put" || req.Action == "get") {
		oh.AckReason("VALIDATION_FAILED", "rv_id", false, nil)
		return
	}
	switch req.Action {
	case "open":
		open(req)
	case "put":
		put(req)
	case "get":
		get(req)
	default:
		oh.AckReason("VALIDATION_FAILED", "action", false, nil)
	}
}

func open(req request) {
	if !oh.IsLowerHex(req.AuthHash, oh.LinkSecretHexLen) {
		oh.AckReason("VALIDATION_FAILED", "auth_hash", false, nil)
		return
	}
	epoch, nonce, y, ok := oh.ParseLookupToken(req.Token)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "token", false, nil)
		return
	}
	nowMs := oh.NowMillis()
	input := introvoprf.LinkTokenInput(epoch, nonce)
	if !tokenGenuine(epoch, input, y, nowMs) {
		return
	}
	tokenHash := introvoprf.TokenHash(input)
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(openSQL, req.RvID, req.AuthHash, tokenHash, epoch, nowMs+oh.LinkRendezvousLifeMs),
		oh.Query(openStateSQL, req.RvID, tokenHash),
	})
	if err != nil {
		oh.AckDBError("link-relay: step:open", err)
		return
	}
	if len(res.Results) != 2 {
		oh.LogError("link-relay: step:open malformed envelope")
		oh.AckError("STORAGE_ERROR", "the rendezvous was not confirmed", true)
		return
	}
	if res.At(0).RowsAffected == 1 {
		oh.AckOk(map[string]interface{}{"expires_at_ms": nowMs + oh.LinkRendezvousLifeMs})
		return
	}
	for _, row := range res.At(1).Rows {
		if row["token_hash"] != tokenHash {
			continue
		}
		// The same token, rendezvous and secret: an open whose answer was lost.
		if row["rv_id"] == req.RvID && row["auth_hash"] == req.AuthHash {
			oh.AckOk(map[string]interface{}{"expires_at_ms": row["expires_at_ms"]})
			return
		}
		oh.AckReason("CONFLICT", "token_spent", false, nil)
		return
	}
	if len(res.At(1).Rows) == 0 {
		oh.LogError("link-relay: step:open inserted nothing and found nothing")
		oh.AckError("STORAGE_ERROR", "the rendezvous was not confirmed", true)
		return
	}
	oh.AckReason("CONFLICT", "rendezvous_exists", false, nil)
}

// tokenGenuine: the link token is of a redeemable month and its output is the
// server's own evaluation of its input under the link root with that month's
// info. On a refusal it has answered.
func tokenGenuine(epoch uint32, input, y []byte, nowMs int64) bool {
	if !oh.LinkRedeemableEpoch(epoch, nowMs) {
		oh.AckReason("AUTH_FORBIDDEN", "token_invalid", false, nil)
		return false
	}
	seed, reason := oh.IntroSeed()
	if reason != "" {
		oh.AckIntroSeedRefusal(reason)
		return false
	}
	key, err := introvoprf.DeriveLinkRoot(seed)
	if err != nil {
		oh.LogError("link-relay: step:link_key")
		oh.AckError("SERVER_ERROR", "the link key could not be derived", false)
		return false
	}
	genuine, err := key.VerifyToken(input, introvoprf.LinkInfo(epoch), y)
	if err != nil {
		oh.LogError("link-relay: step:verify")
		oh.AckError("SERVER_ERROR", "the link token could not be evaluated", false)
		return false
	}
	if !genuine {
		oh.AckReason("AUTH_FORBIDDEN", "token_invalid", false, nil)
		return false
	}
	return true
}

// authorized reads the rendezvous's stored hash and compares the presented
// secret's SHA-256 with it in constant time. No such rendezvous and a wrong
// secret are one answer, rendezvous_unknown. On a refusal it has answered.
func authorized(rvID, auth string) bool {
	if !oh.IsLowerHex(auth, oh.LinkSecretHexLen) {
		oh.AckReason("VALIDATION_FAILED", "auth", false, nil)
		return false
	}
	var rows []struct {
		AuthHash string `json:"auth_hash"`
	}
	if !oh.DBQueryInto(authSQL, []interface{}{rvID}, &rows) {
		oh.LogError("link-relay: step:auth_read")
		oh.AckError("STORAGE_ERROR", "the rendezvous could not be read", true)
		return false
	}
	secret, _ := hex.DecodeString(auth)
	sum := sha256.Sum256(secret)
	var stored []byte
	if len(rows) == 1 {
		stored, _ = hex.DecodeString(rows[0].AuthHash)
	}
	// Compared whatever was found (an empty stored hash never matches), so the
	// answer's work does not say whether the rendezvous exists.
	if subtle.ConstantTimeCompare(sum[:], stored) != 1 {
		oh.AckReason("NOT_FOUND", "rendezvous_unknown", false, nil)
		return false
	}
	return true
}

func put(req request) {
	if req.Slot == nil || *req.Slot < 1 || *req.Slot > oh.LinkSlots {
		oh.AckReason("VALIDATION_FAILED", "slot", false, nil)
		return
	}
	blob, err := base64.StdEncoding.Strict().DecodeString(req.Blob)
	if err != nil || len(blob) != oh.LinkSlotBytes {
		oh.AckReason("VALIDATION_FAILED", "blob_size", false, nil)
		return
	}
	if !authorized(req.RvID, req.Auth) {
		return
	}
	slot := *req.Slot
	sum := sha256.Sum256(blob)
	blobHash := hex.EncodeToString(sum[:])
	nowMs := oh.NowMillis()
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(putSQL, req.RvID, slot, req.Blob, blobHash, req.RvID, nowMs, slot, req.RvID, slot),
		oh.Exec(eraseSQL, req.RvID, slot, slot, req.RvID, slot, blobHash),
		oh.Exec(extendSQL, nowMs+oh.LinkRendezvousLifeMs, req.RvID, nowMs, req.RvID, slot, blobHash),
		oh.Query(putStateSQL, slot, slot, req.RvID),
	})
	if err != nil {
		oh.AckDBError("link-relay: step:put", err)
		return
	}
	if len(res.Results) != 4 {
		oh.LogError("link-relay: step:put malformed envelope")
		oh.AckError("STORAGE_ERROR", "the slot was not confirmed", true)
		return
	}
	state := res.At(3).Rows
	if len(state) != 1 {
		// Authorized a moment ago, gone now: pruned in between.
		oh.AckReason("NOT_FOUND", "rendezvous_unknown", false, nil)
		return
	}
	held, _ := state[0]["held"].(string)
	expires := state[0]["expires_at_ms"]
	switch {
	case held == blobHash:
		// Written now, or a retry of bytes this slot already holds.
		oh.AckOk(map[string]interface{}{"ok": true, "expires_at_ms": expires})
	case asInt(expires) <= nowMs:
		oh.AckReason("NOT_FOUND", "rendezvous_expired", false, nil)
	case held != "":
		oh.LogInfo("link-relay: step:put slot_taken")
		oh.AckReason("CONFLICT", "slot_taken", false, nil)
	case slot > 1 && asInt(state[0]["prev"]) != 1:
		oh.AckReason("CONFLICT", "slot_out_of_order", false, nil)
	default:
		oh.LogError("link-relay: step:put inserted nothing for no reason found")
		oh.AckError("STORAGE_ERROR", "the slot was not confirmed", true)
	}
}

func get(req request) {
	if req.AfterSlot == nil || *req.AfterSlot < 0 || *req.AfterSlot > oh.LinkSlots {
		oh.AckReason("VALIDATION_FAILED", "after_slot", false, nil)
		return
	}
	if !authorized(req.RvID, req.Auth) {
		return
	}
	nowMs := oh.NowMillis()
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(countGetSQL, req.RvID, nowMs, oh.LinkGetBudget),
		oh.Query(slotsSQL, req.RvID, *req.AfterSlot),
		oh.Query(getStateSQL, req.RvID),
	})
	if err != nil {
		oh.AckDBError("link-relay: step:get", err)
		return
	}
	if len(res.Results) != 3 {
		oh.LogError("link-relay: step:get malformed envelope")
		oh.AckError("STORAGE_ERROR", "the slots were not confirmed", true)
		return
	}
	state := res.At(2).Rows
	if len(state) != 1 {
		oh.AckReason("NOT_FOUND", "rendezvous_unknown", false, nil)
		return
	}
	if res.At(0).RowsAffected != 1 {
		// Not counted: expired, or past its budget. The slots read beside it
		// are not answered.
		if asInt(state[0]["expires_at_ms"]) <= nowMs {
			oh.AckReason("NOT_FOUND", "rendezvous_expired", false, nil)
			return
		}
		oh.AckReason("RATE_LIMITED", "link_get_budget", false, nil)
		return
	}
	slots := make([]map[string]interface{}, 0, len(res.At(1).Rows))
	for _, r := range res.At(1).Rows {
		slots = append(slots, map[string]interface{}{"slot": asInt(r["slot"]), "blob": r["blob"]})
	}
	oh.AckOk(map[string]interface{}{"slots": slots, "expires_at_ms": state[0]["expires_at_ms"]})
}

// asInt reads a number from a row (JSON numbers decode as float64).
func asInt(v interface{}) int64 {
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}
