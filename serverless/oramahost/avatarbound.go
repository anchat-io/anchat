package oramahost

// THE AVATAR'S STORED SIZE IS BOUNDED WHERE IT IS CLAIMED.
//
// An avatar file is claimed by `profile.publish` (a user's) and by
// `conversation.create-group` / `conversation.update` (a group's: `avatar_url`,
// `public_avatar_cid`). The client encodes an avatar under AvatarMaxBytes
// (wireSizes.json) and uploads it; the server never took the client's word for
// the size and never measured it. Every claim now measures the stored object
// (`storage_stat`, storagestat.go) and refuses one larger than the sealed size of
// an avatar at its cap — whatever its padding, every honest avatar is within it
// (Padmé and the sealing are monotonic). A group's public avatar is the same
// file under the same cap.
//
// A group's avatar is also COUNTED (migration 0279): charged to
// the account that set it (and, once that account no longer stands, to the
// group's owner: GroupAvatarChargeOp below), at its measured size, and refused
// in the claim's own commit when the group photos charged to that account would
// pass GroupAvatarBudgetBytes (ClaimGroupAvatarOps). Nothing else bounds how
// many groups an account makes, so this bound is what keeps the photos it pins
// finite. It is not the account's storage: a group's photo is the group's, a
// "Free up space" never releases it, and the storage an account is shown is
// what that button frees (PinnedAttachmentBytesSQL). A profile avatar is
// measured, not counted.

// AvatarMaxSealedBytes is the largest stored avatar: SealedFileBytes(AvatarMaxBytes).
func AvatarMaxSealedBytes() int64 { return SealedFileBytes(AvatarMaxBytes) }

// AckStoredAtMost measures `cid` and holds it to `max` stored bytes. Answered by name otherwise:
// VALIDATION_FAILED stored_too_large (final), and what AckStored answers for an object it could
// not measure — CONFLICT file_not_stored (final), STORAGE_ERROR stored_object_not_visible
// (retryable: a pin requested moments ago), STORAGE_ERROR on a host failure (retryable).
func AckStoredAtMost(cid string, max int64, what string) bool {
	got, ok := AckStored(cid, what)
	if !ok {
		return false
	}
	if got > max {
		AckReason("VALIDATION_FAILED", ReasonStoredTooLarge, false, map[string]interface{}{"object": what})
		return false
	}
	return true
}

// StoredRefusal is why a measured object is not accepted, answered by the
// caller (a writer that hands state back with its refusal attaches it).
// Reason "" is the host's failure (STORAGE_ERROR, retryable, no reason).
type StoredRefusal struct {
	Code      string
	Reason    string
	Retryable bool
}

// MeasureStoredAtMost measures `cid` and holds it to `max` stored bytes: its
// stored length, or why not — VALIDATION_FAILED stored_too_large (final),
// CONFLICT file_not_stored (final), STORAGE_ERROR stored_object_not_visible
// (retryable: a pin requested moments ago), STORAGE_ERROR on a host failure
// (retryable). Never a size on a failed stat.
func MeasureStoredAtMost(cid string, max int64) (int64, *StoredRefusal) {
	stored := StorageStat(cid)
	switch stored.Outcome {
	case StatMeasured:
		if stored.Bytes > max {
			return 0, &StoredRefusal{Code: "VALIDATION_FAILED", Reason: ReasonStoredTooLarge}
		}
		return stored.Bytes, nil
	case StatNotHeld:
		return 0, &StoredRefusal{Code: "CONFLICT", Reason: ReasonFileNotStored}
	case StatNotVisible:
		return 0, &StoredRefusal{Code: "STORAGE_ERROR", Reason: ReasonStoredObjectNotVisible, Retryable: true}
	default:
		return 0, &StoredRefusal{Code: "STORAGE_ERROR", Retryable: true}
	}
}

// Ack answers the refusal as AckStoredAtMost does, `what` naming the object.
func (r *StoredRefusal) Ack(what string) {
	if r.Reason == "" {
		AckError(r.Code, "the stored "+what+" could not be measured", r.Retryable)
		return
	}
	AckReason(r.Code, r.Reason, r.Retryable, map[string]interface{}{"object": what})
}

// GroupAvatarBudgetBytes bounds the group photos charged to one account, on
// every plan: about 480 photos of a usual size, 47 at the largest. It only
// refuses a new photo; a photo already set is never removed for it.
const GroupAvatarBudgetBytes int64 = 50 * 1024 * 1024

// ReasonGroupPhotoLimit names a group photo refused for GroupAvatarBudgetBytes.
const ReasonGroupPhotoLimit = "group_photo_limit"

// GroupPhotoLimitMessage is what the person is told of that refusal.
const GroupPhotoLimitMessage = "You have set photos for too many groups. Remove one and try again."

// ChargedGroupAvatarBytesSQL is the bytes of the group photos charged to `?`
// (an account), each file counted once however many of its groups show it,
// until the release job drops the claim. One placeholder.
const ChargedGroupAvatarBytesSQL = `(SELECT COALESCE(SUM(af.size_bytes), 0) FROM avatar_files af
	     WHERE af.charged_to = ? AND af.owner LIKE 'conversation:%'
	       AND NOT EXISTS (SELECT 1 FROM avatar_files o
	                        WHERE o.cid = af.cid AND o.charged_to = af.charged_to
	                          AND o.owner LIKE 'conversation:%' AND o.owner < af.owner))`

// ClaimGroupAvatarOps claims `cid` as the group `conversationID`'s avatar file
// (ClaimAvatarOps' rules), charged to `chargedTo` at its measured `sizeBytes`
// (MeasureStoredAtMost, read before the commit), where `applied` holds. A file
// the group claims already keeps the charge it has.
//
// After the claim, one more statement fails on the claim's own key when the
// row is charged to `chargedTo` and the group photos charged to it now exceed
// GroupAvatarBudgetBytes: the bound held in the commit, against the state it
// commits on. `boundAt` is that statement's index in `ops`: a commit that fails
// there is refused CONFLICT group_photo_limit; one that fails at any other is
// the claim's avatar_not_owned.
func ClaimGroupAvatarOps(cid, conversationID, chargedTo string, sizeBytes int64, applied Cond) (ops []DBOp, boundAt int) {
	owner := AvatarOwnerOfConversation(conversationID)
	with := func(args ...interface{}) []interface{} { return append(args, applied.Args...) }
	ops = append(ops, Exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) SELECT ?, ?, ?, ? WHERE `+applied.SQL+`
		      ON CONFLICT(cid, owner) DO NOTHING`, with(cid, owner, sizeBytes, chargedTo)...))
	ops = append(ops, ClaimAvatarOps(cid, owner, applied)[1:]...)
	ops = append(ops, Exec(`INSERT INTO avatar_files (cid, owner)
		      SELECT cid, owner FROM avatar_files
		       WHERE cid = ? AND owner = ? AND charged_to = ? AND `+applied.SQL+`
		         AND `+ChargedGroupAvatarBytesSQL+` > ?`,
		append(with(cid, owner, chargedTo), chargedTo, GroupAvatarBudgetBytes)...))
	return ops, len(ops) - 1
}

// A GROUP AVATAR'S CHARGE FOLLOWS THE GROUP, CARRIED BY ITS OWNER. The account that set the file is charged first
// (ClaimGroupAvatarOps: its bound is the one the claim is held to), and keeps
// the charge only while it may still release the file — the group's owner
// (`conversations.created_by`), or an accepted, current OWNER or ADMIN of it.
// Every commit that can end that standing moves the charge in the same commit:
// a departure or a removal (RemoveMember: participant-remove, group-ban; the
// block of a group, block-group), a demotion (participant-demote), a hand-over
// (OwnerHandoverOps: the old owner leaves, so its charges go to the new one;
// conversation-transfer-owner and a vanishing owner's groups), and the
// vanish of the setter (account-vanish, every group at once). A deleted group
// has no owner: its rows are charged to nobody (ConversationDeleteOps), and the
// release job it owes unpins them. A throwaway admin that set a file and left
// no longer leaves it counted against nobody's bound.
//
// The move is never refused for the owner's bound: a departure is not the
// owner's to refuse, and the owner can replace or remove the avatar. An unfinished account (prune-pending-users)
// carries no charge: every claim of a group avatar is a finished caller's
// (RequireFinishedCaller in conversation-create-group and conversation-update).

// groupAvatarRechargeSQL moves the charge of every group avatar row in scope
// whose charged account no longer stands to the group's owner, or to nobody for
// a deleted group. The scope and the write's condition follow.
const groupAvatarRechargeSQL = `UPDATE avatar_files
	   SET charged_to = (SELECT c.created_by FROM conversations c
	                      WHERE c.conversation_id = substr(avatar_files.owner, length('conversation:') + 1)
	                        AND c.deleted_at IS NULL)
	 WHERE avatar_files.owner LIKE 'conversation:%' AND avatar_files.charged_to IS NOT NULL
	   AND NOT EXISTS (SELECT 1 FROM conversations c
	                    WHERE c.conversation_id = substr(avatar_files.owner, length('conversation:') + 1)
	                      AND c.deleted_at IS NULL
	                      AND (c.created_by = avatar_files.charged_to
	                           OR EXISTS (SELECT 1 FROM conversation_participants p
	                                       WHERE p.conversation_id = c.conversation_id
	                                         AND p.user_id = avatar_files.charged_to
	                                         AND p.left_at IS NULL AND p.role IN ('OWNER', 'ADMIN')
	                                         AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED')))`

// GroupAvatarChargeOp moves the charges of the group `conversationID`'s avatar
// rows whose charged account no longer stands (see above), where `where`
// holds. Placed after the statements of the commit that change who stands.
func GroupAvatarChargeOp(conversationID string, where Cond) DBOp {
	return Exec(groupAvatarRechargeSQL+` AND avatar_files.owner = ? AND `+where.SQL,
		append([]interface{}{AvatarOwnerOfConversation(conversationID)}, where.Args...)...)
}

// GroupAvatarChargesOfUserOp is GroupAvatarChargeOp for every group avatar row
// charged to `userID`: an account that leaves every group at once (a vanish).
func GroupAvatarChargesOfUserOp(userID string, where Cond) DBOp {
	return Exec(groupAvatarRechargeSQL+` AND avatar_files.charged_to = ? AND `+where.SQL,
		append([]interface{}{userID}, where.Args...)...)
}
