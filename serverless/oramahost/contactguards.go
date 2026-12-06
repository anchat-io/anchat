package oramahost

// HOW MANY FIT — JUDGED IN THE COMMIT. Who may admit is
// AdminStands (adminguard.go).
//
// The early reads of an admission and an accept name each refusal; they were
// also its only authority. A seat taken by a parallel accept was let through.
// These are the terms the commit's guard carries instead, and the refusals that
// name them from the state they were refused on. (A block between two people
// was judged here too, until it became the blocker's own account record.)

// ReasonGroupFull names an admission or an accept refused (TIER_GATE) because
// the group holds as many accepted members as its creator's plan allows.
const ReasonGroupFull = "group_full"

// ReasonGroupMaxMembers names one refused (CONFLICT) because the group holds
// as many accepted members as a public group may (PublicGroupMaxMembers): a
// different fact from the plan's cap — no upgrade lifts it — so a different
// name and code.
const ReasonGroupMaxMembers = "group_max_members"

// MaxInviteesPerAdmission bounds the people one `participant.add` names: the
// statement and its answer are one JSON array, and a group is filled a batch at
// a time. A bound on one request, not on the group (that is GroupSeats').
const MaxInviteesPerAdmission = 100

// seatsFitSQL holds unless the conversation is a GROUP of a FREE creator whose
// accepted members, with the seats the write adds, are more than the free
// limit. The creator's tier is resolved before the commit (ResolveTier, its
// plan) and bound; the count is the commit's. Args: the tier, the
// conversation, the conversation, the extra seats' args, the limit.
const seatsFitSQL = `(? <> 'FREE'
	     OR NOT EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND conversation_type = 'GROUP')
	     OR (SELECT COUNT(*) FROM conversation_participants
	          WHERE conversation_id = ? AND left_at IS NULL AND acceptance_status = 'ACCEPTED')
	        + `

// SeatsFit is the member cap of the group's creator's PLAN (CanAddGroupMember)
// held in the commit — a write takes it with the group's ceiling, through
// SeatsOf: the accepted members plus `extra` (an SQL count of the seats the
// write adds) fit. Pending invitations are not seats — inviting people who never
// accept must not use the group up — so the cap is held where a seat is taken:
// an accept, an approval, and an admission's genuinely new members.
func SeatsFit(conversationID, creatorTier string, extra Cond) Cond {
	args := []interface{}{creatorTier, conversationID, conversationID}
	args = append(args, extra.Args...)
	args = append(args, freeGroupMemberLimit)
	return Cond{seatsFitSQL + `(` + extra.SQL + `) <= ?)`, args}
}

// GroupHasRoom is the group's ceiling held in the commit: its accepted members
// plus `extra` are at most PublicGroupMaxMembers. A conversation that is not a
// GROUP (a room mirrors its group) is not held. Args: the conversation, the
// conversation, the extra seats' args, the ceiling.
func GroupHasRoom(conversationID string, extra Cond) Cond {
	args := []interface{}{conversationID, conversationID}
	args = append(args, extra.Args...)
	args = append(args, PublicGroupMaxMembers)
	return Cond{`(NOT EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND conversation_type = 'GROUP')
	     OR (SELECT COUNT(*) FROM conversation_participants
	          WHERE conversation_id = ? AND left_at IS NULL AND acceptance_status = 'ACCEPTED')
	        + (` + extra.SQL + `) <= ?)`, args}
}

// GroupSeats is what a write that takes seats holds in its commit: the
// creator's plan (SeatsFit) and the group's ceiling (GroupHasRoom). Two facts,
// each refused by its own name.
type GroupSeats struct{ Plan, Room Cond }

// SeatsOf is the seats `extra` takes in `conversationID`, whose creator's plan
// is `creatorTier`.
func SeatsOf(conversationID, creatorTier string, extra Cond) GroupSeats {
	return GroupSeats{
		Plan: SeatsFit(conversationID, creatorTier, extra),
		Room: GroupHasRoom(conversationID, extra),
	}
}

// Cond is both terms, for the write's guard.
func (s GroupSeats) Cond() Cond { return AndCond(s.Plan, s.Room) }

// RefusalUnless is the refusal of a write whose guard holds s.Cond(): the
// plan's (TIER_GATE group_full) first, then the ceiling's (CONFLICT
// group_max_members), `otherwise` when both held.
func (s GroupSeats) RefusalUnless(otherwise Answer) Answer {
	return RefusalUnless(s.Plan, "TIER_GATE", ReasonGroupFull,
		RefusalUnless(s.Room, "CONFLICT", ReasonGroupMaxMembers, otherwise))
}

// OneSeat is the extra a single accept or approval adds.
func OneSeat() Cond { return Cond{`1`, nil} }

// NewSeatsOf is the extra an admission adds: the invitees of the JSON array
// with no current row in the group — a re-invite of a pending or accepted
// participant takes no new seat.
func NewSeatsOf(conversationID, inviteesJSON string) Cond {
	return Cond{`SELECT COUNT(*) FROM json_each(?) j
	             WHERE NOT EXISTS (SELECT 1 FROM conversation_participants x
	                                WHERE x.conversation_id = ? AND x.user_id = j.value AND x.left_at IS NULL)`,
		[]interface{}{inviteesJSON, conversationID}}
}

// RefusalUnless is the refusal of a write whose guard holds `cond` among its
// terms: `code` `reason` when `cond` did not hold, `otherwise` when it did.
func RefusalUnless(cond Cond, code, reason string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT (`+cond.SQL+`) THEN `+RefusalSQL(code, reason)+` ELSE `+other+` END`,
		append(append([]interface{}{}, cond.Args...), otherArgs...)...)
}
