package oramahost

import "strings"

// Avatar files (migration 0138). An avatar column is the
// client's to write: each avatar file AnChat pins has one owner — `user:<id>`
// or `conversation:<id>` — claimed in the commit that sets it; no file is both
// an avatar and a message's attachment (by shape since migration 0309: an
// attachment is a stored file id, an avatar a content id); and only a
// claimed avatar its owner still shows keeps a file pinned (avatarInUseSQL).
//
// Each rule is a statement of the commit that FAILS on a key when it is
// broken: an insert of rows that already exist, selected only where the rule
// does not hold. It inserts nothing where the rule holds, and fails the whole
// commit where it does not — the write's Taken answers it by name. Read in the
// commit, never before it, so two commits cannot both pass.

// AvatarCID is the content id an avatar value names, bare or `ipfs://` — ""
// for one that names none (empty, an http(s) URL). Which avatars are claimed
// is the writer's: a file AnChat pins (a custom user avatar, a group's).
func AvatarCID(v string) string {
	cid := strings.TrimPrefix(v, "ipfs://")
	if !ValidCID(cid) {
		return ""
	}
	return cid
}

// AvatarOwnerOfUser / AvatarOwnerOfConversation name an avatar file's owner.
func AvatarOwnerOfUser(userID string) string                 { return "user:" + userID }
func AvatarOwnerOfConversation(conversationID string) string { return "conversation:" + conversationID }

// AvatarReleaseOwner is the owner a claim is MOVED to when its owner stops
// showing the file. A user's profile is a ciphertext, so the server
// cannot read which file an account shows; the claim IS the answer: while a row
// reads `user:<id>` the account shows the file, and the commit that replaces or
// removes the avatar renames the old row to this owner — in the same statement
// that proves the account held it, so a file the account never claimed is never
// released — and owes the release job. The job unpins what nothing else holds
// and deletes the row. An avatar set again before the job runs claims the file
// under the owner again (ReclaimAvatarOps) and the release row is gone.
func AvatarReleaseOwner(owner string) string { return "release:" + owner }

// SupersedeAvatarOps moves `owner`'s claim of `cid` to its release owner,
// where `applied` holds, and nothing when the account has no such claim. The
// write owes the release job beside it (ClientWrite.OweRelease).
func SupersedeAvatarOps(cid, owner string, applied Cond) []DBOp {
	return []DBOp{Exec(`UPDATE OR REPLACE avatar_files SET owner = ?
		WHERE cid = ? AND owner = ? AND `+applied.SQL,
		append([]interface{}{AvatarReleaseOwner(owner), cid, owner}, applied.Args...)...)}
}

// ReleaseAllAvatarsOp moves every claim `owner` holds to its release owner: the
// account is gone (a vanish) and shows nothing.
func ReleaseAllAvatarsOp(owner string) DBOp {
	return Exec(`UPDATE OR REPLACE avatar_files SET owner = ? WHERE owner = ?`, AvatarReleaseOwner(owner), owner)
}

// ReclaimAvatarOps is ClaimAvatarOps for a file the owner is about to show
// again: a release row of its own for the same file is dropped first, so the
// file is not unpinned under it and the claim does not meet its own alias.
func ReclaimAvatarOps(cid, owner string, applied Cond) []DBOp {
	drop := Exec(`DELETE FROM avatar_files WHERE cid = ? AND owner = ? AND `+applied.SQL,
		append([]interface{}{cid, AvatarReleaseOwner(owner)}, applied.Args...)...)
	return append([]DBOp{drop}, ClaimAvatarOps(cid, owner, applied)...)
}

// ClaimAvatarOps claims `cid` as `owner`'s avatar file, where `applied` holds
// (ClientWrite.Applied: a refused write claims nothing, and checks nothing).
// The claim stands once (an owner setting its own file again claims nothing
// new). The second statement fails when the file is another's: for a user
// avatar — an encrypted upload, one owner — any other owner; for a group's —
// a public image, the same photo the same file, which several groups may show
// — a user. No attachment can hold it (a rule held by shape since
// migration 0309): an attachment is a stored file named by its file id,
// which is never a content id (ValidFileID, ValidCID). Only the check fails,
// and only on a key, so a write's Taken that sees it answers "not this
// owner's". An unpin this owner still owes keeps a file it shows again: the
// job reads what the owner shows when it runs.
func ClaimAvatarOps(cid, owner string, applied Cond) []DBOp {
	with := func(args ...interface{}) []interface{} { return append(args, applied.Args...) }
	others := `owner != ?`
	if strings.HasPrefix(owner, "conversation:") {
		others = `owner LIKE 'user:%' AND owner != ?`
	}
	return []DBOp{
		Exec(`INSERT INTO avatar_files (cid, owner) SELECT ?, ? WHERE `+applied.SQL+`
		      ON CONFLICT(cid, owner) DO NOTHING`, with(cid, owner)...),
		Exec(`INSERT INTO avatar_files (cid, owner)
		      SELECT cid, owner FROM avatar_files WHERE cid = ? AND `+others+` AND `+applied.SQL,
			with(cid, owner)...),
	}
}
