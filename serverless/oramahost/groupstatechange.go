package oramahost

import "encoding/json"

// WHO MAY CHANGE A PUBLIC GROUP'S MEMBERSHIP ON ITS CHAIN.
//
// The guard (groupstateguard.go) checks that a link is one a member would
// accept: it extends the head, its author is in the state before, every member
// is under their published key. It did not ask whether the membership the link
// records is the group's. Any plain member of a public group could sign a link
// dropping everyone else, or listing people who are not in it, and it was
// stored at the next position. Keys a send mints are sealed to the head's
// members: the members it dropped stopped receiving them.
//
// WHO may make WHICH change is the chain's own rule now, judged on the roles
// the state before records (JudgePublicGroupChange, groupstateguard.go): only a
// manager adds or removes, an admin is the owner's to remove, roles move only
// by the owner, and the owner changes only by its own hand-over or a proven
// vanish. What this file adds is the server's side of WHEN: the people a link
// adds or drops must be the ones the group's rows say.
//
// What an honest client publishes on its own (group-state.publish; an
// admission, a role change and a hand-over carry their link in their own
// commit, groupstatelink.go):
//
//   - an admin's removal, sent after the removal it records landed — the
//     dropped member is gone (recordMembershipChange);
//   - the departure a leaver did not sign, closed by the owner or an admin —
//     only those the server says are gone (drainGroupDepartures, removeOnlyGone);
//     a plain member's closing link is refused by the rule, by name;
//   - the succession of an owner whose account vanished, signed by the admin
//     the vanish handed the group to (succeedVanishedOwner);
//   - a rekey after a device revocation — no change (rekeyGroupsAfterRevocation);
//   - one of those rebuilt on a head that won a race — kept only where the
//     server still agrees (rebaseLostLinkAsThisAccount, stillAgreed).
//
// So, held in the commit on the state it reads: a link may DROP only someone
// who is not present, and only an accepted, current owner or admin may ADD,
// and only someone present. Present is what group-state.fetch serves as in
// (isPresent on the device): a current, accepted participant, or one an admin
// invited who has not answered. A join request is not present: a leaver's own
// request must not keep it in the chain.

// LinkRefusedChangeNotAgreed: the link adds or drops a member the group's own
// state does not support, or adds one without an admin's authority.
const LinkRefusedChangeNotAgreed = "membership_change_not_agreed"

// GroupStateChange is what a link changes in the membership of the state
// before it: the user ids it lists that state did not (Added), those that
// state listed it does not (Dropped), and the members it keeps under another
// role (RoleMoves). A genesis link adds every member.
type GroupStateChange struct {
	Added     []string
	Dropped   []string
	RoleMoves []RoleMove
	// The role the state before lists each of its members under.
	ListedRoles map[string]string
}

// RoleMove is one kept member's role before and after a link.
type RoleMove struct {
	UserID string
	From   string
	To     string
}

// GroupStateChangeOf compares the link with the state it extends (nil for genesis).
func GroupStateChangeOf(link GroupStateFields, prev *GroupStateFields) GroupStateChange {
	before := map[string]string{}
	if prev != nil {
		for _, m := range prev.Members {
			before[m.UserID] = m.Role
		}
	}
	after := make(map[string]bool, len(link.Members))
	ch := GroupStateChange{ListedRoles: before}
	for _, m := range link.Members {
		after[m.UserID] = true
		was, listed := before[m.UserID]
		if !listed {
			ch.Added = append(ch.Added, m.UserID)
		} else if was != m.Role {
			ch.RoleMoves = append(ch.RoleMoves, RoleMove{UserID: m.UserID, From: was, To: m.Role})
		}
	}
	if prev != nil {
		for _, m := range prev.Members {
			if !after[m.UserID] {
				ch.Dropped = append(ch.Dropped, m.UserID)
			}
		}
	}
	return ch
}

// presentAmongSQL counts the participants of the conversation among a JSON
// array of user ids who are present (see above). Args: the conversation, the
// array.
const presentAmongSQL = `(SELECT COUNT(DISTINCT p.user_id) FROM conversation_participants p
	  WHERE p.conversation_id = ? AND p.user_id IN (SELECT value FROM json_each(?))
	    AND p.left_at IS NULL
	    AND (COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	         OR (p.invited_by IS NOT NULL AND p.acceptance_status = 'PENDING')))`

// rolesAgreeSQL counts the current participants among a JSON array of
// `{user_id, role}` whose row holds that role now. Args: the array, the
// conversation, the array.
const rolesAgreeSQL = `(SELECT COUNT(DISTINCT p.user_id) FROM conversation_participants p
	  JOIN json_each(?) mv ON p.user_id = json_extract(mv.value, '$.user_id')
	  WHERE p.conversation_id = ? AND p.left_at IS NULL
	    AND p.role = json_extract(mv.value, '$.role')) = json_array_length(?)`

// membershipChangeSQL is MembershipChangeStands as one statement, whatever the
// change: nobody dropped is present, an add is an owner's or admin's
// (governedAdminSQL) of people all present, and every role the link moves is
// the role the rows hold already. An empty list holds its term.
// Args: membershipChangeArgs.
const membershipChangeSQL = `(` + presentAmongSQL + ` = 0
	 AND (json_array_length(?) = 0
	      OR (` + governedAdminSQL + ` AND ` + presentAmongSQL + ` = json_array_length(?)))
	 AND ` + rolesAgreeSQL + `)`

// MembershipChangeStands holds, as the commit starts, when `author` may record
// `ch` on the conversation's chain: nobody it drops is present, what it adds is
// added by an accepted, current owner or admin and is present, and a role it
// moves is already the row's. A link that changes no membership (a rekey) holds.
//
// THE ROWS MOVE FIRST, OR WITH THE LINK. A promotion, a demotion and a
// hand-over carry their link in the commit that moves the row; a link published
// on its own that moved a role would leave the chain and the rows disagreeing,
// and the next act of the member the chain names a manager would be refused by
// every member. The one role a publish may move is the one the rows moved
// already: an owner's vanish hands the rows over, and the successor's link
// follows (succeedVanishedOwner).
func MembershipChangeStands(conversationID, author string, ch GroupStateChange) Cond {
	dropped, added, moves := jsonIDs(ch.Dropped), jsonIDs(ch.Added), jsonRoleMoves(ch.RoleMoves)
	args := []interface{}{conversationID, dropped, added}
	args = append(args, governedArgs(conversationID, author)...)
	args = append(args, conversationID, added, added)
	args = append(args, moves, conversationID, moves)
	return Cond{SQL: membershipChangeSQL, Args: args}
}

// jsonRoleMoves is the moves as `[{user_id, role}]`, each with its new role;
// none is `[]`.
func jsonRoleMoves(moves []RoleMove) string {
	out := make([]map[string]string, 0, len(moves))
	for _, m := range moves {
		out = append(out, map[string]string{"user_id": m.UserID, "role": m.To})
	}
	raw, err := json.Marshal(out)
	if err != nil {
		panic("jsonRoleMoves: " + err.Error())
	}
	return string(raw)
}

// jsonIDs is the ids as a JSON array; none is `[]`, never `null`.
func jsonIDs(ids []string) string {
	if len(ids) == 0 {
		return `[]`
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		// A []string always marshals; an error here is a broken build.
		panic("jsonIDs: " + err.Error())
	}
	return string(raw)
}

// A LINK CARRIED BY ANOTHER OP RECORDS THAT OP AND NOTHING ELSE.
//
// A departure (`participant.remove` of oneself), an admission
// (`participant.add`, `join-request.approve`), a role change
// (`participant.promote`, `participant.demote`) and a hand-over
// (`conversation.transfer-owner`) carry the link that records them, written in
// their own commit. The guard asks that the link is one a member would accept,
// which the rule makes a change the author may make — but not that it is THIS
// op's change: an admin admitting one person could still sign a removal of
// another. The change a carried link may make is fixed by the op, and the state
// it extends is fixed too (a position is written once), so it is judged here,
// from the link and the link before it:
//
//   - a departure drops exactly the one leaving, and adds nobody (the client
//     signs `remove: [self]`, departureSigning);
//   - an admission adds only the people it admits — fewer when some are in the
//     head already — and drops nobody (signAdmissionAsThisAccount: `add` only);
//   - a role change moves exactly its target to the op's role, and adds and
//     drops nobody (participant.promote / participant.demote);
//   - a hand-over drops exactly the owner handing over and crowns exactly the
//     successor the op names (conversation.transfer-owner).

// GuardDeparture runs the guard on a link carried by `caller`'s own departure
// and holds its change to that departure. It has answered when it returns false.
func (l GroupStateLink) GuardDeparture(conversationID, caller string) bool {
	_, ok := l.guardChange(conversationID, caller, func(ch GroupStateChange) bool {
		return len(ch.Added) == 0 && len(ch.RoleMoves) == 0 && len(ch.Dropped) == 1 && ch.Dropped[0] == caller
	})
	return ok
}

// GuardRoleChange runs the guard on a link carried by a change of `target`'s
// role to `role`, and holds its change to exactly that. The rule already says
// only the owner moves roles, between MEMBER and ADMIN; this says the link is
// THIS op's — not another member's move riding in it, which would land in the
// chain with no row moved beside it. It has answered when it returns false.
func (l GroupStateLink) GuardRoleChange(conversationID, caller, target, role string) bool {
	_, ok := l.guardChange(conversationID, caller, func(ch GroupStateChange) bool {
		// MUTATION: the target not compared — a promotion's link moves someone else.
		return len(ch.Added) == 0 && len(ch.Dropped) == 0 && len(ch.RoleMoves) == 1 &&
			ch.RoleMoves[0].UserID == target && ch.RoleMoves[0].To == role
	})
	return ok
}

// GuardHandover runs the guard on the link a transfer carries: `caller`, the
// owner, dropped, and `successor` crowned — nobody else. It has answered when
// it returns false.
func (l GroupStateLink) GuardHandover(conversationID, caller, successor string) bool {
	_, ok := l.guardChange(conversationID, caller, func(ch GroupStateChange) bool {
		// MUTATION: the successor not compared — the link crowns an admin the op did not name.
		return len(ch.Added) == 0 && len(ch.Dropped) == 1 && ch.Dropped[0] == caller &&
			len(ch.RoleMoves) == 1 && ch.RoleMoves[0].UserID == successor && ch.RoleMoves[0].To == RoleOwner
	})
	return ok
}

// GuardAdmission runs the guard on a link carried by an admission of
// `admitted` and holds its change to that admission. It returns the change it
// judged: the ids the link adds are the commit's to hold to the rows it writes
// (LinkAddsOnlyAdmitted). It has answered when it returns false.
//
// An admission of someone the head still lists as an owner or an admin is
// refused by name (LinkRefusedReaddsManager): their departure was never closed,
// so the link would keep the role in the chain while the admission writes the
// row as a member — the two would disagree for good, and neither a promotion
// nor a demotion moves a role the chain and the rows hold differently. The
// owner's removal lands first, then a real admission as a member.
func (l GroupStateLink) GuardAdmission(conversationID, caller string, admitted []string) (GroupStateChange, bool) {
	return l.guardChangeNamed(conversationID, caller, func(ch GroupStateChange) string {
		// MUTATION: the listed role not asked — a re-added admin stays one in the chain alone.
		for _, id := range admitted {
			if role, listed := ch.ListedRoles[id]; listed && role != RoleMember {
				return LinkRefusedReaddsManager
			}
		}
		// Newcomers arrive as MEMBER (the rule's add); a kept member's role
		// moves only with the op that moves its row.
		if len(ch.Dropped) != 0 || len(ch.RoleMoves) != 0 {
			return LinkRefusedChangeNotAgreed
		}
		allowed := make(map[string]bool, len(admitted))
		for _, id := range admitted {
			allowed[id] = true
		}
		for _, id := range ch.Added {
			if !allowed[id] {
				return LinkRefusedChangeNotAgreed
			}
		}
		return ""
	})
}

// LinkRefusedReaddsManager: an admission names someone the state before lists
// as an owner or an admin (GuardAdmission).
const LinkRefusedReaddsManager = "admitted_member_listed_as_manager"

func (l GroupStateLink) guardChange(conversationID, caller string, agreed func(GroupStateChange) bool) (GroupStateChange, bool) {
	return l.guardChangeNamed(conversationID, caller, func(ch GroupStateChange) string {
		if agreed(ch) {
			return ""
		}
		return LinkRefusedChangeNotAgreed
	})
}

// guardChangeNamed is guardChange whose judgement names its refusal ("" agreed).
func (l GroupStateLink) guardChangeNamed(conversationID, caller string, judge func(GroupStateChange) string) (GroupStateChange, bool) {
	c := l.candidate(conversationID, caller)
	ch, proceed := GuardGroupStateLinkChange(c)
	if !proceed {
		return GroupStateChange{}, false
	}
	if reason := judge(ch); reason != "" {
		refuseLink(c, reason)
		return GroupStateChange{}, false
	}
	return ch, true
}
