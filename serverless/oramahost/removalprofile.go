package oramahost

// A REMOVAL COMMITS TO THE PROFILE ITS DEVICE VERIFIED.
//
// Every device a roster link newly revokes carries, signed, `profile_at_removal`. A removal by a
// device commits to the profile that device verified through the reader rule: epoch, version and
// the digest of the stored PAIR, full and card together (`verified`, the
// client's `profilePairDigest`), or `none` when the account published none. A reader then
// accepts a blob of the removed device only at that point (the same pair digest, whichever tier it
// opens) or, if it remembers
// an applied version, below it; a reader with no memory takes the point as its floor. This is the
// server's half: the committed version must be the stored head, in the removal's own commit. The
// digest is the reader's to judge, never the server's.
//
// A recovery's removal commits to `unverified` (the pending device reads nothing), so there is
// nothing to hold here, and the reader accepts any blob the removed device signs at a roster
// version it was listed at — fresh content after its removal included, at any version (a reader
// with a floor keeps it): a stated residual (a removed device with a hostile
// gateway can hand a recovery's restore content of its choosing; name, bio, avatar, never
// messages).

// ReasonRosterProfileVersionStale — a removal names another profile version than the stored head.
// CONFLICT, with `current_profile_version`: the client rebuilds the link on the head.
const ReasonRosterProfileVersionStale = "roster_profile_version_stale"

// ReasonRosterProfileVersionsDiffer — two removals of one link name two versions. Final.
const ReasonRosterProfileVersionsDiffer = "roster_profile_versions_differ"

// removalProfileHeadSQL: the account's stored profile version, 0 when it published none.
const removalProfileHeadSQL = `SELECT COALESCE(MAX(version), 0) AS version FROM profiles WHERE user_id = ?`

// RemovalProfileCondSQL is the commit condition that holds a removal to the stored profile head
// (args: the account, the version the removal names).
const RemovalProfileCondSQL = `(SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) = ?`
const removalProfileCondSQL = RemovalProfileCondSQL

// RemovalProfileGuard answers the condition the roster row must be written under so that every
// device the link newly revokes commits to the stored profile version (Cond{} when the link
// removes nobody, or commits `unverified`: a recovery). It reads nothing: the condition is judged in the commit. ok=false: it has
// answered (two removals of the link naming two versions).
func RemovalProfileGuard(head *ChainHead, link RosterLink) (Cond, bool) {
	newly := NewlyRevoked(head, link)
	if len(newly) == 0 {
		return Cond{}, true
	}
	first := newly[0].ProfileAtRemoval
	for _, r := range newly[1:] {
		if !r.ProfileAtRemoval.Equal(first) {
			AckReason("VALIDATION_FAILED", ReasonRosterProfileVersionsDiffer, false, nil)
			return Cond{}, false
		}
	}
	// A recovery's removal commits to nothing (its device reads nothing while pending): nothing
	// to hold. The chain rule allows "unverified" on a recovery's link only.
	if first.State == ProfileUnverified {
		return Cond{}, true
	}
	// "none" is version 0: the account had published nothing.
	want := first.Version
	return Cond{SQL: removalProfileCondSQL, Args: []interface{}{link.UserID, want}}, true
}

// AckIfRemovalProfileStale is asked after a roster write that did not land: whether the
// removal's profile version is what refused it. True when it has answered — CONFLICT
// `roster_profile_version_stale` with `current_profile_version` (the client rebuilds on the
// head), or STORAGE_ERROR on a failed read; false when the removal still names the head (the
// write lost for another reason, the caller's to name).
func AckIfRemovalProfileStale(userID string, c Cond) bool {
	if c.SQL == "" {
		return false
	}
	want, _ := c.Args[1].(int64)
	var rows []struct {
		Version int64 `json:"version"`
	}
	if !DBQueryInto(removalProfileHeadSQL, []interface{}{userID}, &rows) || len(rows) != 1 {
		AckError("STORAGE_ERROR", "could not read the profile's version", true)
		return true
	}
	if rows[0].Version == want {
		return false
	}
	AckReason("CONFLICT", ReasonRosterProfileVersionStale, false,
		map[string]interface{}{"current_profile_version": rows[0].Version})
	return true
}
