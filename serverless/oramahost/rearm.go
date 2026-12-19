package oramahost

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// EVERY ERASE MARK HAS A JOB.
//
// A file the server marked to be erased is released and queued for erasure by
// a job (jobs.go), owed in the same commit as the mark: a clearing's or a vanish's rows
// (message_attachments.clearing_key, set only by storage.clear-attachments
// for the caller's own rows and by account.vanish for the account's), and an
// avatar its owner claimed and no longer shows (avatar_files). A job that was
// lost — given up by an older sweep after a long storage outage, or any row
// lost since — would leave the file stored for good while the person believes
// it gone. RearmErasures owes the job again for each mark that has none.
//
// It reads only what the server itself wrote and takes no input: no request
// names a key, an owner or a file. It owes the same jobs the marks owed, which
// decide what is erased from the rows as they stand when they run — only the
// rows that carry that clearing's key, only the files that owner claimed and
// shows no more, and never a file another row, claim or owner still holds.
// So it can only finish an erase the server already decided, never widen one.
// Every insert checks again, in its own statement, that the mark still stands
// and that no job for it is owed; a second run, or two at once, owe one job.

// rearmPerRun bounds the marks of each kind one run owes a job again for.
const rearmPerRun = 20

// rearmedPart is the part a clearing's job is owed again under: apart from any
// part its own change owed it under ("" for a clearing, "member-of" for a
// vanish). The insert's guard refuses while any clearing job is owed under the
// key, so the two never stand together.
const rearmedPart = "rearmed"

// rearmAvatarKeyPrefix names the change an avatar release is owed again under,
// with a digest of the owner (rearmReleaseKey): the sweep says a change's key
// when it fails, and no account or group id goes into a log.
const rearmAvatarKeyPrefix = "rearm:"

// orphanClearingsSQL: the clearings with a row still marked and no clearing
// job owed. Args: the limit.
const orphanClearingsSQL = `SELECT DISTINCT ma.clearing_key AS k FROM message_attachments ma
	 WHERE ma.clearing_key IS NOT NULL
	   AND NOT EXISTS (SELECT 1 FROM fanout_owed o WHERE o.change_key = ma.clearing_key
	                   AND o.kind = 'job' AND o.event_type = '` + JobClearAttachments + `')
	 ORDER BY ma.clearing_key LIMIT ?`

// clearingMarkedSQL guards the insert of a clearing's job: a row still carries
// the key, and no clearing job is owed under it. Args: the key, twice.
const clearingMarkedSQL = `EXISTS (SELECT 1 FROM message_attachments WHERE clearing_key = ?)
	 AND NOT EXISTS (SELECT 1 FROM fanout_owed WHERE change_key = ? AND kind = 'job'
	                 AND event_type = '` + JobClearAttachments + `')`

// releaseBaseSQL is the owner an avatar claim's release job is owed for: the
// claim's own owner, or for a claim released to `release:<owner>`
// (AvatarReleaseOwner), that owner.
const releaseBaseSQL = `CASE WHEN a.owner LIKE 'release:%' THEN substr(a.owner, 9) ELSE a.owner END`

// orphanReleasesSQL: the owners with a claim they no longer show and no
// release job owed. A `user:` claim is what the account shows (ownerShowsSQL),
// so only a released claim or a group's unshown one is read. Args: the limit.
var orphanReleasesSQL = `SELECT DISTINCT ` + releaseBaseSQL + ` AS owner FROM avatar_files a
	 WHERE NOT ` + ownerShowsSQL(`a.cid`, `a.owner`) + `
	   AND NOT EXISTS (SELECT 1 FROM fanout_owed o WHERE o.kind = 'job'
	                   AND o.event_type = '` + JobUnpinSuperseded + `'
	                   AND o.part = ` + releaseBaseSQL + `)
	 ORDER BY 1 LIMIT ?`

// releaseOwedSQL guards the insert of an owner's release job: the owner still
// holds a claim it does not show (the job's own read, replacedAvatarsQuery),
// and no release job is owed for it. Args: the owner, its release owner, the
// owner.
var releaseOwedSQL = `EXISTS (SELECT 1 FROM avatar_files a
	                 WHERE a.owner IN (?, ?) AND NOT ` + ownerShowsSQL(`a.cid`, `a.owner`) + `)
	 AND NOT EXISTS (SELECT 1 FROM fanout_owed WHERE kind = 'job'
	                 AND event_type = '` + JobUnpinSuperseded + `' AND part = ?)`

// RearmErasures owes again the job of every erase mark that has none, at most
// rearmPerRun of each kind, and says how many it owed. It makes no storage
// call: the sweep runs the jobs. An error is a read or a commit that failed;
// what it owed before that stands.
func RearmErasures(run *PruneRun) (clearings, releases int, err error) {
	clearings, err = rearmClearings(run)
	if err != nil {
		return clearings, 0, err
	}
	releases, err = rearmReleases(run)
	if clearings+releases > 0 {
		// A job was lost: said loudly, counts only — no key, no owner.
		LogError(fmt.Sprintf("erase marks with no job: owed again %d clearing job(s), %d avatar release job(s)", clearings, releases))
	}
	return clearings, releases, err
}

func rearmClearings(run *PruneRun) (int, error) {
	if run.TakeBatch() != "" {
		return 0, nil
	}
	var keys []struct {
		K string `json:"k"`
	}
	if err := DBQueryV2(orphanClearingsSQL, []interface{}{rearmPerRun}, &keys); err != nil {
		return 0, fmt.Errorf("could not read the clearings with no job: %w", err)
	}
	if len(keys) == 0 {
		return 0, nil
	}
	ops := make([]DBOp, 0, len(keys))
	for _, k := range keys {
		ops = append(ops, rearmClearingOps(k.K)...)
	}
	return rearmCommit(ops, "clearing")
}

// rearmClearingOps owes the clearing `key`'s job again, where its mark still
// stands and no job is owed. The job carries no data: it releases the rows that
// carry the key and queues their files, and queues no claim (queueClearedClaims
// reads none; prune-attachments queues every released claim).
func rearmClearingOps(key string) []DBOp {
	return oweToOps(key, "", Copy{Kind: CopyJob, EventType: JobClearAttachments, Part: rearmedPart},
		[]string{JobTopic}, Cond{SQL: clearingMarkedSQL, Args: []interface{}{key, key}})
}

func rearmReleases(run *PruneRun) (int, error) {
	if run.TakeBatch() != "" {
		return 0, nil
	}
	var owners []struct {
		Owner string `json:"owner"`
	}
	if err := DBQueryV2(orphanReleasesSQL, []interface{}{rearmPerRun}, &owners); err != nil {
		return 0, fmt.Errorf("could not read the avatar releases with no job: %w", err)
	}
	if len(owners) == 0 {
		return 0, nil
	}
	ops := make([]DBOp, 0, len(owners))
	for _, o := range owners {
		ops = append(ops, rearmReleaseOps(o.Owner)...)
	}
	return rearmCommit(ops, "avatar release")
}

// rearmReleaseOps owes `owner`'s release job again, where the owner still holds
// a claim it does not show and no release job is owed for it.
func rearmReleaseOps(owner string) []DBOp {
	return oweToOps(rearmReleaseKey(owner), "", releaseJob(owner), []string{JobTopic},
		Cond{SQL: releaseOwedSQL, Args: []interface{}{owner, AvatarReleaseOwner(owner), owner}})
}

// rearmReleaseKey is the change key `owner`'s release is owed again under.
func rearmReleaseKey(owner string) string {
	sum := sha256.Sum256([]byte(owner))
	return rearmAvatarKeyPrefix + hex.EncodeToString(sum[:])
}

// rearmCommit runs the inserts in one commit and counts the jobs owed.
func rearmCommit(ops []DBOp, what string) (int, error) {
	res, err := DBTransaction(ops)
	if err != nil {
		return 0, fmt.Errorf("could not owe the %s jobs again: %w", what, err)
	}
	n := 0
	for _, r := range res.Results {
		n += int(r.RowsAffected)
	}
	return n, nil
}
