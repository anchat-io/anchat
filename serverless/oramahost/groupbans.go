package oramahost

import "strings"

// A GROUP'S BAN LIST, KEPT APART FROM A PERSON'S BLOCK (migration 0188).
//
// An earlier check closed a group to a requester by reading the admins' PERSONAL blocks
// (user_blocks). That made one row stand for two facts: "this group does not
// take you" and "I want no contact with you". The ban is the first alone: one
// row per (group, person) in `group_bans`, written by group-ban and deleted by
// group-unban, held for the whole group whichever admin made it. The personal
// block keeps governing DMs, calls and requests exactly as before.
//
// WHAT A BAN DOES, on the server:
//   - join-request-create refuses the banned caller with the neutral
//     `join_request_not_accepted` (AckJoinRequestNotAccepted), which never names
//     a ban or a block;
//   - participant-add refuses an admission that names a banned person, by name,
//     to the ADMIN (USER_BANNED_FROM_GROUP): the admin must unban first, and
//     learns it instead of watching an invitation vanish;
//   - discovery-search-groups and discovery-find-by-slug leave the group out for
//     the banned caller, so to them it reads as a group that does not exist;
//   - group-ban removes a current member in its own commit (RemoveMemberWhere).
//
// A ban belongs to the GROUP. A room's membership follows the group's, so every
// read here climbs from a room to its parent (the same rule as IsAdmin) and no
// row is ever written for a room.

// InviteeBanned is the reason of USER_BANNED_FROM_GROUP.
const InviteeBanned = "invitee_banned"

// UserBannedFromGroup is the code of an admission refused because it names a
// banned person. It goes to the ADMIN who asked, never to the banned person.
const UserBannedFromGroup = "USER_BANNED_FROM_GROUP"

// ReasonBanNotPermitted is the reason of a ban or an unban the caller may not
// make: not an admin of the group (any more), or an admin banning the owner or
// another admin (only the owner bans an admin).
const ReasonBanNotPermitted = "ban_not_permitted"

// THE BAN LIST IS SECRET AT THE DATA LEVEL: its events ride
// a topic of their own, `group/<id>/admins`, which only the group's current
// OWNER and ADMINs may read — judged at every read (sync-deltas, the router's
// subscribe) from committed state, like every gated topic. A member's device
// never receives a ban row: not an event, not a snapshot. The topic is also the
// home of the `group-ban` decisions (their `base_seq` is its cursor). Named
// `group/`, never `conversation/<id>/…`: TopicAccess reads that prefix as
// "any participant".

// GroupAdminsTopic is the admins' topic of the group `conversationID`.
func GroupAdminsTopic(conversationID string) string {
	return "group/" + conversationID + "/admins"
}

// GroupAdminsTopicOf is the group a `group/<id>/admins` topic belongs to, or ""
// when the topic is not one.
func GroupAdminsTopicOf(topic string) string {
	rest := strings.TrimPrefix(topic, "group/")
	if rest == topic || !strings.HasSuffix(rest, "/admins") {
		return ""
	}
	id := strings.TrimSuffix(rest, "/admins")
	if id == "" || strings.Contains(id, "/") {
		return ""
	}
	return id
}

// AdminAccess reports whether `caller` may read the admins' topic of the group:
// a current, accepted OWNER or ADMIN of it (IsAdminSQL). ok=false: the read
// failed — "could not tell" is not "may not read".
func AdminAccess(caller, conversationID string) (allowed bool, ok bool) {
	var rows []struct {
		Role string `json:"role"`
	}
	if !DBQueryInto(IsAdminSQL, []interface{}{caller, conversationID, conversationID}, &rows) {
		return false, false
	}
	return len(rows) > 0, true
}

// GroupBanKind names the decisions of a group's ban list in state_decisions: the
// entity is the banned person, the topic is the group's.
const GroupBanKind = "group-ban"

// bannedGroupSQL is the group a conversation's bans are kept at: its parent when
// it is a room, else itself. Args: the conversation, twice.
const bannedGroupSQL = `COALESCE((SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?)`

// BannedFromGroupSQL selects a row when the person is banned from the group the
// conversation belongs to. Args: the conversation, the conversation, the person.
const BannedFromGroupSQL = `SELECT 1 AS banned FROM group_bans
	 WHERE conversation_id = ` + bannedGroupSQL + ` AND user_id = ? LIMIT 1`

// BannedFromGroup reads whether the person is banned from the conversation's
// group. ok=false: the read failed and has been answered (retryable): "could not
// tell" never passes as "not banned".
func BannedFromGroup(conversationID, userID string) (banned bool, ok bool) {
	var rows []struct {
		Banned int `json:"banned"`
	}
	if !DBQueryInto(BannedFromGroupSQL, []interface{}{conversationID, conversationID, userID}, &rows) {
		AckError("STORAGE_ERROR", "could not read the group's ban list", true)
		return false, false
	}
	return len(rows) > 0, true
}

// NotBanned holds when the person is not banned from the conversation's group:
// for a commit's guard, where a ban landing after the early read is still seen.
func NotBanned(conversationID, userID string) Cond {
	return Cond{`NOT EXISTS (` + BannedFromGroupSQL + `)`, []interface{}{conversationID, conversationID, userID}}
}

// NoneBanned holds when none of the people in the JSON array is banned from the
// conversation's group.
func NoneBanned(conversationID, peopleJSON string) Cond {
	return Cond{`NOT EXISTS (SELECT 1 FROM json_each(?) j JOIN group_bans b
	               ON b.conversation_id = ` + bannedGroupSQL + ` AND b.user_id = j.value)`,
		[]interface{}{peopleJSON, conversationID, conversationID}}
}

// joinRequestNotAcceptedSQL is AckJoinRequestNotAccepted as a stored refusal.
// The message is the one the live refusal carries, so a replay reads the same.
const joinRequestNotAcceptedSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'AUTH_FORBIDDEN', 'message', 'this group is not accepting a request from you',
	'retryable', json('false'), 'details', json_object('reason', '` + ReasonJoinRequestNotAccepted + `')))`

// JoinRequestRefusal is the answer of a join request whose guard held NotBanned
// and missed: the neutral refusal when the requester is banned now, else
// `otherwise` (the guard's other fact: a member asking again, answered as it
// always was). Stored in the write's record and given again to every later run.
func JoinRequestRefusal(conversationID, userID string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN EXISTS (`+BannedFromGroupSQL+`)
	        THEN `+joinRequestNotAcceptedSQL+`
	        ELSE `+other+` END`,
		append([]interface{}{conversationID, conversationID, userID}, otherArgs...)...)
}

// BannedAdmissionRefusal is the answer of an admission whose guard held
// NoneBanned and missed: USER_BANNED_FROM_GROUP when any person it names is
// banned now, else `otherwise` (the invitees' own blocks). It names no one: the
// admin reads their own ban list.
func BannedAdmissionRefusal(conversationID, peopleJSON string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	none := NoneBanned(conversationID, peopleJSON)
	return RefusedFrom(`CASE WHEN NOT (`+none.SQL+`)
	        THEN `+RefusalSQL(UserBannedFromGroup, InviteeBanned)+`
	        ELSE `+other+` END`,
		append(append([]interface{}{}, none.Args...), otherArgs...)...)
}

// BanAuthority holds when `caller` may ban or unban `target` in the group, read
// as the commit starts: the caller is a current, accepted OWNER or ADMIN, and
// the target is not the owner, and not an admin unless the caller is the owner.
// The early reads name each refusal; this is the authority — a promotion, a
// demotion or a hand-over landing between them and the commit is judged here.
func BanAuthority(conversationID, caller, target string) Cond {
	return Cond{`EXISTS (SELECT 1 FROM conversation_participants c
	                 WHERE c.conversation_id = ? AND c.user_id = ? AND c.left_at IS NULL
	                   AND c.role IN ('OWNER', 'ADMIN')
	                   AND COALESCE(c.acceptance_status, 'ACCEPTED') = 'ACCEPTED')
	      AND NOT EXISTS (SELECT 1 ` + GroupOwnedBySQL + `)
	      AND (NOT EXISTS (SELECT 1 FROM conversation_participants t
	                        WHERE t.conversation_id = ? AND t.user_id = ? AND t.left_at IS NULL
	                          AND t.role IN ('OWNER', 'ADMIN')
	                          AND COALESCE(t.acceptance_status, 'ACCEPTED') = 'ACCEPTED')
	           OR EXISTS (SELECT 1 FROM conversation_participants o
	                       WHERE o.conversation_id = ? AND o.user_id = ? AND o.left_at IS NULL
	                         AND o.role = 'OWNER'
	                         AND COALESCE(o.acceptance_status, 'ACCEPTED') = 'ACCEPTED'))`,
		append(append([]interface{}{conversationID, caller}, GroupOwnedByArgs(conversationID, target)...),
			conversationID, target, conversationID, caller)}
}

// AcceptedRoleOf reads the role of the accepted membership `userID` holds in the
// group, "" when they hold none. ok=false: the read failed and has been
// answered (retryable).
func AcceptedRoleOf(conversationID, userID string) (role string, ok bool) {
	var rows []struct {
		Role string `json:"role"`
	}
	if !DBQueryInto(`SELECT role FROM conversation_participants
		 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		   AND `+AcceptedMemberSQL+` LIMIT 1`,
		[]interface{}{conversationID, userID}, &rows) {
		AckError("STORAGE_ERROR", "could not read the membership", true)
		return "", false
	}
	if len(rows) == 0 {
		return "", true
	}
	return rows[0].Role, true
}

// GroupBanEndOps ends every ban of the group and the memory of who decided them
// (a group deleted: no ban of it is written again), only where `where` holds.
func GroupBanEndOps(conversationID string, where Cond) []DBOp {
	return []DBOp{
		Exec(`DELETE FROM group_bans WHERE conversation_id = ? AND `+where.SQL,
			append([]interface{}{conversationID}, where.Args...)...),
		Exec(`DELETE FROM state_decisions WHERE kind = '`+GroupBanKind+`' AND topic = ? AND `+where.SQL,
			append([]interface{}{GroupAdminsTopic(conversationID)}, where.Args...)...),
	}
}
