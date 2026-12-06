package oramahost

// A member-signed group state link carried INSIDE the
// membership op it records — a departure (`participant.remove` of oneself), an
// admission, a role change, a hand-over (`conversation.transfer-owner`) —
// rather than as its own `group-state.publish`.
//
// A role change and a hand-over carry theirs for one more reason: the role a
// member holds lives in two places, the chain every member judges acts by and
// the rows the server gates on, and only one commit for both keeps them equal.
//
// Why carried: a departure and its link sent separately travel on different
// client outbox lanes, so the departure can land first — and once it has, the
// departed member is no longer a participant, and their publish is refused for
// good. The group's keys then never rotate (every key is bound to a chain head),
// and a later re-add finds the membership "unchanged", so nobody hands the
// returning member a key. Carried, the link is written by a plain INSERT in the
// SAME transaction as the departure: a position another link already holds fails
// that INSERT, the whole transaction rolls back, and nothing of the departure is
// applied — link and departure land together or not at all.
//
// As in group-state-publish, `PRIMARY KEY (conversation_id, seq)` makes a
// position claimable once, and before a link claims one the gateway refuses
// what no member would accept (Guard, groupstateguard.go). That is
// not trust: every member still verifies the link against an account key they
// confirmed.

import (
	"crypto/sha256"
	"encoding/hex"
)

// GroupStateLink is the link as an op carries it.
type GroupStateLink struct {
	Seq       int64  `json:"seq"`
	LinkBlob  string `json:"link_blob"`
	AuthorSig string `json:"author_sig"`
	CreatedAt string `json:"created_at"`
}

// HeldAnswer names this link in an admission's answer: its
// position and the SHA-256 (hex) of its `author_sig` as carried. The answer of
// a committed admission is stored in its record and given again to every later
// run of the request, so the committed reply and the recorded one name the SAME
// link — the one the server holds. The client keeps a link it signed as its
// chain's head only when the answer names exactly that link: a retry that
// signed another (its first send committed, the retry was told the position was
// taken and signed again) is told which link stands, and keeps none.
func (l GroupStateLink) HeldAnswer() map[string]interface{} {
	return map[string]interface{}{"seq": l.Seq, "author_sig_sha256": l.AuthorSigSHA256()}
}

// AuthorSigSHA256 is HeldAnswer's digest, for an answer the commit builds in SQL.
func (l GroupStateLink) AuthorSigSHA256() string {
	sum := sha256.Sum256([]byte(l.AuthorSig))
	return hex.EncodeToString(sum[:])
}

// candidate is the link as the guard reads it, sent by `caller`.
func (l GroupStateLink) candidate(conversationID, caller string) GroupStateCandidate {
	return GroupStateCandidate{
		ConversationID: conversationID,
		CallerUserID:   caller,
		Seq:            l.Seq,
		LinkBlob:       l.LinkBlob,
		AuthorSig:      l.AuthorSig,
		CreatedAt:      l.CreatedAt,
	}
}

// A carried link is judged before it claims a FREE position by GuardDeparture,
// GuardAdmission, GuardRoleChange or GuardHandover (groupstatechange.go): the
// gateway's checks, and the change
// it records held to the op that carries it. A position already ours or taken
// is not re-judged — ours passed this when it was written, and taken is the
// position's answer.

// Valid reports whether every field a link needs is present. Seq 0 is genesis,
// which only conversation-create-group writes; a carried link extends a chain.
func (l GroupStateLink) Valid() bool {
	return l.Seq > 0 && l.LinkBlob != "" && l.AuthorSig != "" && l.CreatedAt != ""
}

// InsertGroupStateLinkOp claims the link's position. Deliberately no ON
// CONFLICT: a taken position must FAIL the statement, so the transaction it
// shares with the departure rolls back whole.
func InsertGroupStateLinkOp(conversationID, authorUserID string, l GroupStateLink) DBOp {
	return Exec(
		`INSERT INTO group_state_links
		   (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		conversationID, l.Seq, l.LinkBlob, authorUserID, l.AuthorSig, l.CreatedAt,
	)
}

// LinkPosition is what holds a carried link's position.
type LinkPosition int

const (
	// PositionFree: no link there yet — the departure may claim it.
	PositionFree LinkPosition = iota
	// PositionOurs: THIS link, by this author, is already there — a retry of a
	// departure that committed.
	PositionOurs
	// PositionTaken: another link holds it — the departure lost the race.
	PositionTaken
)

// GroupStateLinkPosition reads what holds the carried link's position. ok=false
// when the read failed: "could not tell" is neither free nor taken, and the
// caller answers STORAGE_ERROR (retryable) rather than guess.
//
// Ours means the same author AND the same signature: a signature alone is
// something every member has seen, and must not let anyone else pass as the
// link's author.
func GroupStateLinkPosition(conversationID, authorUserID string, l GroupStateLink) (LinkPosition, bool) {
	var rows []linkHolder
	if !DBQueryInto(
		`SELECT author_user_id, author_sig FROM group_state_links WHERE conversation_id = ? AND seq = ?`,
		[]interface{}{conversationID, l.Seq}, &rows,
	) {
		return PositionFree, false
	}
	return linkPositionOf(rows, authorUserID, l.AuthorSig), true
}

// linkHolder is who signed the link at a position.
type linkHolder struct {
	AuthorUserID string `json:"author_user_id"`
	AuthorSig    string `json:"author_sig"`
}

func linkPositionOf(rows []linkHolder, authorUserID, authorSig string) LinkPosition {
	if len(rows) == 0 {
		return PositionFree
	}
	if rows[0].AuthorUserID == authorUserID && rows[0].AuthorSig == authorSig {
		return PositionOurs
	}
	return PositionTaken
}

// LinkPositionTaken is the reason a CONFLICT names when a CARRIED link lost its
// position — kept apart from an op's own conflicts. join-request-approve also
// answers CONFLICT when there is no pending request to approve; the client signs
// the link again on the first and gives up on the second, so the two must never
// share one answer.
const LinkPositionTaken = "chain_position_taken"

// AckLinkPositionTaken answers a carried link that lost its position: nothing
// of the op was applied.
func AckLinkPositionTaken() {
	AckErrorWithDetails("CONFLICT", "a group state link already holds this position", false,
		map[string]interface{}{"reason": LinkPositionTaken})
}

// InsertGroupStateLinkWhereOp claims the link's position only if `cond` holds,
// read in the same transaction as the op's own write. For an op whose write may
// match nothing (an approval of a request that is no longer pending): the link
// must not land without the change it records, and an INSERT ... SELECT that
// selects nothing writes nothing. Like InsertGroupStateLinkOp, no conflict
// clause: a taken position fails the statement and rolls the op back with it.
func InsertGroupStateLinkWhereOp(conversationID, authorUserID string, l GroupStateLink, cond string, condArgs ...interface{}) DBOp {
	args := append([]interface{}{conversationID, l.Seq, l.LinkBlob, authorUserID, l.AuthorSig, l.CreatedAt}, condArgs...)
	return Exec(
		`INSERT INTO group_state_links
		   (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
		 SELECT ?, ?, ?, ?, ?, ? WHERE `+cond,
		args...,
	)
}

// AdmissionLink is the state of the link an admission carries (participant.add,
// join-request.approve): an admission and the link that records it
// commit together or not at all, so the server never lists a member the chain
// does not, and no admission is left waiting for a link that never comes.
type AdmissionLink struct {
	Link *GroupStateLink
	// Claim: the position is free and the op's transaction claims it.
	Claim bool
	// Ours: this very link already holds the position — a retry of an
	// admission that committed. The op is applied again idempotently.
	Ours bool
	// Added: the user ids the claimed link adds to the head it extends, as the
	// guard judged them (GuardAdmission). The commit holds them to the rows it
	// writes (LinkAddsOnlyAdmitted). Empty unless Claim.
	Added []string
}

// CheckAdmissionLink reads, before the op's transaction, what the carried link
// may do. proceed=false when it has already answered. A nil link is an
// admission that records nothing (a group with no chain yet): it proceeds with
// nothing to claim. The caller has already checked the caller may admit.
//
// `admitted` are the people the op admits: the link may add only them, and
// drop nobody.
func CheckAdmissionLink(conversationID, caller string, link *GroupStateLink, admitted []string) (AdmissionLink, bool) {
	if link == nil {
		return AdmissionLink{}, true
	}
	var added []string
	pos, ok := readCarriedLink(conversationID, caller, *link)
	if !ok {
		return AdmissionLink{}, false
	}
	switch pos {
	case PositionOurs:
		return AdmissionLink{Link: link, Ours: true}, true
	default:
		ch, ok := link.GuardAdmission(conversationID, caller, admitted)
		if !ok {
			return AdmissionLink{}, false
		}
		added = ch.Added
	}
	return AdmissionLink{Link: link, Claim: true, Added: added}, true
}

// RoleChangeLink is the state of the link a role change or a hand-over carries
// (participant.promote, participant.demote, conversation.transfer-owner): the
// role in the rows and the role in the chain move in one commit, or neither
// does.
type RoleChangeLink struct {
	Link GroupStateLink
	// Claim: the position is free and the op's transaction claims it.
	Claim bool
	// Ours: this very link already holds the position — a retry of an op that
	// committed; it is answered from its record before this is read.
	Ours bool
}

// CheckRoleChangeLink reads, before the op's transaction, what the carried
// link may do. REQUIRED: a role that moved in the rows and not in the chain is
// a manager the chain does not know (or one it still does), and every member
// would refuse that member's next act. `guard` holds the link's change to the
// op (GuardRoleChange, GuardHandover); it has answered when it returns false.
// proceed=false when this has answered.
func CheckRoleChangeLink(conversationID, caller string, link *GroupStateLink, guard func(GroupStateLink) bool) (RoleChangeLink, bool) {
	if link == nil {
		AckError("VALIDATION_FAILED", "group_state_link is required: a role moves in the group's chain with its row", false)
		return RoleChangeLink{}, false
	}
	pos, ok := readCarriedLink(conversationID, caller, *link)
	if !ok {
		return RoleChangeLink{}, false
	}
	if pos == PositionOurs {
		return RoleChangeLink{Link: *link, Ours: true}, true
	}
	if !guard(*link) {
		return RoleChangeLink{}, false
	}
	return RoleChangeLink{Link: *link, Claim: true}, true
}

// readCarriedLink is the reads every carried link starts with: its fields, the
// conversation a group, and what holds its position — a taken one answered
// here (CONFLICT, LinkPositionTaken). ok=false when it has answered.
func readCarriedLink(conversationID, caller string, link GroupStateLink) (LinkPosition, bool) {
	if !link.Valid() {
		AckError("VALIDATION_FAILED", "group_state_link needs seq > 0, link_blob, author_sig and created_at", false)
		return PositionFree, false
	}
	// A room has no chain of its own (it uses its group's): a link filed under a
	// room would be a second chain nobody reads.
	var conv []struct {
		ConversationType string `json:"conversation_type"`
	}
	if !DBQueryInto(`SELECT conversation_type FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{conversationID}, &conv) {
		AckError("STORAGE_ERROR", "could not read the conversation", true)
		return PositionFree, false
	}
	if len(conv) == 0 {
		AckError("NOT_FOUND", "conversation not found", false)
		return PositionFree, false
	}
	if conv[0].ConversationType != "GROUP" {
		AckError("VALIDATION_FAILED", "a group_state_link is carried only for a group", false)
		return PositionFree, false
	}
	pos, ok := GroupStateLinkPosition(conversationID, caller, link)
	if !ok {
		AckError("STORAGE_ERROR", "could not read the group state chain", true)
		return PositionFree, false
	}
	if pos == PositionTaken {
		AckLinkPositionTaken()
		return PositionFree, false
	}
	return pos, true
}
