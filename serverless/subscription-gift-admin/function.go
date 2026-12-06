// subscription-gift-admin — the gift codes: create,
// list, revoke and see who redeemed. `gift_codes` and `gift_redemptions`
// (migration 0187), redeemed by subscription-gift-redeem.
//
// internal: true — an admin caller only (`pnpm gift:<env>`, scripts/gift-codes.mjs),
// the gate the trial offer has. A client
// cannot call it, and a function.yaml that loses `internal: true` is caught by
// the deploy guard.
//
// THE SERVER NEVER SEES A CODE. The script draws the code on the operator's
// machine and sends `code_hash` (SHA-256 hex of the canonical code) alone; the
// plaintext is printed once there and is nowhere else. So there is no list of
// codes to give: `list` shows each code by its hash, with what it grants, how
// often it was redeemed, when it ends and whether it was revoked. A hash alone
// cannot be turned back into a code.
//
// Actions, one per call:
//
//	create       {code_hash, tier, period, max_redemptions, expires_at, note?}
//	list         {}
//	revoke       {code_hash}   — a revoked code is refused from then on; redemptions
//	                             already made keep their subscription
//	redemptions  {code_hash}   — who redeemed it and when
//
// Times are epoch milliseconds (the redeem function compares them with the
// host clock).
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Action         string `json:"action"`
	CodeHash       string `json:"code_hash"`
	Tier           string `json:"tier"`
	Period         string `json:"period"`
	MaxRedemptions int    `json:"max_redemptions"`
	ExpiresAt      int64  `json:"expires_at"`
	Note           string `json:"note"`
}

// maxRedemptionsCeiling bounds a code's limit: a code is a gift to a few people,
// and a limit past this is a typo (or a code that is a public coupon, which
// this is not).
const maxRedemptionsCeiling = 10000

const maxNote = 200

// listLimit: the most codes `list` answers, newest first.
const listLimit = 500

type codeRow struct {
	CodeHash       string  `json:"code_hash"`
	Tier           string  `json:"tier"`
	Period         string  `json:"period"`
	MaxRedemptions int     `json:"max_redemptions"`
	RedeemedCount  int     `json:"redeemed_count"`
	ExpiresAt      int64   `json:"expires_at"`
	RevokedAt      *int64  `json:"revoked_at"`
	Note           *string `json:"note"`
	CreatedAt      int64   `json:"created_at"`
}

const codeColumns = `code_hash, tier, period, max_redemptions, redeemed_count, expires_at, revoked_at, note, created_at`

// validHash: a SHA-256, so 64 lowercase hex digits.
func validHash(h string) bool {
	if len(h) != 64 {
		return false
	}
	for i := 0; i < len(h); i++ {
		c := h[i]
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func codeJSON(r codeRow) map[string]interface{} {
	return map[string]interface{}{
		"code_hash": r.CodeHash, "tier": r.Tier, "period": r.Period,
		"max_redemptions": r.MaxRedemptions, "redeemed_count": r.RedeemedCount,
		"expires_at": r.ExpiresAt, "revoked_at": r.RevokedAt, "note": r.Note,
		"created_at": r.CreatedAt,
	}
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "create":
		create(req)
	case "list":
		list()
	case "revoke":
		revoke(req)
	case "redemptions":
		redemptions(req)
	default:
		oh.AckError("VALIDATION_FAILED", "action is create, list, revoke or redemptions", false)
	}
}

func create(req request) {
	if !validHash(req.CodeHash) {
		oh.AckError("VALIDATION_FAILED", "code_hash is 64 lowercase hex digits", false)
		return
	}
	if req.Tier != "PREMIUM" && req.Tier != "VIP" {
		oh.AckError("VALIDATION_FAILED", "tier is PREMIUM or VIP", false)
		return
	}
	if _, ok := oh.SubscriptionPeriodDays[req.Period]; !ok {
		oh.AckError("VALIDATION_FAILED", "period is 1mo, 6mo or 1yr", false)
		return
	}
	if req.MaxRedemptions < 1 || req.MaxRedemptions > maxRedemptionsCeiling {
		oh.AckError("VALIDATION_FAILED", fmt.Sprintf("max_redemptions is a whole number from 1 to %d", maxRedemptionsCeiling), false)
		return
	}
	now := oh.NowMillis()
	if req.ExpiresAt <= now {
		oh.AckError("VALIDATION_FAILED", "expires_at must be in the future", false)
		return
	}
	if len(req.Note) > maxNote {
		oh.AckError("VALIDATION_FAILED", fmt.Sprintf("note is at most %d characters", maxNote), false)
		return
	}
	var note interface{}
	if req.Note != "" {
		note = req.Note
	}
	// A plain INSERT, as a one-statement commit so the host names a broken key:
	// a hash that is held already is a code drawn twice (or a call sent twice),
	// refused by name and never overwritten.
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO gift_codes (code_hash, tier, period, max_redemptions, redeemed_count, expires_at, revoked_at, note, created_at)
		 VALUES (?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
		req.CodeHash, req.Tier, req.Period, req.MaxRedemptions, req.ExpiresAt, note, now,
	)}); err != nil {
		if oh.ConstraintFailedAt(err, 0) {
			oh.AckReason("CONFLICT", "code_exists", false, nil)
			return
		}
		oh.AckDBError("failed to create the gift code", err)
		return
	}
	var rows []codeRow
	if err := oh.DBQueryV2(`SELECT `+codeColumns+` FROM gift_codes WHERE code_hash = ?`, []interface{}{req.CodeHash}, &rows); err != nil {
		oh.AckDBError("failed to read the gift code", err)
		return
	}
	if len(rows) != 1 {
		oh.AckError("SERVER_ERROR", "the gift code did not read back", false)
		return
	}
	oh.AckOk(map[string]interface{}{"code": codeJSON(rows[0])})
}

func list() {
	var rows []codeRow
	if err := oh.DBQueryV2(`SELECT `+codeColumns+` FROM gift_codes ORDER BY created_at DESC, code_hash LIMIT ?`,
		[]interface{}{listLimit}, &rows); err != nil {
		oh.AckDBError("failed to list the gift codes", err)
		return
	}
	out := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		out = append(out, codeJSON(r))
	}
	oh.AckOk(map[string]interface{}{"codes": out, "now": oh.NowMillis()})
}

func revoke(req request) {
	if !validHash(req.CodeHash) {
		oh.AckError("VALIDATION_FAILED", "code_hash is 64 lowercase hex digits", false)
		return
	}
	// One statement: a code revoked twice keeps its first moment.
	n, err := oh.DBExecuteV2(`UPDATE gift_codes SET revoked_at = ? WHERE code_hash = ? AND revoked_at IS NULL`,
		[]interface{}{oh.NowMillis(), req.CodeHash})
	if err != nil {
		oh.AckDBError("failed to revoke the gift code", err)
		return
	}
	var rows []codeRow
	if err := oh.DBQueryV2(`SELECT `+codeColumns+` FROM gift_codes WHERE code_hash = ?`, []interface{}{req.CodeHash}, &rows); err != nil {
		oh.AckDBError("failed to read the gift code", err)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "no such gift code", false)
		return
	}
	// Two facts apart: revoked now, and revoked before (the answer says which).
	oh.AckOk(map[string]interface{}{"code": codeJSON(rows[0]), "revoked_now": n == 1})
}

func redemptions(req request) {
	if !validHash(req.CodeHash) {
		oh.AckError("VALIDATION_FAILED", "code_hash is 64 lowercase hex digits", false)
		return
	}
	var codes []codeRow
	if err := oh.DBQueryV2(`SELECT `+codeColumns+` FROM gift_codes WHERE code_hash = ?`, []interface{}{req.CodeHash}, &codes); err != nil {
		oh.AckDBError("failed to read the gift code", err)
		return
	}
	if len(codes) == 0 {
		oh.AckError("NOT_FOUND", "no such gift code", false)
		return
	}
	var rows []struct {
		UserID     string `json:"user_id"`
		RedeemedAt int64  `json:"redeemed_at"`
	}
	if err := oh.DBQueryV2(`SELECT user_id, redeemed_at FROM gift_redemptions WHERE code_hash = ? ORDER BY redeemed_at, user_id`,
		[]interface{}{req.CodeHash}, &rows); err != nil {
		oh.AckDBError("failed to read the redemptions", err)
		return
	}
	out := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		out = append(out, map[string]interface{}{"user_id": r.UserID, "redeemed_at": r.RedeemedAt})
	}
	oh.AckOk(map[string]interface{}{"code": codeJSON(codes[0]), "redemptions": out})
}
