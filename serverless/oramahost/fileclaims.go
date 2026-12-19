package oramahost

// A DM'S FILES, CLAIMED BY THEIR UPLOADER.
//
// A group message's file is registered against its message and conversation
// (`attachment.upload-meta`, a member's write). A DM has no server message nor
// conversation, so its files are claimed by the uploader alone
// (`attachment.claim`): file_claims holds whose a file is, its attachment, its
// stored size, and until when it is kept — never which message or chat it
// rides in, nor what kind of file it is (migration 0246). The file is a
// stored file named by its file id (migration 0309). The size is the
// padded sealed size (ANCHFILE v2), so the quota, storage-usage and the
// clearing job count what is pinned. The DM's sealed body carries the file
// ids, keys, fetch caps and kind.
//
// LIFE OF A CLAIM. It consumes the upload's reservation (`attachment.reserve`,
// whose quota counts claimed files beside a group's), and is kept for the
// uploader's tier retention from the claim (the windows prune-attachments
// applies to a group's files: FREE 30 days, PREMIUM 90, VIP 180). It is
// reclaimed by prune-attachments' claims pass: at its expiry (a routine
// unpin), at once after the uploader's delete for everyone
// (`attachment.release` sets `released_min`; an immediate unpin, a privacy
// delete), when its uploader vanished (MailboxAccountPurgeOps releases
// every claim of the account), and after its uploader's "Free up space"
// (storage.clear-attachments releases every claim made before the request,
// fileclaims_release.go). No event tells a device: a download answered
// 404 marks the attachment released on the device.

// FileRetentionMinutes is how long a file claimed by an uploader of `tier` is
// kept, in minutes.
func FileRetentionMinutes(tier string) int64 {
	switch tier {
	case "VIP":
		return 180 * 24 * 60
	case "PREMIUM":
		return 90 * 24 * 60
	default:
		return 30 * 24 * 60
	}
}

// FileReleasesPerCall bounds one `attachment.release`: a delete for everyone
// names the files of one message.
const FileReleasesPerCall = 32

// FileClaimedBytesSQL is the bytes `?` (an account) holds in DM files it has
// not released: counted in its storage quota beside a group's files
// (attachment-reserve) and in what it is shown it uses (storage-usage).
const FileClaimedBytesSQL = `(SELECT COALESCE(SUM(size_bytes), 0) FROM file_claims
	  WHERE ` + HeldClaimWhereSQL + `)`

// HeldClaimWhereSQL is the claims `?` (an account) holds: not released. What
// its storage counts (FileClaimedBytesSQL) and what a "Free up space" releases
// (ReleaseOwnClaimsSQL, cut only by the request's time) are these, from this
// one text. A WHERE condition on `file_claims` (no alias); one placeholder.
const HeldClaimWhereSQL = `user_id = ? AND released_min IS NULL`

// SumFileClaimedBytes reads FileClaimedBytesSQL for `userID`. ok=false when the
// read failed: a quota is never judged on a missing measurement.
func SumFileClaimedBytes(userID string) (int64, bool) {
	var rows []struct {
		S int64 `json:"s"`
	}
	if err := DBQueryV2(`SELECT `+FileClaimedBytesSQL+` AS s`, []interface{}{userID}, &rows); err != nil || len(rows) != 1 {
		return 0, false
	}
	return rows[0].S, true
}
