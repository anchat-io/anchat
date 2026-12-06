package oramahost

// WHO MAY FETCH AN ACCOUNT'S KEYS.
//
// `roster.chain`, `roster.fetch` and `prekeys.fetch` answered any signed-in
// caller for any user id. A sender must reach a recipient's devices, but a
// stranger polling them learned the moment a link or a prekey top-up appeared
// — when the owner had the app open — and could drain one-time prekeys.
//
// The account itself, or a caller who shares a conversation with it. Every
// such conversation is a GROUP (or a room): a DM has no server row, a
// contact reads an account's keys through the door it was handed (`door.keys`), and this relation no longer knows who talks to whom.
//
//   - the CALLER's row is current — not left — and ACCEPTED (or a legacy
//     NULL). A group invitee does not fetch the group's members before it is
//     let in, and neither does a join requester — with ONE exception: a requester shows itself to the
//     people it asks. While its request is pending (its row PENDING, asked by
//     itself, not left) it may fetch the keys of the group's current OWNER and
//     ADMIN accounts and no other member, so its device can seal a profile
//     grant to them (`device-mail.send` is gated by the same relation). The
//     relation ends by itself: accepted, the ordinary member relation applies;
//     withdrawn, rejected or left, the row is no longer a pending request.
//     The other direction — an admin fetching the pending requester — is the
//     PENDING-target term below, so `profile.fetch` answers the admin that is
//     deciding, and the approval signs the requester into the group's chain
//     from its roster chain. ONLY the admin: a requester is no member, and a
//     plain member reaches nothing of it (RequestSeenOnlyByAdminsSQL).
//   - the TARGET is, or WAS, a member there: an ACCEPTED (or legacy NULL) row,
//     departed included, or one that moved away from ACCEPTED (`ever_member`,
//     migration 0106: a re-request, a rejected one) — three flows need a member
//     who has LEFT: a group send verifies the chain head its departure signed,
//     an archive group's new member opens history its former members wrote,
//     and a peer's vanish is verified against the chain of an account whose
//     every row the vanish closed — or a PENDING row still open: an invitee the
//     group hands its sender keys to, and a join request for the group's
//     accepted owner and admins alone. An invitation that ended without being
//     accepted (declined, withdrawn, removed) grants nothing: the invitee never
//     wrote anything anyone must verify, and anyone could invite a stranger to
//     a group and remove them again to keep watching them.
//
// No block closes this relation: a person's block is the blocker's own account
// record (the server holds none), and blocked users may still share a
// group, whose crypto needs their keys.
//
// ONE PLACEHOLDER IS A FLAG, `verifying` (0 for every key fetch, 1 for
// `username.verify`). A name is a claim to check against an account whose
// profile the caller HOLDS; a join requester is not given an admin's name
// before its request is answered ("the requester sees nothing of the other side
// until accept"), so verifying, it reaches no admin. The
// keys, the roster and `profile.fetch` (ciphertext it cannot open) are
// unchanged by the flag.
//
// Read on the leader (the legacy non-batched path): a follower behind an
// admission that just committed would refuse the device that admission was for.
var keyAccessSQL = `SELECT 1 AS c
  FROM conversation_participants me
  JOIN conversation_participants them
    ON them.conversation_id = me.conversation_id
 WHERE me.user_id = ? AND them.user_id = ?
   AND me.left_at IS NULL
   AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED'
        OR (me.acceptance_status = 'PENDING'
            AND ? = 0
            AND me.requested_by = me.user_id
            AND them.left_at IS NULL AND them.role IN ('OWNER', 'ADMIN')
            AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')))
   AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED'
        OR them.ever_member = 1
        OR (them.acceptance_status = 'PENDING' AND them.left_at IS NULL
            AND ` + RequestSeenOnlyByAdminsSQL("me", "them") + `))
 LIMIT 1`

// KeyAccessSQL is the statement KeyAccess runs, for the executed-SQL vector.
func KeyAccessSQL() string { return keyAccessSQL }

// ReasonNoSharedConversation — the refusal of a key fetch for an account the
// caller shares no conversation with. Its own name, never NOT_FOUND: "you may
// not see it" and "it has no keys" are two facts.
const ReasonNoSharedConversation = "no_shared_conversation"

// A device listed by its account that has not published what a handshake
// needs yet — no credential registered, or no current signed prekey. Named,
// each its own: a device its account has just admitted registers a moment
// later, and a sender skips that device alone (`prekeys.fetch`).
const (
	PrekeyNotPublishedCredential   = "no_credential"
	PrekeyNotPublishedSignedPrekey = "no_signed_prekey"
)

// KeyAccess reports whether caller may fetch target's roster and prekeys, and
// apart from it whether that could be told at all (ok=false: the read failed).
func KeyAccess(caller, target string) (allowed bool, ok bool) {
	if caller == "" || target == "" {
		return false, true
	}
	if caller == target {
		return true, true
	}
	var rows []struct {
		C int `json:"c"`
	}
	if !DBQueryInto(keyAccessSQL, []interface{}{caller, target, 0}, &rows) {
		return false, false
	}
	return len(rows) > 0, true
}

// KeyAccessToVerify is KeyAccess for `username.verify`: the same relation, minus
// the path on which the ASKING party would learn the asked party's name before
// the request is answered (see keyAccessSQL).
func KeyAccessToVerify(caller, target string) (allowed bool, ok bool) {
	if caller == "" || target == "" {
		return false, true
	}
	if caller == target {
		return true, true
	}
	var rows []struct {
		C int `json:"c"`
	}
	if !DBQueryInto(keyAccessSQL, []interface{}{caller, target, 1}, &rows) {
		return false, false
	}
	return len(rows) > 0, true
}

// AckIfNoKeyAccessToVerify is AckIfNoKeyAccess over KeyAccessToVerify: the same
// bytes for a stranger, an unknown id, and an asked party whose name is not
// the asker's to check.
func AckIfNoKeyAccessToVerify(caller, target string) bool {
	allowed, ok := KeyAccessToVerify(caller, target)
	if !ok {
		AckError("STORAGE_ERROR", "relationship lookup failed", true)
		return true
	}
	if !allowed {
		AckReason("AUTH_FORBIDDEN", ReasonNoSharedConversation, false, nil)
		return true
	}
	return false
}

// AckIfNoKeyAccess answers — and reports true — when caller may not fetch
// target's keys (AUTH_FORBIDDEN, no_shared_conversation, final) or when that
// could not be read (STORAGE_ERROR, retryable). Unknown and unrelated accounts
// get the same answer: this is not a way to learn whether an account exists.
func AckIfNoKeyAccess(caller, target string) bool {
	allowed, ok := KeyAccess(caller, target)
	if !ok {
		AckError("STORAGE_ERROR", "relationship lookup failed", true)
		return true
	}
	if !allowed {
		AckReason("AUTH_FORBIDDEN", ReasonNoSharedConversation, false, nil)
		return true
	}
	return false
}

// EverMemberKeptSQL — the SET term every participant upsert that can move a
// row AWAY from ACCEPTED carries (migration 0106): a row that is, or was, a
// member keeps saying so (join-request-create's re-request, participant-add's
// re-invite). In an UPDATE every term reads the row as it was, so this sees
// the status before the same statement changes it.
const EverMemberKeptSQL = `ever_member = MAX(conversation_participants.ever_member,
		     CASE WHEN conversation_participants.acceptance_status IS NULL
		            OR conversation_participants.acceptance_status = 'ACCEPTED' THEN 1 ELSE 0 END)`
