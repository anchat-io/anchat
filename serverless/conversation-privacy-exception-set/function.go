// conversation-privacy-exception-set — handler for
// `conversation.privacy-exception-set`.
//
// Lets a user lift, for ONE conversation, protections they have switched on
// account-wide. Three of them, and only three:
//
//	Ghost Trail   lifts seen-by, mentions, and appearance in member lists.
//	              NOT presence — online status and last seen stay hidden in
//	              every conversation, always. Presence is published once to
//	              everyone who can see it; there is no per-conversation version
//	              of it to grant.
//	Voice Mask    lifts the recording mask.
//	Wallet Cloak  lets a contact see your wallet address in their send picker. A DM's own exception: the granter's
//	              account record plus a `privacy.exempt` deposit to the peer, never this function. A grant here is refused by
//	              name; a revoke of an older row stored here still goes through.
//
// ── TWO WRITES, BECAUSE TWO DIFFERENT PARTIES ACT ON THIS ───────────────────
//
// The row in `conversation_privacy_exceptions` is the granter's own record. It
// answers "where have I lifted protection?", which is what the settings screens
// read, and it is what receipt-cursor-update consults before letting a read
// receipt reach peers. It publishes on `user/<uid>/feed` only.
//
// But the mention picker and the member list are filtered on the VIEWER's
// device, against the owner's Ghost Trail flag, which a peer reads from the owner's
// encrypted profile (the server's copy is user_settings). A row that only ever
// lands on the granter's own feed cannot be seen there, so the Ghost Trail flag
// is ALSO written to the granter's `conversation_participants` row and
// published on the conversation topic. Without that second write the exception
// would be inert for exactly the two things it exists to lift.
//
// That second publish is a disclosure and it is deliberate: the other side can
// infer an exception was granted. It was always inferable — being visible in
// the member list IS the exception, and the flag is already in the profile every
// key holder reads, so keeping the row private would have hidden the reason,
// never the effect.
//
// Voice Mask gets no second write. The mask is applied while recording, on the
// granter's own device, so nothing outside them needs to know.
//
// Both writes are ONE commit with their record: the private record
// at the granter's feed's seq — the write's home, the seq it answers with —
// and the Ghost Trail half at the conversation topic's own seq, stamped as the
// participant rows are, in the same commit (Across).
//
// ── A ROOM IS NOT A UNIT ──────────────────────────────────────────
//
// A room is its own CHANNEL conversation, and an exception used to be grantable
// on one. It no longer is: the group covers General and every room of it, now
// and later, and a room could never grant the member-list half at all, because
// the member list belongs to the group. Rooms are refused below rather than
// quietly accepted, so a client on an older build cannot keep writing rows that
// nothing honours and nothing lists.
//
// Nothing is fanned out to the rooms. The two viewer-side filters read the
// GROUP's participant row when the conversation is a room, which is a client
// read and needs no event; only the receipt suppression is server-enforced, and
// that resolves the group in receipt-cursor-update.
//
// ── A GRANT MUST HAVE KNOWN ABOUT THE REVOKE ──────────────────────
//
// An exception is decided from any device of the account, and a device that was
// offline can send its grant long after another device took the exception back.
// Applied, it would put back an exposure the user ended, and what was seen in
// between (a Wallet Cloak address, a read receipt) cannot be taken back.
//
// "Which is newer" cannot be answered from a clock (updated_at is the client's); what can be answered is "did the grant KNOW about the revoke". A
// grant therefore carries `base_seq`, how far its device had read
// `user/<uid>/feed` when the user decided, fixed when it was queued, and the
// device that sends it (`sender_device_id`, proven by the session — see
// oh.RequireActiveDevice). Every accepted decision is an event on that feed and
// is kept as the flag's last decision (conversation_privacy_decisions).
//
//   - a revoke always applies;
//   - a grant is refused, terminally, when the last decision on the flag was
//     made by ANOTHER device at a seq above the grant's base_seq. A device's own
//     decisions are known to it by construction — the outbox is FIFO per
//     conversation;
//   - a flag already on is not a grant (nothing is exposed that was not), so it
//     is not judged.
//
// The check is the commit's own guard, read once as the commit starts: a revoke
// landing between this function's reads and its commit refuses the grant the
// same way.
package main

import (
	oh "anchat/serverless/oramahost"
)

// Every flag is a pointer, because ABSENT and 0 mean different things: absent
// keeps what is stored, only an explicit value writes.
//
//   - A current client sends ONLY the flag it changes. A device that has not yet
//     received another device's change therefore cannot write that change back
//     — which for Wallet Cloak would hand an address out again, and an address
//     cannot be taken back.
//   - A build from before Wallet Cloak sends ghost and voice (the row it knows)
//     and no wallet flag, so it can never revoke a Wallet Cloak exception.
type request struct {
	ConversationID    string `json:"conversation_id"`
	UserID            string `json:"user_id"`
	GhostTrailExempt  *int   `json:"ghost_trail_exempt"`
	VoiceMaskExempt   *int   `json:"voice_mask_exempt"`
	WalletCloakExempt *int   `json:"wallet_cloak_exempt"`
	UpdatedAt         string `json:"updated_at"`
	// The device that decided, "" for an unprovisioned install (which no write
	// is taken from). Stamped by the outbox when it sends.
	SenderDeviceID *string `json:"sender_device_id"`
	// How far that device had read the caller's feed when the user decided;
	// required by a grant, meaningless to a revoke. A pointer: 0 ("had read
	// nothing") is an answer, absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

// exceptionRow is what is stored for (conversation, user); all zeros when there
// is no row.
type exceptionRow struct {
	GhostTrailExempt  int `json:"ghost_trail_exempt"`
	VoiceMaskExempt   int `json:"voice_mask_exempt"`
	WalletCloakExempt int `json:"wallet_cloak_exempt"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, user_id required", false)
		return
	}
	if req.GhostTrailExempt == nil && req.VoiceMaskExempt == nil && req.WalletCloakExempt == nil {
		oh.AckError("VALIDATION_FAILED", "no exception flag given", false)
		return
	}
	// The client owns wall-clock event time: never default this
	// server-side, or the stored time drifts by the network latency.
	if req.UpdatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "updated_at required", false)
		return
	}

	if req.SenderDeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "sender_device_id required (empty for an unprovisioned install)", false)
		return
	}
	if grants(req) && req.BaseSeq == nil {
		oh.AckError("VALIDATION_FAILED", "base_seq required to grant an exception", false)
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

	// The key identifies the ATTEMPT, not the desired state.
	//
	// It used to be conversation:ghost:voice, which reads as reasonable and is
	// wrong: add → remove → add saw the third call hit the FIRST call's record
	// and return early. Nothing written, nothing published, AckOk returned.
	//
	// updated_at is stamped once per decision and travels unchanged through
	// every outbox retry, so retries still dedupe while distinct decisions —
	// including a decision that restores an earlier state — never collide.
	//
	// The user is part of it too: both people of a chat can decide in the same
	// millisecond, and the second write must not be taken for a retry of the first.
	//
	// Right after auth, before the membership, stored-row, room and tier gates: a decision that landed and is sent again is answered as it
	// was — never judged again against the row it wrote, or refused because the
	// subscription lapsed since.
	w, done := oh.BeginWrite("conversation.privacy-exception-set", caller,
		oh.RequestKey(req.ConversationID, req.UserID, req.UpdatedAt), req)
	if done {
		return
	}

	// The device may write as this account — after the record check, so a
	// decision that landed and is sent again is answered even if the device was
	// removed since. The id recorded as the decider is this one, never a
	// claim the session did not bind.
	if !oh.RequireActiveDevice(caller, *req.SenderDeviceID) {
		return
	}

	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// What is stored decides the GATES — whether this request grants — never
	// what is written: the commit merges flag by flag itself (below).
	stored, ok := readStored(req)
	if !ok {
		return
	}
	// GRANTING means this request turns a flag ON that was off. Sending a flag
	// that is already on is not a grant, so taking one exception back while
	// another stays in the row is never tier-gated: revoking must always work.
	granting := turnsOn(req.GhostTrailExempt, stored.GhostTrailExempt) ||
		turnsOn(req.VoiceMaskExempt, stored.VoiceMaskExempt) ||
		turnsOn(req.WalletCloakExempt, stored.WalletCloakExempt)

	if turnsOn(req.WalletCloakExempt, stored.WalletCloakExempt) {
		refuseWalletGrant()
		return
	}

	// A ROOM cannot be GRANTED an exception; see refuseRoomGrant.
	if granting && refuseRoomGrant(req.ConversationID) {
		return
	}

	// Server-authoritative tier gate, mirroring canUseGhostTrail so a modified
	// client cannot bypass the UI lock. GRANTING only: revoking is always
	// allowed, so a user who has dropped to FREE can still take an exception
	// back and restore their own protection. Being unable to re-hide yourself
	// because a subscription lapsed would be the wrong direction to fail in.
	if granting {
		tier, err := oh.ResolveTier(caller)
		if err != nil {
			oh.AckTierReadFailed(err)
			return
		}
		if !oh.RequiresPaidTier(tier) {
			oh.AckError("TIER_GATE", "privacy exceptions require Premium or VIP", false)
			return
		}
	}

	// 1. Private record → the granter's own devices: the write's home.
	// 2. Ghost Trail only → the conversation (ghostTrailWrite), and only when
	//    THIS request carries the Ghost Trail flag. A write that changes only
	//    Voice Mask or Wallet Cloak publishes nothing there: an event at that
	//    moment, even with an unchanged value, would tell the other side that
	//    some exception just changed. Keyed on the request, not on a comparison
	//    with what was stored.
	feedTopic := "user/" + req.UserID + "/feed"
	ids := map[string]string{"conversation_id": req.ConversationID}
	ghost := ghostTrailWrite(w, req)

	// The merge is the commit's own, flag by flag: a flag the request carries
	// is written, one it leaves out keeps what the row holds as the commit
	// runs — never what a read before it found, so two devices deciding at
	// once each change only their own flag. Every flag off deletes the row
	// rather than storing zeros, so the table stays a list of exactly the
	// conversations where something has been given up. That list is what the
	// settings screens show and what makes "where am I exposed?" answerable
	// at a glance.
	g, v, wc := flag(req.GhostTrailExempt), flag(req.VoiceMaskExempt), flag(req.WalletCloakExempt)
	// The membership the exception belongs to, as the commit finds it: the
	// member's participant row's seq — a device ends the
	// exception with a leave at or after it, never with an earlier one.
	const memberSeq = `COALESCE((SELECT server_seq FROM conversation_participants
	                             WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL), 0)`
	applied := w.Applied()
	change := []oh.DBOp{
		oh.Exec(
			`INSERT INTO conversation_privacy_exceptions
			   (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, member_seq)
			 SELECT ?, ?, COALESCE(?, 0), COALESCE(?, 0), COALESCE(?, 0), ?, `+memberSeq+`
			  WHERE `+applied.SQL+`
			 ON CONFLICT(conversation_id, user_id) DO UPDATE SET
			   ghost_trail_exempt = COALESCE(?, ghost_trail_exempt),
			   voice_mask_exempt = COALESCE(?, voice_mask_exempt),
			   wallet_cloak_exempt = COALESCE(?, wallet_cloak_exempt),
			   updated_at = excluded.updated_at,
			   member_seq = excluded.member_seq`,
			append([]interface{}{req.ConversationID, req.UserID, g, v, wc, req.UpdatedAt, req.ConversationID, req.UserID},
				append(applied.Args, g, v, wc)...)...,
		),
		oh.Exec(
			`DELETE FROM conversation_privacy_exceptions
			 WHERE conversation_id = ? AND user_id = ?
			   AND ghost_trail_exempt = 0 AND voice_mask_exempt = 0 AND wallet_cloak_exempt = 0
			   AND `+applied.SQL,
			append([]interface{}{req.ConversationID, req.UserID}, applied.Args...)...,
		),
		recordDecision(w, req, feedTopic),
	}
	change = append(change, ghost.Change...)

	// The event is the row as the commit leaves it — zeros for a row it
	// deleted — built inside it, its server_seq the feed's.
	w.Commit(oh.Write{
		Home: feedTopic,
		// Read once as the commit starts: every grant knew the last decision of
		// its flag. A write refused here changes nothing and publishes nothing.
		Guard:  grantGuard(req),
		Marks:  ghost.Marks,
		Change: change,
		Event: w.EventFrom(feedTopic, "conversation.privacy-exception-set",
			`json_object('conversation_id', k.conversation_id, 'user_id', k.user_id,
			             'ghost_trail_exempt', COALESCE(e.ghost_trail_exempt, 0),
			             'voice_mask_exempt', COALESCE(e.voice_mask_exempt, 0),
			             'wallet_cloak_exempt', COALESCE(e.wallet_cloak_exempt, 0),
			             'member_seq', COALESCE(e.member_seq, 0),
			             'updated_at', k.updated_at, 'server_timestamp', (unixepoch('now') * 1000))`,
			`FROM (SELECT ? AS conversation_id, ? AS user_id, ? AS updated_at) k
			 LEFT JOIN conversation_privacy_exceptions e
			   ON e.conversation_id = k.conversation_id AND e.user_id = k.user_id`,
			[]interface{}{req.ConversationID, req.UserID, req.UpdatedAt}, ids, oh.StampServerSeq),
		Owe: ghost.Owe,
	}, oh.Done(map[string]interface{}{"conversation_id": req.ConversationID}),
		oh.Refused("CONFLICT", staleGrantReason))
}

// flag is a flag as the commit writes it: NULL for one the request leaves out
// (keep what is stored), else 0 or 1.
func flag(sent *int) interface{} {
	if sent == nil {
		return nil
	}
	if *sent != 0 {
		return 1
	}
	return 0
}
