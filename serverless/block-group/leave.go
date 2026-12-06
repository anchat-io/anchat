package main

import (
	oh "anchat/serverless/oramahost"
)

// leavesSQL: the leave applies — the member's row is current, it is the row
// the device saw (or the device's own pending row, while the block stands), and
// the block applied (the commit's guard held: a stale block leaves nobody).
// Read against the state BEFORE the leave, so the seq, the mark and the leave
// itself all decide on the same fact.
func leavesSQL(w oh.ClientWrite, req request) oh.Cond {
	var seen interface{}
	if req.MemberSeq != nil {
		seen = *req.MemberSeq
	}
	pending := 0
	if req.MemberPending {
		pending = 1
	}
	// A pending row compares on nothing the server moved; it holds only while
	// the block itself stands (this commit's activation ran before the leave).
	return oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		         AND ((? IS NOT NULL AND (server_seq IS NULL OR server_seq <= ?))
		              OR (? = 1 AND ` + oh.BlockStandsSQL(oh.BlockGroup) + `)))
		     AND EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`,
		Args: []interface{}{
			req.ConversationID, req.UserID, seen, seen, pending,
			req.UserID, req.ConversationID, w.Key(),
		},
	}
}

// leftCond: this commit's leave applied — marked when it was decided
// (leaveOps), read by everything that rides on it.
func leftCond(w oh.ClientWrite) oh.Cond {
	return oh.Cond{SQL: `EXISTS (SELECT 1 FROM commit_marks WHERE key = ? AND name = 'left')`,
		Args: []interface{}{w.Key()}}
}

// leaveOps — in the block's commit, after its instance: the leave decided
// once (leavesSQL) and marked; the conversation's seq allocated only for a
// leave (members read that topic, and it must not move for a block that left
// nobody); the leave, at that seq, ending the member's role with the
// membership (oh.RoleOnReturnSQL); the member's privacy exceptions
// ending.
func leaveOps(w oh.ClientWrite, req request) []oh.DBOp {
	leaves := leavesSQL(w, req)
	left := leftCond(w)
	convTopic := "conversation/" + req.ConversationID
	ops := []oh.DBOp{oh.Exec(
		`INSERT INTO commit_marks (key, name, ref, topic) SELECT ?, 'left', ?, ? WHERE `+leaves.SQL,
		append([]interface{}{w.Key(), req.ConversationID, convTopic}, leaves.Args...)...,
	)}
	ops = append(ops, oh.SeqAllocWhereOps(convTopic, left)...)
	ops = append(ops,
		oh.Exec(
			`UPDATE conversation_participants
			 SET left_at = ?, server_seq = `+oh.RowSeqSQL()+`,
			     role = `+oh.RoleOnReturnSQL+`
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND `+left.SQL,
			req.BlockedAt, convTopic, req.ConversationID, req.UserID, w.Key(),
		),
	)
	ops = append(ops, oh.EndMemberExceptionsOps(req.ConversationID, req.UserID, left)...)
	// A departed admin carries no group avatar's charge.
	return append(ops, oh.GroupAvatarChargeOp(req.ConversationID, left))
}
