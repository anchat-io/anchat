// storage-usage — client-invoked read (op "storage.usage").
//
// Returns the caller's network attachment bytes not released (the quota
// numerator, exactly what attachment-reserve judges). Server-authoritative so the client's NetworkStorageCard always
// reflects reality — including after server-side retention prune unpins old
// attachments, which a purely-local client sum would never learn about.
//
// Source of truth: oh.SumStorageUsedBytes → message_attachments WHERE
// unpinned_at IS NULL (migration 0014), and the DM files the caller claimed and
// has not released (oh.SumFileClaimedBytes): the quota attachment-reserve
// judges counts both, and so does this.
//
// Also `releasing_bytes`: the bytes of the caller's files a "Free up space"
// released that are still on their way off the storage network — queued for
// erasure, or marked by a clearing whose job has not released them yet
// (oh.SumReleasing). A delete for everyone or an expiry is not counted: the
// card says nothing of them. A release frees the quota in its
// own commit, so these are not in `used_bytes`; the client says files are being
// removed from the network for exactly as long as this is above zero, instead
// of guessing with a timer. `releasing_since_ms`: when the oldest of them was
// queued (0 when none is), so the client can say the removal is taking longer
// than usual.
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
	releasing, since, ok := oh.SumReleasing(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "the files being released could not be read", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		// What attachment-reserve judges: the files pinned and not released.
		"used_bytes":         oh.SumStorageUsedBytes(caller) + claimed,
		"releasing_bytes":    releasing,
		"releasing_since_ms": since,
	})
}
