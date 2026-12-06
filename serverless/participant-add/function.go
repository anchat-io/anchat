// participant-add — handler for `participant.add`.
//
// Adds N users to a group as MEMBERs with acceptance_status='PENDING' so
// the invitation flows through the message-request UX on the receiver's
// side. The receiver sees the invitation in their Message Requests inbox
// and explicitly accepts via `message-request.accept` (which flips them
// to ACCEPTED + grants group-key access).
//
// Caller must be admin/owner. Bulk insert in one round-trip.
//
// The admission carries its signed group state link and
// the two commit in ONE transaction: the members the server lists and the
// members the chain attests never differ, and an admission is never left
// waiting for a link that was lost. See oramahost/groupstatelink.go.
//
// One commit for all of it: the
// link, the invitations, the event on the conversation topic, the copies owed
// to each invitee's feed, the push trigger and the chain's announcement, and
// the write's record. An admission sent again is answered from its record: it
// never writes the invitations again over a removal made since.
package main

import (
	"encoding/json"
	"sort"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string   `json:"conversation_id"`
	AdminUserID    string   `json:"admin_user_id"`
	UserIDs        []string `json:"user_ids"`
	JoinedAt       string   `json:"joined_at"`
	// The admission, signed onto the group's chain by the admin making it.
	// Absent only for a group with no chain yet.
	GroupStateLink *oh.GroupStateLink `json:"group_state_link,omitempty"`
}

// digested is the request as its digest tells it apart: without its group
// state link, which the outbox signs as it sends and may sign again, or leave
// off, between two sends of the same request (admissionSigning). The link is
// what the commit claims, never what the request is.
func (r request) digested() request {
	r.GroupStateLink = nil
	return r
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.AdminUserID == "" || len(req.UserIDs) == 0 {
		oh.AckError("VALIDATION_FAILED", "conversation_id, admin_user_id, user_ids required", false)
		return
	}
	if req.JoinedAt == "" {
		oh.AckError("VALIDATION_FAILED", "joined_at required", false)
		return
	}
	// A bound on one request: the members are one JSON array in
	// the commit and its answer. Final: the same request is as long next time.
	if len(req.UserIDs) > oh.MaxInviteesPerAdmission {
		oh.AckReason("VALIDATION_FAILED", "too_many_invitees", false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.AdminUserID {
		oh.AckError("AUTH_FORBIDDEN", "admin_user_id must match caller", false)
		return
	}

	// Right after auth, before the admin and member-limit gates: an
	// admission this caller made and sends again is answered as done — never
	// refused because the group it filled is full now, or because they are no
	// admin any more.
	//
	// The key names every field the admission acts on:
	// the group, the time and the members — never the link, which the outbox
	// signs as it sends and signs again after a lost position. A lost position
	// leaves no record (refused before the commit, or failing it whole), so the
	// admission sent with its new link runs; one that committed is answered
	// from its record whatever link the next send carries.
	key := oh.RequestKey(req.ConversationID, "add", req.JoinedAt, usersKey(req.UserIDs))
	w, done := oh.BeginWrite("participant.add", caller, key, req.digested())
	if done {
		return
	}
	// Every admission is charged to the admin's invitation budget: a re-invite with a fresh joined_at made the row PENDING again and
	// pushed the invitee each time, without limit. After the record, so a send
	// answered from it costs nothing.
	if !oh.AckGroupInviteBudgetSpent(caller) {
		return
	}
	// Only a GROUP takes invitations: IsAdmin reads a room's rights
	// off its group, so an admin naming a room's id wrote PENDING rows straight
	// into the room — outside the room set == the group's ACCEPTED set.
	if !oh.RefuseNotAGroup(req.ConversationID) {
		return
	}

	if !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can add members", false)
		return
	}

	// Server-authoritative member-limit gate (mirror client canAddGroupMember).
	// The cap follows the GROUP CREATOR's tier (owner's plan = capacity), not
	// the acting admin's. FREE → max 5 total members.
	//
	// Count only OCCUPIED seats (#5): accepted members, plus the GENUINELY NEW
	// seats of this batch — user_ids without a current row. A re-invite of a
	// current PENDING or ACCEPTED member takes no new seat. Read here to name the
	// refusal; the commit's guard holds the same count (SeatsOf), so parallel admissions cannot each pass on the same free seats.
	var creatorTier string
	{
		// #6 (review): the gate fails CLOSED. A SQL error surfaces, and a missing
		// conversations row is NOT_FOUND — never a skipped gate.
		var owner []struct {
			CreatedBy string `json:"created_by"`
		}
		if err := oh.DBQueryV2(`SELECT created_by FROM conversations WHERE conversation_id = ? LIMIT 1`,
			[]interface{}{req.ConversationID}, &owner); err != nil {
			oh.AckDBError("failed to read group owner", err)
			return
		}
		if len(owner) == 0 {
			oh.AckError("NOT_FOUND", "conversation not found", false)
			return
		}
		tier, err := oh.ResolveTier(owner[0].CreatedBy)
		if err != nil {
			oh.AckTierReadFailed(err)
			return
		}
		creatorTier = tier
		var presentRows []struct {
			UserID string `json:"user_id"`
		}
		oh.DBQueryInto(
			`SELECT user_id FROM conversation_participants
			 WHERE conversation_id = ? AND left_at IS NULL`,
			[]interface{}{req.ConversationID}, &presentRows)
		present := make(map[string]bool, len(presentRows))
		for _, r := range presentRows {
			present[r.UserID] = true
		}
		newSeats := 0
		countedNew := make(map[string]bool, len(req.UserIDs))
		for _, uid := range req.UserIDs {
			if uid == "" || present[uid] || countedNew[uid] {
				continue
			}
			countedNew[uid] = true
			newSeats++
		}
		seated := oh.CountAcceptedMembers(req.ConversationID)
		if !oh.CanAddGroupMember(creatorTier, seated+newSeats) {
			oh.AckErrorWithDetails("TIER_GATE", "Free-tier groups are limited to 5 members", false,
				map[string]interface{}{"reason": oh.ReasonGroupFull})
			return
		}
		// And the group's own ceiling (a public group: 1024), which
		// no plan lifts: a fact of its own, named apart.
		if seated+newSeats > oh.PublicGroupMaxMembers {
			oh.AckErrorWithDetails("CONFLICT", "the group holds as many members as it may", false,
				map[string]interface{}{"reason": oh.ReasonGroupMaxMembers, "limit": oh.PublicGroupMaxMembers})
			return
		}
	}

	link, proceed := oh.CheckAdmissionLink(req.ConversationID, caller, req.GroupStateLink, req.UserIDs)
	if !proceed {
		return
	}
	if link.Ours {
		// The caller's link holds its position, and this admission had no
		// record when it began: a send of it that overlapped this one committed
		// in between — answered from its record — or another change of the
		// caller's holds the position, which this admission does not.
		if _, done := oh.BeginWrite("participant.add", caller, key, req.digested()); done {
			return
		}
		oh.AckLinkPositionTaken()
		return
	}

	targets := make([]string, 0, len(req.UserIDs))
	seen := make(map[string]bool, len(req.UserIDs))
	for _, uid := range req.UserIDs {
		if uid != "" && !seen[uid] {
			seen[uid] = true
			targets = append(targets, uid)
		}
	}
	if len(targets) == 0 {
		oh.AckError("VALIDATION_FAILED", "no valid user_ids", false)
		return
	}
	targetsJSON, err := json.Marshal(targets)
	if err != nil {
		panic("participant-add: the members could not be encoded: " + err.Error())
	}
	invitees := string(targetsJSON)
	// Every invitee is a finished account: an id nobody holds
	// is a row the group would carry for no one. Final: the request names it.
	var known []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryV2(`SELECT COUNT(*) AS n FROM users
	                         WHERE user_id IN (SELECT value FROM json_each(?)) AND is_active = 1`,
		[]interface{}{invitees}, &known); err != nil {
		oh.AckDBError("participant-add: could not read the invitees", err)
		return
	}
	if len(known) != 1 || known[0].N != len(targets) {
		oh.AckReason("VALIDATION_FAILED", "unknown_invitee", false, nil)
		return
	}

	// WHO MAY BE INVITED IS DECIDED IN THE COMMIT, never before it: an
	// invitee who has blocked this specific group is never invited. Read before
	// the commit, a block landing between the read and the insert was not seen:
	// the person who had just blocked was invited anyway. (An invitee's block of
	// the admin PERSONALLY is its own account record, which the
	// server cannot read: its device declines that invitation.) The
	// predicate (oramahost/blocksql.go InviteeNotBlockingGroup) sits in the guard
	// that decides whether the admission applies, in the statement that writes
	// the invitations, and in the link's claim; the answer is built from it at
	// the commit's end. Blocks are the invitee's own: the answer carries only a
	// count.
	//
	// An unsigned admission invites whoever may be, and is refused when that is
	// nobody. A SIGNED ADMISSION IS ALL OR NOTHING: its link names every member
	// the admin asked for, and adding the rest without the blocked ones would
	// leave the chain attesting someone the group does not hold — so it is
	// refused whole, with no names, and neither link nor invitations are
	// written.
	signed := req.GroupStateLink != nil
	guard := oh.AnyInviteeAdmitted(invitees, req.ConversationID)
	refused := oh.Refused("USER_BLOCKED", oh.AllInviteesBlocked)
	if signed {
		guard = oh.EveryInviteeAdmitted(invitees, req.ConversationID)
		refused = oh.Refused("USER_BLOCKED", oh.SomeInviteeBlocked)
	}
	// A BANNED PERSON IS NEVER INVITED: the admission is refused
	// whole, by name, to the ADMIN — who must lift the ban first and so learns
	// it, instead of watching an invitation not arrive. Decided here with the
	// blocks, in the commit's guard, and answered before them: a ban is the
	// group's fact, so unlike a block it is not the invitee's to keep private.
	notBanned := oh.NoneBanned(req.ConversationID, invitees)
	// THE LINK ADDS ONLY WHOM THIS COMMIT ADMITS: nobody it adds is a
	// current, accepted member — the row the upsert below leaves as it is. In
	// the guard and in the link's claim, read on the state the upsert judges (a
	// member who accepted since the reads above is seen), refused whole by name.
	// An admission with no link to claim holds it trivially.
	linkAdmits := oh.Cond{SQL: `1`}
	bannedRefusal := oh.BannedAdmissionRefusal(req.ConversationID, invitees, refused)
	refusal := bannedRefusal
	if link.Claim {
		linkAdmits = oh.LinkAddsOnlyAdmitted(link.AddedJSON(), req.ConversationID)
		refusal = oh.RefusalUnless(linkAdmits, "CONFLICT", oh.LinkAddsCurrentMember, bannedRefusal)
	}
	admission := oh.Cond{SQL: `(` + guard.SQL + `) AND ` + notBanned.SQL + ` AND ` + linkAdmits.SQL,
		Args: append(append(append([]interface{}{}, guard.Args...), notBanned.Args...), linkAdmits.Args...)}
	// The admin's right and the group's seats, held where the invitations are
	// written: an admin demoted since the read above
	// invites nobody, and two admissions racing for the last free seats of a
	// Free group, or of a public group at its ceiling, do not both fill them.
	// Each refusal by its own name.
	seats := oh.SeatsOf(req.ConversationID, creatorTier, oh.NewSeatsOf(req.ConversationID, invitees))
	authorized := oh.AndCond(oh.AndCond(oh.AdminStands(req.ConversationID, caller), seats.Cond()), admission)
	authorizedRefusal := oh.AdminRefusal(req.ConversationID, caller, seats.RefusalUnless(refusal))
	admitted := oh.InviteeNotBlockingGroup("j.value", req.ConversationID)
	applied := w.Applied()

	// ONE set-based upsert for every member, never a statement per member.
	// acceptance_status='PENDING' — the receiver must explicitly accept via
	// message-request.accept. Each row it writes records the
	// conversation seq the admission is announced at, allocated first in this
	// commit — and that seq is how the commit tells, below, the
	// rows it wrote from the ones it left alone.
	home := "conversation/" + req.ConversationID

	change := []oh.DBOp{}
	claimAt := -1
	if link.Claim {
		// The link claims its position before the members: a position another
		// link took since it was read fails the commit whole (Taken below). It is
		// claimed only where every member it names may be admitted, and only
		// where the admission applies — the same predicate as the guard, so no
		// link is written for a member who was not admitted.
		claimAt = len(change)
		every := oh.EveryInviteeAdmitted(invitees, req.ConversationID)
		change = append(change, oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, *link.Link,
			applied.SQL+" AND "+every.SQL+" AND "+linkAdmits.SQL,
			append(append(append([]interface{}{}, applied.Args...), every.Args...), linkAdmits.Args...)...))
	}
	// ADDING A CURRENT MEMBER CHANGES NOTHING FOR THEM: an ACCEPTED row that has
	// not left is left as it is. The upsert used to flip it back to PENDING — a
	// member un-joined by an admin naming them again. Every other row is an
	// invitation now: a fresh one, a former member's, a pending invitation sent
	// again, a join request the admin answers by inviting. The skip is
	// oh.CurrentMemberSQL, the predicate the link's claim is held to.
	memberArgs := []interface{}{req.ConversationID, req.ConversationID, req.JoinedAt, req.AdminUserID, home, invitees}
	memberArgs = append(memberArgs, admitted.Args...)
	memberArgs = append(memberArgs, applied.Args...)
	change = append(change, oh.Exec(
		`INSERT INTO conversation_participants
		   (participant_id, conversation_id, user_id, role, acceptance_status,
		    joined_at, invited_by, server_seq)
		 SELECT ? || ':' || j.value, ?, j.value, 'MEMBER', 'PENDING', ?, ?, `+oh.RowSeqSQL()+`
		 FROM json_each(?) j
		 WHERE `+admitted.SQL+` AND `+applied.SQL+`
		 ON CONFLICT(conversation_id, user_id) DO UPDATE SET
		   server_seq = excluded.server_seq,
		   -- A row leaving ACCEPTED remembers it was a member (migration 0106):
		   -- a former member's keys stay fetchable to the group.
		   `+oh.EverMemberKeptSQL+`,
		   left_at = NULL,
		   -- A returning member starts as a MEMBER whatever the old row held:
		   -- an admin who left is promoted again through
		   -- participant-promote, which holds the paid-tier rule. Only the
		   -- group's owner by created_by comes back OWNER (RoleOnReturnSQL).
		   role = `+oh.RoleOnReturnSQL+`,
		   acceptance_status = 'PENDING',
		   -- Re-invite is an INVITATION: stamp invited_by and clear any prior
		   -- self-request provenance, so the row matches the invitee's
		   -- pendingGroupRequests and NOT the owner's incomingJoinRequests.
		   invited_by = excluded.invited_by,
		   requested_by = NULL
		 WHERE NOT `+oh.CurrentMemberSQL("conversation_participants"),
		memberArgs...,
	))

	// The rows this commit wrote: the ones it stamped with its own seq.
	const writtenBy = `ap.conversation_id = c.conversation_id AND ap.server_seq = hs.next_seq`
	const theGroup = `FROM conversations c JOIN event_seq hs ON hs.topic = 'conversation/' || c.conversation_id
	        WHERE c.conversation_id = ?`
	conv := []interface{}{req.ConversationID}
	// participants.added on the conversation topic: the rows as written. NO
	// profiles: a newcomer's profile reaches a
	// member as a grant and a pulled blob.
	// Its ids name the conversation: a wake with no ids reads as "this frame IS
	// the row" on the client, which handed the wake to applyParticipantsAdded.
	addedJSON := `json_object('conversation_id', c.conversation_id,
	        'participants', json((SELECT json_group_array(` + oh.ParticipantJSON("ap") + `)
	                              FROM conversation_participants ap WHERE ` + writtenBy + `)),
	        'server_timestamp', (unixepoch('now') * 1000))`
	convIDs := map[string]string{"conversation_id": req.ConversationID}

	// #2: each member this commit invited gets the full `conversation.created`
	// on their feed — they have no conversations row for the group yet, and the
	// message-request inbox INNER JOINs it. It carries the conversation, the
	// group's accepted members and everyone this admission invited; their names
	// come later, as profiles the invitee is granted once it accepts.
	// Existing members are told by participants.added on the conversation topic
	// alone, as before.
	const shown = `(SELECT sp.user_id FROM conversation_participants sp
	        WHERE sp.conversation_id = c.conversation_id AND sp.left_at IS NULL
	          AND (COALESCE(sp.acceptance_status, 'ACCEPTED') = 'ACCEPTED' OR sp.server_seq = hs.next_seq))`
	createdJSON := `json_set(` + oh.ConversationJSON("c") + `,
	        '$.participants', json((SELECT json_group_array(` + oh.ParticipantJSON("cp") + `)
	                                FROM conversation_participants cp
	                                WHERE cp.conversation_id = c.conversation_id AND cp.user_id IN ` + shown + `)))`
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "conversation.created", IDs: convIDs,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || ap.user_id || '/feed'`, JSON: createdJSON,
		From: `FROM conversations c JOIN event_seq hs ON hs.topic = 'conversation/' || c.conversation_id
		       JOIN conversation_participants ap ON ` + writtenBy + `
		       WHERE c.conversation_id = ?`,
		Args: conv,
	})
	// The push trigger (`requests:invite`), for an idle invitee: the
	// invitation-push-handler reads the wake's type, its conversation id, the
	// members invited and the inviter from `extra`, and keys its claim on the
	// wake's `seq` — fresh for every admission, so a re-invite pushes again and
	// a wake delivered twice pushes once. The seq is the admission's own on the
	// conversation; the members are the rows it wrote — never a current member
	// named again, and no push at all when it wrote none.
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyPublish, EventType: "participants.added"}, oh.RowData{
		Topic: `'requests:invite'`,
		JSON: `json_object('kind', 'event', 'topic', 'requests:invite', 'data', json_object(
		        'topic', 'requests:invite', 'seq', hs.next_seq, 'type', 'participants.added',
		        'ids', json_object('conversation_id', c.conversation_id),
		        'extra', json_object(
		          'added_user_ids', json((SELECT json_group_array(ap.user_id) FROM conversation_participants ap
		                                  WHERE ` + writtenBy + `)),
		          'inviter_user_id', inv.user_id),
		        'server_timestamp', (unixepoch('now') * 1000)))`,
		From: `FROM conversations c JOIN event_seq hs ON hs.topic = 'conversation/' || c.conversation_id
		       JOIN (SELECT ? AS user_id) inv
		       WHERE c.conversation_id = ?
		         AND EXISTS (SELECT 1 FROM conversation_participants ap WHERE ` + writtenBy + `)`,
		Args: []interface{}{req.AdminUserID, req.ConversationID},
	})...)
	if link.Claim {
		// The chain moved with the admission: every member pulls it, so the next
		// send by anyone mints under the head that names the newcomers.
		owe = append(owe, w.OweGroupStateChange(home, req.ConversationID, link.Link.Seq)...)
	}

	// PRIVACY: the answer carries only the COUNT of skipped users, never their
	// IDs — a group_blocks entry is blocker-private. `added` is every member the
	// admission covered; one already in the group stays as they were. Both are
	// read in the commit, on the state the invitations were written on.
	addedSQL := oh.AdmittedInviteesJSON(invitees, req.ConversationID)
	skippedSQL := oh.SkippedInviteesCount(invitees, req.ConversationID)
	answerArgs := append(append(append([]interface{}{}, addedSQL.Args...), skippedSQL.Args...), home)
	// The answer names the link it committed, in the record too:
	// the client keeps its own link as its chain's head only when this names it.
	// Two fixed statements, never one spliced from the request.
	linkAnswer := oh.AnswerFrom(`json_object('result', json_object('added', `+addedSQL.SQL+`,
	        'skipped_count', `+skippedSQL.SQL+`, 'server_seq', `+oh.SeqRefSQL()+`))`, answerArgs...)
	if link.Claim {
		linkAnswer = oh.AnswerFrom(`json_object('result', json_object('added', `+addedSQL.SQL+`,
	        'skipped_count', `+skippedSQL.SQL+`, 'server_seq', `+oh.SeqRefSQL()+`,
	        'group_state_link', json_object('seq', ?, 'author_sig_sha256', ?)))`,
			append(answerArgs, link.Link.Seq, link.Link.AuthorSigSHA256())...)
	}
	w.Commit(oh.Write{
		Home:   home,
		Guard:  authorized,
		Change: change,
		Event:  w.EventFrom(home, "participants.added", addedJSON, theGroup, conv, convIDs, oh.StampServerSeq),
		Owe:    owe,
		// A position another link took between the read above and this commit:
		// nothing was applied, and the client signs again on the head that won.
		Taken: func(i int) bool {
			if i != claimAt {
				return false
			}
			oh.AckLinkPositionTaken()
			return true
		},
	}, linkAnswer, authorizedRefusal)
}

// usersKey is the admission's members as its request key names them: each
// once, in order, as JSON — which escapes every character an id could use to
// read as two (a NUL among them), so no two lists share it.
func usersKey(userIDs []string) string {
	seen := make(map[string]bool, len(userIDs))
	ids := make([]string, 0, len(userIDs))
	for _, uid := range userIDs {
		if uid != "" && !seen[uid] {
			seen[uid] = true
			ids = append(ids, uid)
		}
	}
	sort.Strings(ids)
	b, err := json.Marshal(ids)
	if err != nil {
		panic("participant-add: the members could not be keyed: " + err.Error())
	}
	return string(b)
}
