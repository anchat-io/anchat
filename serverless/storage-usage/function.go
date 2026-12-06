// storage-usage — client-invoked read (op "storage.usage").
//
// Returns the caller's currently-PINNED network attachment bytes (the quota
// numerator). Server-authoritative so the client's NetworkStorageCard always
// reflects reality — including after server-side retention prune unpins old
// attachments, which a purely-local client sum would never learn about.
//
// Source of truth: oh.SumStorageUsedBytes → message_attachments WHERE
// unpinned_at IS NULL (migration 0014, "quota = pinned bytes"), and
// the DM files the caller claimed and has not released
// (oh.SumFileClaimedBytes): the quota attachment-reserve judges counts both.
//
// Also `releasing_bytes`: of those, the bytes a "Free up space" has marked and
// the storage network has not yet released (oh.SumReleasingBytes). The release
// runs in the background, one storage call at a time, and takes minutes when
// the storage network is slow; the client says "freeing up space" for exactly
// as long as this is above zero, instead of guessing with a timer.
//
// A claim released (a "Free up space", a delete for everyone, a vanish)
// is still pinned until its unpin deletes its row (oh.SumFileReleasedBytes):
// counted as used until then, and as being released while a "Free up space"
// job that names it is still owed — as a marked `message_attachments` row is.
// The quota (attachment-reserve) stops counting it at once.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// Input-less, so ReadStdin never runs: capture the router's __reply_id
	// first, or an async dispatch's answer goes to stdout and is lost.
	oh.CaptureAsyncReply()
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	claimed, ok := oh.SumFileClaimedBytes(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "the files claimed could not be read", true)
		return
	}
	claimsReleased, claimsReleasing, ok := oh.SumFileReleasedBytes(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "the files released could not be read", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		"used_bytes":      oh.SumStorageUsedBytes(caller) + claimed + claimsReleased,
		"releasing_bytes": oh.SumReleasingBytes(caller) + claimsReleasing,
	})
}
