package oramahost

// TAKING A MEMBER OUT OF A GROUP IS ONE CHANGE, WHOEVER DECIDES IT.
//
// participant-remove (an admin removing a member, a member leaving) and
// group-ban (an admin banning one) end a membership. What that costs is the
// same in both, so it is written once: the row left and stamped with the
// conversation seq, its role ended, the member's privacy exceptions
// ended, every room of the group left (rooms.go), and a copy of the
// departure to every topic that must hear it. A caller that adds a rule here
// adds it for both; one that kept its own copy would drift from the other.

// MemberRemoval is the statements and copies of one membership ending, for the
// commit that decides it to place: Marks first, then Change, and the Owe lists
// among the commit's owed copies (Owe, then RoomsOwe).
type MemberRemoval struct {
	Marks  []DBOp
	Change []DBOp
	// Owe: the departed member's own feed, and every remaining participant's
	// feed — or, for a join request this commit ended, the group's admins' topic
	// alone (RemoveMember).
	Owe []DBOp
	// RoomsOwe: the departures from the group's rooms, on each room's axis.
	RoomsOwe []DBOp
	// Data and IDs are the departure as its event carries it (`participant.removed`).
	Data map[string]interface{}
	IDs  map[string]string
}

// leftHereFrom selects the row this commit left (RemoveMember), by what only
// this commit writes: the group's seq and the instant. Bound to the group, the
// member, the instant and the group's topic.
const leftHereFrom = `FROM conversation_participants p
	        WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at = ?
	          AND p.server_seq = (SELECT next_seq FROM event_seq WHERE topic = ?)`

// MemberDepartedHere is the condition that the departure RemoveMember made is a
// MEMBER's, which the group's topic and its members are told of — not the end
// of a join request (a request is admins-only data, its end rides the
// admins' topic). Read after the change.
func MemberDepartedHere(conversationID, targetUserID, removedAt string) Cond {
	return Cond{
		SQL:  `NOT EXISTS (SELECT 1 ` + leftHereFrom + ` AND ` + JoinRequestRowSQL("p") + `)`,
		Args: []interface{}{conversationID, targetUserID, removedAt, "conversation/" + conversationID},
	}
}

// RemoveMember is the change that takes `targetUserID` out of the group
// `conversationID` at `removedAt`, in the commit `w` makes. The row is left only
// where it still stands (`left_at IS NULL`) and `w` applied. Its audiences are
// told always: for a commit whose guard already holds the member in the group
// (participant-remove).
//
// A ROW THAT WAS A JOIN REQUEST IS NOT A MEMBER'S DEPARTURE: a
// requester withdrawing (or an admin taking the request out this way) ends a
// request, which is admins-only data. Its end goes to the group's admins' topic
// as `join-request.closed` (the row as left), and to nobody else but the
// requester's own feed; the members' feeds and the group's topic
// (MemberDepartedHere, for the caller's event) hear only of a member's
// departure. Decided on the row as the commit left it, so a request approved
// between a read and the commit is the member's departure it has become.
func RemoveMember(w ClientWrite, conversationID, targetUserID, removedAt string) MemberRemoval {
	r, selfCopy, removed := removalCore(w, conversationID, targetUserID, removedAt)
	home := "conversation/" + conversationID
	heard := MemberDepartedHere(conversationID, targetUserID, removedAt)
	r.Owe = w.OweTo(home, selfCopy, []string{"user/" + targetUserID + "/feed"})
	// #8: every remaining participant's feed — idle clients hold only their
	// feed, never the conversation topic unless the chat is open, so the
	// roster stayed stale (removed member still listed) until they opened it.
	// Selected as the commit leaves the group: the departed member is not in
	// it, and neither is a join request still pending. Only for a member's
	// departure: a request's end is told to nobody but the admins.
	feeds := ParticipantFeeds(conversationID)
	r.Owe = append(r.Owe, w.OweToSelected(home, removed, Cond{
		`SELECT f.topic AS topic FROM (` + feeds.SQL + `) f WHERE ` + heard.SQL,
		append(append([]interface{}{}, feeds.Args...), heard.Args...)})...)
	// A request's end, on the group's admins' topic, where every owner and admin
	// reads the requests (the per-admin inbox copy it replaces reached only
	// the admins of that moment, and nobody promoted later).
	r.Owe = append(r.Owe, w.OweJoinRequestEvent(home, "join-request.closed", r.IDs,
		leftHereFrom+` AND `+JoinRequestRowSQL("p"),
		[]interface{}{conversationID, targetUserID, removedAt, home})...)
	return r
}

// RemoveMemberWhere is RemoveMember for a commit that may find nobody to remove
// (a ban of a person who is not a member): the audiences are told only where
// `heard` holds, read after the change, so it names the row as the change left it.
func RemoveMemberWhere(w ClientWrite, conversationID, targetUserID, removedAt string, heard Cond) MemberRemoval {
	r, selfCopy, removed := removalCore(w, conversationID, targetUserID, removedAt)
	home := "conversation/" + conversationID
	feeds := ParticipantFeeds(conversationID)
	r.Owe = w.OweToSelected(home, selfCopy, Cond{
		`SELECT ? AS topic WHERE ` + heard.SQL, append([]interface{}{"user/" + targetUserID + "/feed"}, heard.Args...)})
	r.Owe = append(r.Owe, w.OweToSelected(home, removed, Cond{
		`SELECT f.topic AS topic FROM (` + feeds.SQL + `) f WHERE ` + heard.SQL,
		append(append([]interface{}{}, feeds.Args...), heard.Args...)})...)
	return r
}

// removalCore: the row, the exceptions and the rooms, and the two copies (the
// member's own, and the roster's) the audiences are owed.
func removalCore(w ClientWrite, conversationID, targetUserID, removedAt string) (MemberRemoval, Copy, Copy) {
	home := "conversation/" + conversationID
	applied := w.Applied()
	rooms := LeaveRooms(w, conversationID, targetUserID, removedAt)

	// A departure ends the role with the membership: an ADMIN who
	// left and is invited again comes back a MEMBER, and is promoted again
	// through participant-promote, which holds the paid-tier rule. The group
	// owner's role is kept, read from created_by (RoleOnReturnSQL): this
	// statement is not how an owner stops being one (that is OwnerHandoverOps).
	change := []DBOp{
		Exec(
			`UPDATE conversation_participants
			 SET left_at = ?, server_seq = `+RowSeqSQL()+`,
			     role = `+RoleOnReturnSQL+`
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND `+applied.SQL,
			append([]interface{}{removedAt, home, conversationID, targetUserID}, applied.Args...)...,
		),
	}
	change = append(change, EndMemberExceptionsOps(conversationID, targetUserID, applied)...)
	change = append(change, rooms.Change...)
	// A departed admin carries no group avatar's charge: what it
	// set moves to the group's owner in this commit (GroupAvatarChargeOp).
	change = append(change, GroupAvatarChargeOp(conversationID, applied))

	data := map[string]interface{}{
		"conversation_id":  conversationID,
		"user_id":          targetUserID,
		"left_at":          removedAt,
		"server_timestamp": NowMillis(),
	}
	ids := map[string]string{
		"conversation_id": conversationID,
		"user_id":         targetUserID,
	}
	removed := Copy{Kind: CopyEvent, EventType: "participant.removed", Data: data, IDs: ids,
		Stamp: StampServerSeq}
	// The departed member's own feed: where their devices learn it, and drop
	// the conversation. Every copy carries the conversation seq as server_seq
	// — the axis a membership closes on.
	selfCopy := Copy{Kind: CopyEvent, EventType: "participant.removed-self", Data: data, IDs: ids,
		Stamp: StampServerSeq}
	return MemberRemoval{
		Marks: rooms.Marks, Change: change, RoomsOwe: rooms.Owe, Data: data, IDs: ids,
	}, selfCopy, removed
}
