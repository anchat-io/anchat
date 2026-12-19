// prune-attachments — cron-trigger release of the files a DM carried, held as
// claims (`file_claims`, migration 0205; oramahost/fileclaims.go).
//
// A file is a claim: no message row names it, its uploader claimed it. Each run
// releases every claim past its expiry (the uploader's tier retention from the
// claim) and queues its file for erasure (oramahost/erasures.go), a routine
// delete that leaves the blocks to the cluster's collection, in one commit.
// storage-erase deletes it and the claim. A claim the uploader released (a
// delete for everyone, a "Free up space", a vanish) was queued in the commit that
// released it, as a privacy delete; the run queues again any released claim
// whose erase was lost. No event: no device is told (a download answered 404
// marks the file released on the device). It makes no storage call.
//
// WHAT WAS HERE AND IS NOT (migration 0212). Two passes read the rows of
// `message_attachments` — tier retention (FREE 30d, PREMIUM 90d, VIP 180d) and
// the lost owner — and both exempted every ARCHIVE conversation: a
// public group's attachments are part of a history every member is promised
// permanently, so the server never reclaims them for their sender. With the
// private groups gone from the server, an archive is the only kind of
// conversation it holds, and both passes had no row left to read. The files of
// a private group's messages are claims now, released here like a DM's.
//
// EVERY ERASE MARK HAS A JOB (oramahost/rearm.go). The run first owes again
// the job of any clearing, vanish or avatar release whose job was lost, from
// what the server marked and nothing a request names. Reads and inserts only.
package main

import (
	oh "anchat/serverless/oramahost"
)

// expiredClaimsSQL: claims not released whose expiry has passed. Arg: now (a
// unix minute).
const expiredClaimsSQL = `SELECT file_id FROM file_claims WHERE released_min IS NULL AND expires_min <= ?`

// releaseExpiredSQL releases the claims past their expiry. Args: the minute
// twice (released at, and now).
const releaseExpiredSQL = `UPDATE file_claims SET released_min = ? WHERE released_min IS NULL AND expires_min <= ?`

// releasedClaimsSQL: every claim released whose file is still to be erased
// (storage-erase deletes the claim with its file).
const releasedClaimsSQL = `SELECT file_id FROM file_claims WHERE released_min IS NOT NULL`

// passOps is the run's one commit at the minute `nowMin`.
func passOps(nowMin int64) []oh.DBOp {
	return []oh.DBOp{
		oh.QueueErasuresOp(false, expiredClaimsSQL, nowMin),
		oh.Exec(releaseExpiredSQL, nowMin, nowMin),
		oh.QueueMissingOp(true, releasedClaimsSQL),
	}
}

func main() {
	run := oh.StartPrune("prune-attachments")
	nowMin := oh.NowMinute()
	// First, before anything else: every erase mark the server wrote has its
	// job owed (oh.RearmErasures). A failure is said at the end: the claims'
	// own erase must not wait on it.
	clearings, releases, rearmErr := oh.RearmErasures(run)
	// Expired claims are queued as routine deletes, then released; then any
	// released claim whose erase was lost is queued again, only where it is
	// missing: a file queued already, the expired ones among them, keeps its
	// kind.
	res, err := oh.DBTransaction(passOps(nowMin))
	if err != nil {
		oh.AckDBError("prune-attachments: releasing the expired claims failed", err)
		return
	}
	oh.KickErase()
	if rearmErr != nil {
		oh.AckDBError("prune-attachments: owing the lost erase jobs again failed", rearmErr)
		return
	}
	oh.AckOk(map[string]interface{}{
		"expired":           res.At(1).RowsAffected,
		"queued":            res.At(0).RowsAffected + res.At(2).RowsAffected,
		"rearmed_clearings": clearings,
		"rearmed_releases":  releases,
	})
}
