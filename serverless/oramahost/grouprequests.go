package oramahost

// A PENDING JOIN REQUEST IS ADMINS-ONLY DATA (the rule the ban
// list follows).
//
// A request to join a public group is a row of `conversation_participants`
// (PENDING, `requested_by` = the requester), and its events used to ride the
// group's topic, which every member syncs: a member's device stored other
// people's requests whatever its role, and a member promoted later showed a
// request the owner had long closed — the ban's decline never reached that
// topic. Now:
//
//   - every event that opens or closes a request rides the group's ADMINS' topic
//     (`group/<id>/admins`, readable by its current owner and admins alone,
//     judged at every read), built by OweJoinRequestEvent, and none rides
//     `conversation/<id>`. The requester's own inbox copy stays where it was;
//     an approval's membership event stays on the group's topic, since members
//     must learn the new member;
//   - every snapshot leaves other people's requests out for a caller who is not
//     an accepted owner or admin (NotOthersJoinRequestSQL), and states them to
//     one who is.
//
// The row keeps the conversation's axis: every copy carries the conversation
// seq as `server_seq` (Stamp), so the request, its approval on the group's
// topic and its close compare on one value whichever topic delivered them.

// JoinRequestRowSQL is the condition that the row `p` is a join request: the
// requester's own (`requested_by` = the row's user) and never admitted — open
// (PENDING) or ended without admission (DECLINED, or PENDING and left: a
// withdrawal). An approval clears `requested_by`, an invitation never sets it.
// NULLs read as "not a request" (COALESCE), never as an unknown that drops a row.
func JoinRequestRowSQL(p string) string {
	return `(COALESCE(` + p + `.requested_by, '') = ` + p + `.user_id
	         AND COALESCE(` + p + `.acceptance_status, 'ACCEPTED') IN ('PENDING', 'DECLINED'))`
}

// NotOthersJoinRequestSQL is the condition that the row `p` is not a join
// request of anyone but the reader, whose user id is bound once (the `?`). The
// filter of every read that serves participant rows to a caller who is not an
// accepted owner or admin of the group: their own request they keep.
func NotOthersJoinRequestSQL(p string) string {
	return `NOT (` + JoinRequestRowSQL(p) + ` AND ` + p + `.user_id != ?)`
}

// RequestSeenOnlyByAdminsSQL is the condition, in a relation between the row
// `me` (the account that asks, or is told) and the row `them` (the account
// asked about) of one conversation, that `them` is not a join request — or, if
// it is, that `me` is the group's OWNER or ADMIN. A requester is no member: the members learn nothing of it —
// not its keys, roster or profile (KeyAccess, KeyAccessAmong), its tier or its
// vanish (RelatedUsers), nor a change of its tier (TierChangedFeeds). The
// admins deciding on it read all of those: the approval signs it into the
// group's chain (its account identity, from its roster chain), the requests
// screen draws its profile and tier badge and refreshes on its tier's change,
// and `profile.want` is device mail to it. Every relation statement carries it
// on its PENDING-target term, the one term a request row can satisfy (the row
// is neither ACCEPTED nor, unless a former member's, `ever_member`). That `me`
// is ACCEPTED (or a legacy NULL) and current is every statement's own caller
// term: in a group it admits no other row that could face a request (a
// requester's own row reaches only an accepted OWNER or ADMIN, never another
// request), so it is not said twice here.
func RequestSeenOnlyByAdminsSQL(me, them string) string {
	return `(NOT ` + JoinRequestRowSQL(them) + ` OR ` + me + `.role IN ('OWNER', 'ADMIN'))`
}

// JoinRequestPart is the part of a request event owed to the admins' topic.
const JoinRequestPart = "join-request"

// GroupAdminsTopicSQL is GroupAdminsTopic as SQL over the row `p`'s
// conversation: the topic a copy built from the row goes to.
func GroupAdminsTopicSQL(p string) string {
	return `'group/' || ` + p + `.conversation_id || '/admins'`
}

// OweJoinRequestEvent is the request event `eventType` on the group's ADMINS'
// topic: the row as the commit left it (ParticipantJSON over `p`), for the row
// `from` selects ("FROM conversation_participants p WHERE …", its arguments
// `args`; nothing where it selects none), stamped with the write's `home` seq —
// the conversation's — as `server_seq`. Appended at the admins' topic's next seq
// in the commit (AppendOwedEventsOps), its wake owed after it. Its part is
// JoinRequestPart, so a commit that owes the same topic something else — a
// ban's own wake (group-ban) — owes both.
func (w ClientWrite) OweJoinRequestEvent(home, eventType string, ids map[string]string, from string, args []interface{}) []DBOp {
	return w.OweRows(home, Copy{Kind: CopyEvent, EventType: eventType, IDs: ids, Stamp: StampServerSeq,
		Part: JoinRequestPart}, RowData{
		Topic: GroupAdminsTopicSQL("p"), JSON: ParticipantJSON("p"), From: from, Args: args,
	})
}

// A WHOLE-GROUP CHANGE TELLS MEMBERS, NEVER REQUESTERS.
// A group deleted or handed over is told to every participant's feed
// (GroupAudienceFor); a join request is not a participant of that kind: its
// requester was never admitted and learns nothing of the group — not the new
// owner, not that it was deleted. A requester whose group is deleted learns
// only that its request is over, on its own feed, as a withdrawal tells it
// (OweRequestEndsOfDelete); a hand-over tells it nothing, and changes nothing
// on the admins' topic.

// groupAudienceSQL reads the participants a whole-group change tells, before
// the commit that may empty them: every current row but a join request —
// pending invitees among them (a cancelled invitation must reach them). Bound
// to the conversation.
var groupAudienceSQL = `SELECT p.user_id FROM conversation_participants p
	 WHERE p.conversation_id = ? AND p.left_at IS NULL AND NOT ` + JoinRequestRowSQL("p")

// GroupAudienceSQL is the statement GroupAudienceFor reads, for the
// executed-SQL vector.
func GroupAudienceSQL() string { return groupAudienceSQL }

// requestEndPayload: the end of the row `p`'s request as its requester's own
// feed hears a withdrawal (`participant.removed-self`, RemoveMember): the row as
// the commit left it, its `server_seq` the conversation's.
const requestEndPayload = `json_object('conversation_id', p.conversation_id, 'user_id', p.user_id,
	  'left_at', p.left_at, 'server_seq', p.server_seq, 'server_timestamp', (unixepoch('now') * 1000))`

// OweRequestEndsOfDelete is, for the delete of the group `conversationID` at
// `deletedAt` made in this commit (ConversationDeleteOps),
// the end of every join request it closed, to its requester's own feed alone:
// `participant.removed-self`, the row as the commit left it — what the requester
// hears when its request is withdrawn — and nothing else of the group (no
// `conversation.deleted`, nobody who deleted it). The rows are those the delete
// left at its instant and stamped with the conversation seq this commit
// allocated — what only this commit writes — that are join requests
// (JoinRequestRowSQL). One part a conversation: a vanish's changes delete
// several groups under one key. The admins' topic is owed nothing: the group is
// gone, and with it the topic.
func (w ClientWrite) OweRequestEndsOfDelete(conversationID, deletedAt string) []DBOp {
	return requestEndsOfDeleteOps(w.key, conversationID, deletedAt, w.Applied())
}

// requestEndsOfDeleteOps: OweRequestEndsOfDelete under `changeKey`, held to
// `applied` — for a vanish's group part (GroupChange).
func requestEndsOfDeleteOps(changeKey, conversationID, deletedAt string, applied Cond) []DBOp {
	home := "conversation/" + conversationID
	return oweRowsOps(changeKey, home, Copy{Kind: CopyEvent, EventType: "participant.removed-self"}, RowData{
		Topic: `'user/' || p.user_id || '/feed'`,
		JSON:  requestEndPayload,
		IDs:   `json_object('conversation_id', p.conversation_id, 'user_id', p.user_id)`,
		Part:  `'request-end/' || p.conversation_id`,
		From: `FROM conversation_participants p
		       WHERE p.conversation_id = ? AND p.left_at = ?
		         AND p.server_seq = (SELECT next_seq FROM event_seq WHERE topic = ?)
		         AND ` + JoinRequestRowSQL("p"),
		Args: []interface{}{conversationID, deletedAt, home},
	}, applied)
}

// OweJoinRequestEventAcross is OweJoinRequestEvent for the requests of ONE
// requester, `userID`, across the groups of the set `name` (ClientWrite.Across):
// each marked group's admins' topic is owed `eventType`, the requester's row
// there as the commit left it — stamped by the change with that group's seq
// (AcrossSeqOf), the request's axis. A vanish closes every open request of the
// account so (account-vanish).
func (w ClientWrite) OweJoinRequestEventAcross(name, eventType, userID string) []DBOp {
	return w.AcrossCopy(name, eventType, GroupAdminsTopicSQL("p"), ParticipantJSON("p"),
		`json_object('conversation_id', p.conversation_id, 'user_id', p.user_id)`,
		`JOIN conversation_participants p ON p.conversation_id = m.ref AND p.user_id = ?`, "0", userID)
}
