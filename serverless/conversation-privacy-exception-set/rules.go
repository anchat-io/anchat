package main

// The rules a write is checked and merged against, and the peer-visible half of
// a Ghost Trail change. Every helper that refuses also acks, and says so.

import (
	oh "anchat/serverless/oramahost"
)

// readStored returns the stored exception row (zeros when there is none). A
// failed read refuses (retryable) rather than guessing zeros, which could revoke
// an exception or mistake a revoke for a grant.
func readStored(req request) (exceptionRow, bool) {
	var rows []exceptionRow
	if !oh.DBQueryInto(
		`SELECT ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt
		 FROM conversation_privacy_exceptions
		 WHERE conversation_id = ? AND user_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID, req.UserID}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "failed to read the exception", true)
		return exceptionRow{}, false
	}
	if len(rows) == 0 {
		return exceptionRow{}, true
	}
	return rows[0], true
}

// turnsOn reports whether the request switches a flag on that is stored off.
func turnsOn(sent *int, stored int) bool {
	return sent != nil && *sent != 0 && stored == 0
}

// refuseWalletGrant refuses (and acks) a Wallet Cloak grant, on any
// conversation. Only a contact can send crypto, so the exception only ever
// meant something on a DM — and a DM has no server row: its Wallet
// Cloak exception is the granter's own account record, told to the peer as a
// `privacy.exempt` deposit. On a group it would be a row nothing
// honours and a screen that lists something meaningless. No read decides it.
// Revoking stays possible, as for every flag.
func refuseWalletGrant() {
	oh.AckReason("VALIDATION_FAILED", reasonWalletCloakNotHere, false, nil)
}

// reasonWalletCloakNotHere names the refusal of a Wallet Cloak grant: the
// exception is the device's own record, never a server row.
const reasonWalletCloakNotHere = "wallet_cloak_exception_is_a_contact_record"

// refuseRoomGrant refuses (and acks) a grant on a ROOM. The unit of
// the decision is the group: it covers General and every room, including rooms
// made later, and the member-list half of Ghost Trail can only ever be granted
// at group level anyway. Refused rather than quietly accepted, because a client
// on an older build would otherwise keep writing rows that nothing honours and
// nothing lists.
//
// Called for GRANTS only, for the same reason the tier gate is: revoking must
// always be possible. Rooms excepted before this rule existed have to remain
// removable, or the rule would trap somebody in an exposure they asked to end.
func refuseRoomGrant(conversationID string) bool {
	var isRoom []struct {
		ParentGroupID string `json:"parent_group_id"`
	}
	// A failed read refuses, retryably, like readStored: read
	// as "not a room" it let a grant onto a room, a row nothing
	// honours and nothing lists.
	if !oh.DBQueryInto(
		`SELECT parent_group_id FROM group_rooms WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{conversationID}, &isRoom,
	) {
		oh.AckError("STORAGE_ERROR", "failed to read the conversation's room", true)
		return true
	}
	if len(isRoom) == 1 {
		oh.AckError("VALIDATION_FAILED", "exceptions are granted on the group, not on one of its rooms", false)
		return true
	}
	return false
}

// ghostTrailWrite is the peer-visible half of a Ghost Trail change, as parts
// of the exception's own commit: the participant flag, and its event
// on the conversation topic at that topic's own seq — Across, for the one
// conversation — with `server_seq` that seq, the axis the participant row is
// ordered on. Nothing when the request carries no Ghost Trail flag.
// The event carries the Ghost Trail flag only: Voice Mask and Wallet Cloak
// would tell the other members something about the granter that changes
// nothing for them.
func ghostTrailWrite(w oh.ClientWrite, req request) oh.Write {
	if req.GhostTrailExempt == nil {
		return oh.Write{}
	}
	marks, events := w.Across(oh.Across{
		Name: "ghost-trail-exempt",
		Refs: oh.Cond{SQL: `SELECT ? AS ref`, Args: []interface{}{req.ConversationID}},
		Event: oh.AcrossEvent{
			Type: "participant.ghost-trail-exempt-changed",
			JSON: `json_object('conversation_id', m.ref, 'user_id', p.user_id,
			                   'ghost_trail_exempt', p.ghost_trail_exempt, 'updated_at', k.updated_at,
			                   'server_timestamp', (unixepoch('now') * 1000))`,
			Joins: `JOIN conversation_participants p ON p.conversation_id = m.ref AND p.user_id = ?
			        CROSS JOIN (SELECT ? AS updated_at) k`,
			IDs:      `json_object('conversation_id', m.ref)`,
			JoinArgs: []interface{}{req.UserID, req.UpdatedAt},
		},
	})
	applied := w.Applied()
	return oh.Write{
		Marks: marks,
		// Narrow on purpose: one column, by (conversation, user), so a privacy
		// flag can never disturb a role or an acceptance state.
		Change: []oh.DBOp{oh.Exec(
			`UPDATE conversation_participants SET ghost_trail_exempt = ?
			 WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
			append([]interface{}{flag(req.GhostTrailExempt), req.ConversationID, req.UserID}, applied.Args...)...,
		)},
		Owe: events,
	}
}

// grants reports whether the request carries a flag switched ON. What it
// carries, not what turns on against the stored row: that is decided in the
// commit (grantGuard), where it cannot move.
func grants(req request) bool {
	return (req.GhostTrailExempt != nil && *req.GhostTrailExempt != 0) ||
		(req.VoiceMaskExempt != nil && *req.VoiceMaskExempt != 0) ||
		(req.WalletCloakExempt != nil && *req.WalletCloakExempt != 0)
}

// staleGrantReason is the machine-readable refusal of a grant that did not know
// about a decision another device made. The client reads it to tell
// the user the exception was changed elsewhere; a refused room or tier gate
// is a different fact with a different answer.
const staleGrantReason = "decided_on_another_device"

// The guard of one flag, as the commit reads it once as it starts. Holds when
// the request does not switch the flag on, or the flag is already on (nothing is
// exposed that was not), or no decision of ANOTHER device stands above the
// grant's base_seq. Spelled out per flag so the server SQL lint reads each
// statement from the code, never built from a column name.
const (
	flagGuardHead = `(? = 0
	   OR EXISTS (SELECT 1 FROM conversation_privacy_exceptions
	               WHERE conversation_id = ? AND user_id = ? AND `
	flagGuardMid = ` = 1)
	   OR NOT EXISTS (SELECT 1 FROM conversation_privacy_decisions
	                   WHERE conversation_id = ? AND user_id = ? AND flag = '`
	flagGuardTail = `' AND device_id <> ? AND server_seq > ?))`

	ghostGuard  = flagGuardHead + "ghost_trail_exempt" + flagGuardMid + "ghost_trail_exempt" + flagGuardTail
	voiceGuard  = flagGuardHead + "voice_mask_exempt" + flagGuardMid + "voice_mask_exempt" + flagGuardTail
	walletGuard = flagGuardHead + "wallet_cloak_exempt" + flagGuardMid + "wallet_cloak_exempt" + flagGuardTail
)

// grantGuard is the commit's guard: every grant in the request knew about the
// last decision of the flag it switches on (see the header of function.go).
// A request with no grant is unguarded by it, because each clause is inert.
func grantGuard(req request) oh.Cond {
	base := uint64(0)
	if req.BaseSeq != nil {
		base = *req.BaseSeq
	}
	var args []interface{}
	for _, f := range []*int{req.GhostTrailExempt, req.VoiceMaskExempt, req.WalletCloakExempt} {
		on := 0
		if f != nil && *f != 0 {
			on = 1
		}
		args = append(args, on, req.ConversationID, req.UserID, req.ConversationID, req.UserID, *req.SenderDeviceID, base)
	}
	return oh.Cond{SQL: ghostGuard + " AND " + voiceGuard + " AND " + walletGuard, Args: args}
}

// recordDecision keeps each flag the request carries as that flag's last
// decision — grant or revoke, by this device, at the seq its event takes on the
// caller's feed (the commit's home seq, allocated before this runs). Only where
// the write applied. The row is never deleted when a flag goes off: it is the
// memory a later stale grant is judged against.
func recordDecision(w oh.ClientWrite, req request, feedTopic string) oh.DBOp {
	applied := w.Applied()
	args := []interface{}{req.ConversationID, req.UserID, *req.SenderDeviceID, feedTopic,
		flag(req.GhostTrailExempt), flag(req.VoiceMaskExempt), flag(req.WalletCloakExempt)}
	return oh.Exec(
		`INSERT INTO conversation_privacy_decisions
		   (conversation_id, user_id, flag, granted, device_id, server_seq)
		 SELECT ?, ?, f.flag, f.granted, ?, `+oh.SeqRefSQL()+`
		   FROM (SELECT 'ghost_trail_exempt' AS flag, ? AS granted
		         UNION ALL SELECT 'voice_mask_exempt', ?
		         UNION ALL SELECT 'wallet_cloak_exempt', ?) f
		  WHERE f.granted IS NOT NULL AND `+applied.SQL+`
		 ON CONFLICT(conversation_id, user_id, flag) DO UPDATE SET
		   granted = excluded.granted,
		   device_id = excluded.device_id,
		   server_seq = excluded.server_seq`,
		append(args, applied.Args...)...,
	)
}
