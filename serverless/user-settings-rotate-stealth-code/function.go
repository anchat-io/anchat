// user-settings-rotate-stealth-code — handler for `user-settings.rotate-stealth-code`.
// Stores the pair-code a DEVICE generated, as its keyed tag and nothing more.
//
// THE DEVICE DRAWS THE CODE.
// It generates the six characters from its own CSPRNG over the 32-symbol
// alphabet, keeps them, mails them to its siblings (`profile.keys`) and sends
// them HERE once. The server checks the shape, tags the code (HMAC under
// USERNAME_PEPPER, oramahost/usertag.go) and stores `invite_code_tag`; it draws
// nothing, answers nothing that holds the code, and the request record digests
// the TAG, so no table the namespace keeps — the idempotency log included —
// holds a pair code to test candidates against. A code another account already
// holds is a named, final `CONFLICT` / `invite_code_taken` (the unique index on
// the tag is the word on it, also for two rotations that race): the device
// generates another and sends again.
//
// The code is a setting like any other (oramahost/decisions.go):
// a rotation is taken only from a device that knew the last decision on
// `invite_code`. A rotation queued on a phone that was offline while another
// device rotated would kill the code that device just drew and the user may
// have shared; it is refused `stale_write`, and the code stands.
package main

import (
	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
	// The outbox row's key (OutboxFlusher sets `nonce` on every op): one
	// rotation however often it is sent.
	Nonce string `json:"nonce"`
	// How far the deciding device had read the settings topic.
	BaseSeq *uint64 `json:"base_seq"`
	// The code the device generated: 6 characters of the 32-symbol alphabet.
	InviteCode string `json:"invite_code"`
}

// digested is the request as its record keeps it: the tag where the code was.
type digested struct {
	UserID  string  `json:"user_id"`
	Nonce   string  `json:"nonce"`
	BaseSeq *uint64 `json:"base_seq"`
	Tag     string  `json:"invite_code_tag"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}
	// The shape, by name and free: a request without a well-formed code is a
	// client bug, never a request to draw one on its behalf.
	code, shaped := oh.NormalizePairCode(req.InviteCode)
	if !shaped {
		oh.AckReason("VALIDATION_FAILED", "invite_code_invalid", false, nil)
		return
	}
	// The tag the lookup compares. A namespace without the pepper cannot store a
	// code, and says so.
	pepper, ok := oh.AckPepperOrFail("user-settings-rotate-stealth-code")
	if !ok {
		return
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormCode, code)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the pair code", false)
		return
	}

	// Right after auth and the shape. A rotation that landed and is
	// sent again is answered from its record, which holds no code. The request
	// key is the outbox row's nonce; BeginWrite refuses a rotation without one.
	w, done := oh.BeginWrite("user-settings.rotate-stealth-code", caller, req.Nonce,
		digested{req.UserID, req.Nonce, req.BaseSeq, tag})
	if done {
		return
	}
	// Charged before the commit that can answer `invite_code_taken`, taken or
	// not: unbudgeted, that answer sorted every code into held
	// and free for nothing. After the record: a send answered from it is free.
	if !oh.AckPairCodeBudgetSpent(caller, "user-settings-rotate-stealth-code") {
		return
	}
	// The same value as user-settings.update's `invite_code` (Invite Only
	// turned on writes a code too): one history, judged as one.
	home := "user/" + req.UserID + "/settings"
	d, ok := oh.Decide(caller, home, "settings", "", []string{"invite_code"}, req.BaseSeq)
	if !ok {
		return
	}

	// One commit: the tag, its event and the record land together or not at
	// all. The event says a code was rotated and carries none.
	applied := w.Applied()
	w.Commit(oh.Write{
		Home:  home,
		Guard: d.Guard(),
		Change: []oh.DBOp{
			oh.Exec(
				`INSERT INTO user_settings (user_id, invite_code_tag, updated_at)
				 SELECT ?, ?, ? WHERE `+applied.SQL+`
				 ON CONFLICT(user_id) DO UPDATE SET
				   invite_code_tag = excluded.invite_code_tag,
				   updated_at = excluded.updated_at`,
				append([]interface{}{req.UserID, tag, oh.NowIso()}, applied.Args...)...,
			),
			d.Record(w),
		},
		Event: w.Event(home, "stealth-code.rotated", map[string]interface{}{
			"user_id":          req.UserID,
			"server_timestamp": oh.NowMillis(),
		}, map[string]string{"user_id": req.UserID}, oh.StampServerSeq),
		// The only key this change can break is the tag's unique index: another
		// account holds the code. Nothing was written and no record either.
		Taken: func(at int) bool {
			if at != 0 {
				return false
			}
			oh.AckReason("CONFLICT", oh.ReasonInviteCodeTaken, false, nil)
			return true
		},
	}, oh.Done(map[string]interface{}{"rotated": true}), d.Refusal())
}
