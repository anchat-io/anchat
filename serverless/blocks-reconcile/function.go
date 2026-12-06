// blocks-reconcile — handler for `blocks.reconcile`. The server's blocks as
// they stand for the caller, which every device settles its own copy against
// on each connect (tickets 3173, 3179).
//
// Events alone cannot keep a device right: one is missed past the events
// log's retention, a device offline across the instance change never had the
// instances, a block refused while the app was closed leaves its intent in
// place. So this is the one authoritative writer of blocks on a device (the
// backfill no longer carries them), and it runs on every connect.
//
// What the caller gets — the blocks STANDING now, nothing else: every group
// block of theirs, with the seq of their own blocks topic it stands at. Group
// blocks are the blocker's alone.
//
// No person's block: it is the blocker's own account record,
// sealed to its own devices, and what it closes is the doors the blocker handed.
// The person blocked learns nothing — the reconcile used to tell them who
// blocked them, and no longer can: the server holds no such row. No person's
// CALLS block either: the blocker's account record
// `call-block` and a flag on the doors handed to that person, never a server
// row naming the pair.
//
// No ended block is sent. The device judges what this does not hold against
// what it held when it asked (reconcileBlocks.ts): every row it held then
// committed before this read, so one missing here no longer stands — ended or
// deleted, the device needs to know no more. A block is one row per pair: there is no instance to name, and nothing of an ended one to
// keep or send.
//
// Read on the leader: a follower behind would hand back a block already ended.
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	var groupBlocks []map[string]interface{}
	err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{
			// With the name recorded when the block was made (migration 0101): the device erased the conversation this user left,
			// its name with it, and keeps the name with the block. Never the
			// live conversation's: that told anyone who blocked a group by its
			// id its current name, and every rename after.
			oh.Query(
				`SELECT user_id, conversation_id, blocked_at, server_seq, name
				   FROM group_blocks WHERE user_id = ?`,
				caller),
		},
		[]interface{}{&groupBlocks},
		"",
	)
	if err != nil {
		oh.AckDBError("failed to read the blocks", err)
		return
	}
	oh.AckOk(map[string]interface{}{
		"group_blocks": nonNil(groupBlocks),
	})
}

// nonNil: a read that succeeded with no rows is the empty set, never null —
// the client reconciles against it.
func nonNil(rows []map[string]interface{}) []map[string]interface{} {
	if rows == nil {
		return []map[string]interface{}{}
	}
	return rows
}
