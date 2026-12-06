package oramahost

// AN ADMISSION'S LINK ADDS ONLY WHOM ITS COMMIT ADMITS.
//
// "Whom the admission admits" was defined twice: by the request's list, for
// the link (CheckAdmissionLink holds what a link adds to the ids the request
// names), and by the upsert's own skip, for the rows (participant-add leaves a
// current, accepted member exactly as they are). They differ exactly for a
// current accepted member: a link could record as ADDED by this admission a
// person the admission did not admit — the chain then says this admin let them
// in at this position, and no row of the commit does.
//
// One predicate, written once: a current, accepted member (CurrentMemberSQL)
// is the row the upsert leaves alone, and the link may add nobody who is one
// (LinkAddsOnlyAdmitted). Both are read in the commit, on the state the
// upsert judges, so a member who accepts between the reads before the commit
// and the commit is seen. A link that fails it refuses the admission WHOLE,
// `CONFLICT link_adds_current_member`, final for that link: the client signs
// again without them. A chain that lacks a current member is repaired by
// group-state.publish, never by an admission.

// LinkAddsCurrentMember — the reason of an admission refused because its link
// adds someone the commit does not admit: a current, accepted member.
const LinkAddsCurrentMember = "link_adds_current_member"

// CurrentMemberSQL is a current, accepted member's row, `alias` naming the
// conversation_participants row: the row an admission's upsert leaves exactly
// as it is. A row with no acceptance status is an accepted one (legacy rows).
func CurrentMemberSQL(alias string) string {
	return `(` + alias + `.left_at IS NULL AND COALESCE(` + alias + `.acceptance_status, 'ACCEPTED') = 'ACCEPTED')`
}

// LinkAddsOnlyAdmitted holds when no id of `addedJSON` (a JSON array: the ids
// the admission's link adds) is a current, accepted member of the
// conversation — the negation of the upsert's skip, so every id the link adds
// is one the commit writes a row for. An empty array holds.
func LinkAddsOnlyAdmitted(addedJSON, conversationID string) Cond {
	return Cond{
		SQL: `NOT EXISTS (SELECT 1 FROM conversation_participants lp
		       WHERE lp.conversation_id = ? AND lp.user_id IN (SELECT value FROM json_each(?))
		         AND ` + CurrentMemberSQL("lp") + `)`,
		Args: []interface{}{conversationID, addedJSON},
	}
}

// AddedJSON is the ids the claimed link adds, as a JSON array (`[]` for none).
func (a AdmissionLink) AddedJSON() string { return jsonIDs(a.Added) }
