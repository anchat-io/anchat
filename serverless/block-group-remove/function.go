// block-group-remove — handler for `block.group-remove`. Ends the group block.
//
// Taken only from a device that knew the pair's last change (oramahost/blocks.go): an unblock queued on a phone that was offline while another
// device blocked the group again is refused `stale_write`. An unblock never
// re-joins: leaving was the block's own membership change, and stays.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ChangeID       string  `json:"change_id"`
	UserID         string  `json:"user_id"`
	ConversationID string  `json:"conversation_id"`
	EndedAt        string  `json:"ended_at"`
	BaseSeq        *uint64 `json:"base_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ChangeID == "" || req.UserID == "" || req.ConversationID == "" || req.EndedAt == "" {
		oh.AckError("VALIDATION_FAILED", "change_id, user_id, conversation_id, ended_at required", false)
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

	block := oh.BlockValue{
		Kind: oh.BlockGroup, Owner: req.UserID, Target: req.ConversationID, At: req.EndedAt,
	}
	notices := []oh.BlockNotice{{
		Topic: oh.BlocksTopic(req.UserID), Type: "group.unblocked",
		Data: map[string]interface{}{
			"v":               oh.BlockEventVersion,
			"user_id":         req.UserID,
			"conversation_id": req.ConversationID,
			"ended_at":        req.EndedAt,
		},
	}}
	// The change id is the request: every send of it is answered as the
	// first was, from the answer its commit built.
	w, done := oh.BeginWrite("block.group-remove", caller, req.ChangeID, req)
	if done {
		return
	}
	if !oh.AckBlockBudgetSpent(caller) {
		return
	}
	d, ok := block.Decide(caller, req.BaseSeq)
	if !ok {
		return
	}
	part := oh.BlockChange(w, d, block, true, notices, map[string]string{
		"conversation_id": req.ConversationID,
	})
	w.Commit(oh.Write{
		Home:   oh.BlocksTopic(block.Owner),
		Guard:  d.Guard(),
		Change: part.Change,
		Owe:    part.Owe,
	}, oh.BlockAnswer(block, true, `json_object()`), d.Refusal())
}
