package oramahost

// AcceptedMemberSQL — the condition every read that GRANTS a right off a
// conversation_participants row carries: the row is an ACCEPTED
// membership. A row still PENDING — an invitation, a join request such as an
// evicted owner's — holds whatever role it was written with and no right to use
// it, or a requester could approve their own request. A row from before the
// column existed (NULL) is accepted, as it always was. Unqualified: it reads the
// table it is written into; the constants below name an alias.
const AcceptedMemberSQL = `COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'`

// The same condition on the participant row aliased `a` (an admin joined to the
// row it concerns) and `o` (the other members of a departure). Constants, not a
// function that splices the alias in: every statement is known from the code
// (db-lint:server), and a test holds each to AcceptedMemberSQL, the one text.
const (
	AcceptedMemberAsASQL = `COALESCE(a.acceptance_status, 'ACCEPTED') = 'ACCEPTED'`
	AcceptedMemberAsOSQL = `COALESCE(o.acceptance_status, 'ACCEPTED') = 'ACCEPTED'`
	// And on the caller's own row aliased `me` (sync-backfill's ban lists).
	AcceptedMemberAsMeSQL = `COALESCE(me.acceptance_status, 'ACCEPTED') = 'ACCEPTED'`
)

// RoleOnReturnSQL — the SET term every statement that ENDS a membership
// (participant-remove, block-group's leave) or REVIVES a row (participant-add's
// re-invite, join-request-create's re-request) carries: a member who
// left and is invited again comes back a MEMBER, and is made an admin again
// only through participant-promote, which holds the paid-tier rule.
//
// The one role that survives is the GROUP OWNER's, and it is read from the
// authority that says who that is — `conversations.created_by` — never from the
// role string on the row. A row's own OWNER can be stale: an admin removes the
// owner (the row keeps OWNER, they are still created_by), the evicted owner
// hands the group over (OwnerHandoverOps demotes only a row that has not left),
// and a re-invite then reads a second OWNER off the old row. Keyed on
// created_by, the evicted owner is OWNER again only while the group is still
// theirs, and the successor's row is the only OWNER after the hand-over.
//
// GROUP only: a direct chat's or a room's creator is created_by of their
// conversation too, and holds no owner role there — their rows are MEMBER,
// direct and room alike (a room row carries no role: a member's right in a room
// is their right in the group, IsAdmin).
//
// It reads the row it is written onto, so it belongs in an UPDATE or in an
// ON CONFLICT ... DO UPDATE of conversation_participants.
const RoleOnReturnSQL = `CASE WHEN EXISTS (SELECT 1 FROM conversations oc
		            WHERE oc.conversation_id = conversation_participants.conversation_id
		              AND oc.conversation_type = 'GROUP'
		              AND oc.created_by = conversation_participants.user_id)
		       THEN 'OWNER' ELSE 'MEMBER' END`
