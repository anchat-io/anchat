package oramahost

import "encoding/json"

// The statements a block change commits (blocks.go). Every one holds only where
// the write applied (`Applied`, the commit's own record) — the stale guard is
// the commit's, so a refused change writes, announces and ends nothing.

// targetAliveSQL: what the block names still exists — a group not deleted.
// One arg: the target. (The only kind the server still holds, .)
func targetAliveSQL(kind BlockKind) string {
	if kind != BlockGroup {
		panic("targetAliveSQL: no block of kind " + string(kind) + " is held by the server")
	}
	return `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?
		          AND conversation_type = 'GROUP'
		          AND (status IS NULL OR status != 'DELETED'))`
}

// activateBlockOp sets the pair's block: a new row, or the standing one moved to
// this change's seq and time. Under the guard (the target exists: BlockGuard).
func activateBlockOp(b BlockValue, blocksTopic string, applied Cond) DBOp {
	t := blockTables[b.Kind]
	args := []interface{}{b.Owner, b.Target, b.At, blocksTopic}
	return Exec(
		`INSERT INTO `+t.name+` (`+t.owner+`, `+t.target+`, blocked_at, server_seq)
		 SELECT ?, ?, ?, `+SeqRefSQL()+`
		  WHERE `+applied.SQL+`
		 ON CONFLICT(`+t.owner+`, `+t.target+`) DO UPDATE SET
		   blocked_at = excluded.blocked_at,
		   server_seq = excluded.server_seq`,
		append(args, applied.Args...)...,
	)
}

// endBlockOps ends the pair's block. (It used to leave a mark first, saying
// whether a block stood, for a notice to the PERSON blocked; that notice went
// with the person's block, and no kind the server still holds tells
// the other side anything.)
func endBlockOps(b BlockValue, applied Cond) []DBOp {
	t := blockTables[b.Kind]
	return []DBOp{
		Exec(
			`DELETE FROM `+t.name+` WHERE `+t.owner+` = ? AND `+t.target+` = ? AND `+applied.SQL,
			append([]interface{}{b.Owner, b.Target}, applied.Args...)...,
		),
	}
}

// Cond is a SQL condition with its args.
type Cond struct {
	SQL  string
	Args []interface{}
}

// seqAllocWhereOps allocates `topic`'s next seq only where `c` holds in the
// commit — the seed and the bump of SeqAllocOps, each under the condition.
func seqAllocWhereOps(topic string, c Cond) []DBOp {
	return []DBOp{
		Exec(`INSERT INTO event_seq (topic, next_seq) SELECT ?, 0 WHERE `+c.SQL+`
		      ON CONFLICT(topic) DO NOTHING`, append([]interface{}{topic}, c.Args...)...),
		Exec(`UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic = ? AND `+c.SQL,
			append([]interface{}{topic}, c.Args...)...),
	}
}

// SeqAllocWhereOps is seqAllocWhereOps for a change riding a block (block-group's
// leave): a conversation's seq moves only when the leave applies.
func SeqAllocWhereOps(topic string, c Cond) []DBOp { return seqAllocWhereOps(topic, c) }

// blockNoticeOp appends the notice's event only where the change was written
// (the write's own record, Applied). Every copy carries the change's seq as
// `server_seq`, its axis whichever topic delivers it.
func blockNoticeOp(n BlockNotice, blocksTopic string, written Cond) DBOp {
	data, _ := json.Marshal(n.Data)
	body := `json_set(?, '$.server_seq', ` + SeqRefSQL() + `)`
	bodyArgs := []interface{}{string(data), blocksTopic}
	all := append([]interface{}{n.Topic, n.Topic, n.Type}, bodyArgs...)
	all = append(all, written.Args...)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT ?, `+SeqRefSQL()+`, ?, `+body+`, (unixepoch('now') * 1000)
		 WHERE `+written.SQL+`
		 ON CONFLICT(topic, seq) DO NOTHING`,
		all...,
	)
}

// BlockStandsSQL: the pair's block stands. Args: the owner, the target.
func BlockStandsSQL(kind BlockKind) string {
	t := blockTables[kind]
	return `EXISTS (SELECT 1 FROM ` + t.name + ` WHERE ` + t.owner + ` = ? AND ` + t.target + ` = ?)`
}

// WHO MAY BE INVITED. An invitation — participant-add's, and the
// initial members of conversation-create-group — is written only for an
// invitee who has not blocked the group. The check is INSIDE the statement that
// writes the invitation and inside the guard that decides whether the write
// applies: read before the commit, a block landing between the read and the
// insert admitted the very person who had just blocked. One predicate, so the
// two senders cannot drift.
//
// A person's block of the INVITER is not the server's to judge:
// it is the invitee's own account record, and the invitee's device declines an
// invitation from an account it blocked.
//
// The invitee is a SQL expression naming a column of the statement's own
// source (never a placeholder, so the predicate's args are the same wherever
// it stands). Its one arg is the conversation.

// InviteeNotBlockingGroup: the invitee has not blocked this group (group_blocks).
func InviteeNotBlockingGroup(invitee, conversationID string) Cond {
	return Cond{
		SQL:  `NOT EXISTS (SELECT 1 FROM group_blocks WHERE conversation_id = ? AND user_id = ` + invitee + `)`,
		Args: []interface{}{conversationID},
	}
}

// The invitees are one JSON array (an arg), read with json_each as `j` — a
// single parameter however many are invited.

// AnyInviteeAdmitted holds when at least one invitee of the array may be
// invited. Args: the array, then InviteeNotBlockingGroup's.
func AnyInviteeAdmitted(inviteesJSON, conversationID string) Cond {
	c := InviteeNotBlockingGroup("j.value", conversationID)
	return Cond{`EXISTS (SELECT 1 FROM json_each(?) j WHERE ` + c.SQL + `)`,
		append([]interface{}{inviteesJSON}, c.Args...)}
}

// EveryInviteeAdmitted holds when no invitee of the array has blocked the
// group — what an admission signed onto the group's chain needs, since its link
// names every one of them.
func EveryInviteeAdmitted(inviteesJSON, conversationID string) Cond {
	c := InviteeNotBlockingGroup("j.value", conversationID)
	return Cond{`NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT ` + c.SQL + `)`,
		append([]interface{}{inviteesJSON}, c.Args...)}
}

// AdmittedInviteesJSON is, as an expression, the JSON array of the invitees who
// may be invited, in the order they were named — read in the commit, over the
// state the invitations were written on.
func AdmittedInviteesJSON(inviteesJSON, conversationID string) Cond {
	c := InviteeNotBlockingGroup("j.value", conversationID)
	return Cond{`json((SELECT json_group_array(a.value) FROM
		        (SELECT j.value AS value FROM json_each(?) j WHERE ` + c.SQL + ` ORDER BY j.key) a))`,
		append([]interface{}{inviteesJSON}, c.Args...)}
}

// SkippedInviteesCount is, as an expression, how many invitees may not be
// invited. A count and never who: a block is its blocker's to keep.
func SkippedInviteesCount(inviteesJSON, conversationID string) Cond {
	c := InviteeNotBlockingGroup("j.value", conversationID)
	return Cond{`(SELECT count(*) FROM json_each(?) j WHERE NOT ` + c.SQL + `)`,
		append([]interface{}{inviteesJSON}, c.Args...)}
}

// The reasons an invitation refused for a block is told apart by (code
// USER_BLOCKED): nobody left to invite, or an admission signed for a group
// that would not hold all of its members. Neither names anyone.
const (
	AllInviteesBlocked = "all_invitees_blocked"
	SomeInviteeBlocked = "some_invitee_blocked"
)

// ReasonJoinRequestNotAccepted names a join request the group does not take.
// Who may ask is the group's ban list (groupbans.go; an earlier check
// read it off the admins' personal blocks, and that is gone): the requester
// learns only that this group does not accept a request from them, never that
// they are banned, and the cause is the function's own log line.
const ReasonJoinRequestNotAccepted = "join_request_not_accepted"

// AckJoinRequestNotAccepted refuses a join request for good, in words that say
// nothing of the cause.
func AckJoinRequestNotAccepted() {
	AckErrorWithDetails("AUTH_FORBIDDEN", "this group is not accepting a request from you", false,
		map[string]interface{}{"reason": ReasonJoinRequestNotAccepted})
}
