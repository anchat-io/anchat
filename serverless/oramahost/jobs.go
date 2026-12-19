package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
)

// WORK A COMMITTED CHANGE OWES OUTSIDE THE DATABASE.
//
// Some changes owe work no commit can hold — an unpin on the storage network
// is an HTTP call. The change's own commit records the job (an owed row of
// kind 'job', named by its event_type) beside everything else it writes, and
// the job is run after it: by the change, by any later run of the request, by
// fanout-sweep — until it succeeds, when its row is deleted. So a job is run
// at least once and may run again: every job here is safe to repeat, working
// only on what its change marked and still needs doing.
//
// A job runs only where there is time for it — fanout-sweep, with a deadline
// (owed.go, "where an owed job runs") — and records every file it released
// the moment the storage network confirmed it, so a run that stops at its
// deadline, or is killed, loses at most the one call in flight.

// CopyJob is a job a change owes (Copy.Kind).
const CopyJob = "job"

// JobClearAttachments releases the attachments a change marked
// (message_attachments.clearing_key, migration 0126) — a vanish's, or a
// clearing marked before "Free up space" released its rows in its own commit —
// recording them released (`unpinned_at`), keeping their rows, announcing each,
// and queueing their files for erasure; then queues the file claims the change
// released, named in its data (queueClearedClaims). It makes no storage call:
// storage-erase erases the queue (erasures.go).
const JobClearAttachments = "storage.clear-attachments"

// JobTopic is the topic column an owed job is recorded under: it has none.
const JobTopic = "job"

// JobUnpinSuperseded unpins an avatar blob a write replaced — once
// nothing references it any more.
const JobUnpinSuperseded = "storage.unpin-superseded"

// runJob runs the job `name` owed under `changeKey`, with its `data`, starting
// no storage call that would end after `deadlineMs`. An error leaves it owed;
// errMoreOwed is a stop at the deadline, not a failure.
func runJob(changeKey, name, data string, deadlineMs int64) error {
	switch name {
	case JobClearAttachments:
		// No storage call: the marked rows are released and announced and their
		// files queued for erasure (erasures.go), then the claims the change
		// released are queued; storage-erase deletes them all.
		if err := releaseMarkedAttachments(changeKey); err != nil {
			return err
		}
		if err := queueClearedClaims(data); err != nil {
			return err
		}
		KickErase()
		return nil
	case JobUnpinSuperseded:
		var d struct {
			Owner string `json:"owner"`
		}
		if err := json.Unmarshal([]byte(data), &d); err != nil || d.Owner == "" {
			return fmt.Errorf("an unpin job with no owner: %q", data)
		}
		return releaseReplacedAvatars(d.Owner, deadlineMs)
	}
	return fmt.Errorf("unknown job %q", name)
}

// OweUnpinSuperseded is the job a write that changed `owner`'s avatar from
// `oldURL` to `newURL` owes, for Write.Owe: nothing when the avatar did not
// change. Owed in the write's commit and written only where it applies, so a
// refused or failed write unpins nothing, and a run that stops after the
// commit leaves it owed, never forgotten.
//
// It names the owner, never the file: when it runs it releases every file the
// owner claimed and no longer shows (releaseReplacedAvatars). A file read as
// "the one replaced" before the commit is not what two changes made at once
// replace — X to Y on one device, X to Z on another: both read X, and Y, which
// neither replaced as read, would stay pinned for good.
// What the owner claimed and what it shows, read when the job runs, is.
func (w ClientWrite) OweUnpinSuperseded(oldURL, newURL, owner string) []DBOp {
	if oldURL == newURL {
		return nil
	}
	return w.OweRelease(owner)
}

// OweRelease is the release job of `owner` for Write.Owe, unconditionally: a
// change that ends what the owner shows (a group deleted) owes it
// whatever the avatar columns read before the commit — an avatar set between
// that read and the commit is released too, because the job reads what the
// owner claims and shows only when it runs.
func (w ClientWrite) OweRelease(owner string) []DBOp {
	return w.OweTo("", releaseJob(owner), []string{JobTopic})
}

// releaseJob is the copy that records the release of `owner`'s avatar files.
// One definition for every route that owes it: a write (OweRelease) and a
// vanish's group change (GroupChange.Commit) must owe the same job.
func releaseJob(owner string) Copy {
	return Copy{Kind: CopyJob, EventType: JobUnpinSuperseded, Part: owner,
		Data: map[string]interface{}{"owner": owner}}
}

// releaseAvatarsPerRun is the page of an owner's replaced files one read
// returns. An owner holds a file or two; the page is for the one that does not.
// The run's work is bounded by its deadline, not by this.
const releaseAvatarsPerRun = 20

// releaseReplacedAvatars releases each file `owner` claimed and no longer
// shows (unpinSuperseded), a page a read, while the deadline leaves room for a
// storage call before each; errMoreOwed when the deadline stops it, or while
// more than a page remains.
func releaseReplacedAvatars(owner string, deadlineMs int64) error {
	var stale []struct {
		CID   string `json:"cid"`
		Owner string `json:"owner"`
	}
	q := replacedAvatarsQuery(owner, releaseAvatarsPerRun+1)
	if err := DBQueryV2(q.SQL, q.Args, &stale); err != nil {
		return fmt.Errorf("could not read %s's replaced avatars: %w", owner, err)
	}
	more := len(stale) > releaseAvatarsPerRun
	if more {
		stale = stale[:releaseAvatarsPerRun]
	}
	for _, f := range stale {
		// Judged before every file, whether or not it turns out to need a call:
		// a stop costs only the wait for the next sweep.
		if !storageCallFits(deadlineMs) {
			return errMoreOwed
		}
		if err := unpinSuperseded(f.CID, f.Owner); err != nil {
			if errors.Is(err, ErrStorageCallsSpent) {
				return errMoreOwed
			}
			return err
		}
	}
	if more {
		return errMoreOwed
	}
	return nil
}

// replacedAvatarsQuery reads the files `owner` claimed and no longer shows: the
// owner's own claims that it does not show (a group's), and the claims
// released to it (AvatarReleaseOwner — a user's superseded or vanished avatar), with the owner each row is under.
func replacedAvatarsQuery(owner string, limit int) DBOp {
	return Query(`SELECT a.cid, a.owner FROM avatar_files a
		 WHERE a.owner IN (?, ?) AND NOT `+ownerShowsSQL(`a.cid`, `a.owner`)+`
		 ORDER BY a.cid, a.owner LIMIT ?`, owner, AvatarReleaseOwner(owner), limit)
}

// unpinSuperseded releases the avatar file `cid` that `owner` replaced,
// reading again, as it runs, what the owner claims and shows:
//
//   - only a file `owner` claimed (avatar_files): a profile or a group
//     that once named a file it never owned releases nothing — not another
//     account's attachment, not a public image others use;
//   - nothing while `owner` shows it again (a later write set it back);
//   - the file stays pinned while it is in use elsewhere — another owner
//     showing it (a group's public image) or an attachment — and `owner`'s
//     claim goes;
//   - else the file is unpinned, then the claim goes.
//
// immediate=false: replacing an avatar is not a privacy delete, and Orama
// names avatar rotation as the case NOT to evict cluster-wide for;
// the scheduled sweep reclaims it. A claim is deleted only while its owner
// does not show the file, in the one statement.
func unpinSuperseded(cid, owner string) error {
	var state []struct {
		Owned int `json:"owned"`
		Shows int `json:"shows"`
		Used  int `json:"used"`
	}
	q := unpinStateQuery(cid, owner)
	if err := DBQueryV2(q.SQL, q.Args, &state); err != nil || len(state) != 1 {
		return fmt.Errorf("could not tell whether %s is %s's and still in use: %v", cid, owner, err)
	}
	st := state[0]
	if st.Owned == 0 {
		LogInfo("unpin-superseded: " + cid + " was never " + owner + "'s; nothing to release")
		return nil
	}
	if st.Shows == 1 {
		return nil
	}
	if st.Used == 0 {
		if err := UnpinCID(cid, false); err != nil {
			return err
		}
	}
	// The file is released (or another holds it), and so is this owner's
	// claim. A claim that could not be deleted is said: the job runs again,
	// and a second unpin of the same file is nothing.
	drop := dropClaimOp(cid, owner)
	if _, err := DBExecuteV2(drop.SQL, drop.Args); err != nil {
		return fmt.Errorf("released %s, but %s's avatar claim stayed: %w", cid, owner, err)
	}
	return nil
}

// unpinStateQuery reads, for `owner`'s replaced avatar file `cid`: whether
// `owner` claimed it, whether it shows it again, and whether another owner
// still shows it. No attachment can hold it (held by shape since
// migration 0309): an attachment is a stored file id, never a
// content id.
func unpinStateQuery(cid, owner string) DBOp {
	return Query(
		`SELECT EXISTS (SELECT 1 FROM avatar_files a WHERE a.cid = k.cid AND a.owner = k.owner) AS owned,
		        `+ownerShowsSQL(`k.cid`, `k.owner`)+` AS shows,
		        `+avatarInUseSQL(`k.cid`)+` AS used
		 FROM (SELECT ? AS cid, ? AS owner) k`,
		cid, owner,
	)
}

// dropClaimOp deletes `owner`'s claim of `cid` while `owner` does not show it,
// in the one statement: an owner who set it again keeps it.
func dropClaimOp(cid, owner string) DBOp {
	return Exec(`DELETE FROM avatar_files WHERE cid = ? AND owner = ?
		  AND NOT `+ownerShowsSQL(`avatar_files.cid`, `avatar_files.owner`), cid, owner)
}

// ownerShowsSQL: the owner `ownerExpr` shows the file `cidExpr` as its avatar
// now. A USER'S CLAIM IS WHAT IT SHOWS: the profile is a ciphertext
// the server cannot read, so no column names the picture; an account's avatar is
// the file it holds a claim on (avatar_files, owner `user:<id>`), and a file it
// replaced or left behind is moved to the release owner (AvatarReleaseOwner)
// in the commit that replaced it, which shows nothing. A group's avatar or
// public avatar is shown by its conversation, and a deleted group (deleted_at,
// set by ConversationDeleteOps) shows nothing: its row keeps the columns, but
// no one sees them, and a file it "showed" would never be released.
func ownerShowsSQL(cidExpr, ownerExpr string) string {
	return `(EXISTS (SELECT 1 FROM avatar_files s
	                 WHERE s.cid = ` + cidExpr + ` AND s.owner = ` + ownerExpr + `
	                   AND s.owner LIKE 'user:%')
	      OR EXISTS (SELECT 1 FROM conversations c
	                 WHERE 'conversation:' || c.conversation_id = ` + ownerExpr + `
	                   AND c.deleted_at IS NULL
	                   AND (c.avatar_url IN (` + cidExpr + `, 'ipfs://' || ` + cidExpr + `)
	                        OR c.public_avatar_cid = ` + cidExpr + `)))`
}

// fileInUseSQL: something other than the attachment rows the condition `self`
// names still holds the stored file `fileExpr` — another attachment row still
// pinned, as its file or its thumbnail (a client names the files of the row it
// registers), or a file claim not released (`file_claims`, a DM's or a private
// group's file) other than the ones `claimSelf` names (on the alias
// `fc`; "0" for none). A file in use elsewhere is never deleted by one of them. A claim holds it whoever's
// it is: a member who received Alice's file in a DM named it in
// a message of a public group of their own and cleared it, and Alice's file was
// deleted under her standing claim. No avatar can hold it (migration 0309: an
// avatar is a content id). Its args are the conditions', in that order.
func fileInUseSQL(fileExpr, self, claimSelf string) string {
	return `(EXISTS (SELECT 1 FROM message_attachments o
	                 WHERE (o.file_id = ` + fileExpr + ` OR o.thumbnail_file_id = ` + fileExpr + `)
	                   AND o.unpinned_at IS NULL AND NOT (` + self + `))
	      OR ` + FileClaimHoldsSQL(fileExpr, claimSelf) + `)`
}

// FileClaimHoldsSQL: a file claim not released holds the stored file
// `fileExpr` — any but those `claimSelf` names (on the alias `fc`; "0" for
// none). A thumbnail is claimed as an object of its own (migration 0246), so
// one column says it. Released claims are being let go and hold nothing.
func FileClaimHoldsSQL(fileExpr, claimSelf string) string {
	return `EXISTS (SELECT 1 FROM file_claims fc
	                WHERE fc.file_id = ` + fileExpr + `
	                  AND fc.released_min IS NULL AND NOT (` + claimSelf + `))`
}

// avatarInUseSQL: the file `cidExpr` is an avatar its owner still shows — it
// is claimed (avatar_files) and its owner shows it: a user's claim
// stands for as long as the account shows the file (ownerShowsSQL), and a
// deleted group's column names nothing. A profile or a group naming
// a file it does not own keeps nothing pinned: an NFT's public image, or
// another account's file named to hold it. A file moved to the release owner is
// being let go, so it holds nothing.
func avatarInUseSQL(cidExpr string) string {
	return `EXISTS (SELECT 1 FROM avatar_files a
	                WHERE a.cid = ` + cidExpr + `
	                  AND (a.owner LIKE 'user:%'
	                       OR EXISTS (SELECT 1 FROM conversations c
	                                  WHERE a.owner = 'conversation:' || c.conversation_id
	                                    AND c.deleted_at IS NULL
	                                    AND (c.avatar_url IN (a.cid, 'ipfs://' || a.cid)
	                                         OR c.public_avatar_cid = a.cid))))`
}

// FileInUseElsewhere: whether anything but the attachment `attachmentID` — its
// row, or its own file claim — holds the stored file `fileID` (fileInUseSQL).
// ok=false when it could not be read — "could not tell", never "free".
func FileInUseElsewhere(fileID, attachmentID string) (inUse bool, ok bool) {
	var rows []struct {
		N int `json:"n"`
	}
	if err := DBQueryV2(`SELECT `+fileInUseSQL(`?`, `o.attachment_id = ?`, `fc.attachment_id = ?`)+` AS n`,
		[]interface{}{fileID, fileID, attachmentID, fileID, attachmentID}, &rows); err != nil || len(rows) != 1 {
		return false, false
	}
	return rows[0].N == 1, true
}

// freeableSQL: the row is there and still marked by this clearing. Two args:
// the attachment id and the clearing's key. The row is recorded released and
// its mark cleared in the same commit, so the condition holds exactly once.
const freeableSQL = `EXISTS (SELECT 1 FROM message_attachments
	WHERE attachment_id = ? AND clearing_key = ?)`

// clearReleaseChunk bounds one release commit: each row costs six statements
// (its files queued, seq seed + bump, its event, its seq read, its release).
const clearReleaseChunk = 10

// releaseMarkedAttachments keeps and records released each row `changeKey`
// marked, clearing its mark, announcing `attachment.freed` for a row that had a
// file, and queueing its file and thumbnail for erasure, in the commit that
// releases it: every device marks its row released (a device holding the file
// keeps showing it, and the cache cleanup keeps it), and one offline past the
// events' 7 days learns of it from the catch-up pages' `unpinned_attachments`.
func releaseMarkedAttachments(changeKey string) error {
	var releasable []struct {
		AttachmentID   string  `json:"attachment_id"`
		FileID         *string `json:"file_id"`
		MessageID      string  `json:"message_id"`
		ConversationID string  `json:"conversation_id"`
	}
	if err := DBQueryV2(
		`SELECT ma.attachment_id, ma.file_id, ma.message_id, m.conversation_id
		 FROM message_attachments ma JOIN messages m ON m.message_id = ma.message_id
		 WHERE ma.clearing_key = ?`,
		[]interface{}{changeKey}, &releasable,
	); err != nil {
		return fmt.Errorf("could not read the attachments to release: %w", err)
	}
	for start := 0; start < len(releasable); start += clearReleaseChunk {
		end := start + clearReleaseChunk
		if end > len(releasable) {
			end = len(releasable)
		}
		type freedWake struct {
			topic            string
			ids              map[string]string
			eventAt, fetchAt int
		}
		var ops []DBOp
		var wakes []freedWake
		for _, r := range releasable[start:end] {
			// Announced for a row that was pinned — its file was on the
			// network — and only while the row is still marked by this
			// clearing, so two runs racing do not both announce it.
			if r.FileID != nil && r.ConversationID != "" {
				topic := "conversation/" + r.ConversationID
				ids := map[string]string{
					"attachment_id": r.AttachmentID, "message_id": r.MessageID, "conversation_id": r.ConversationID,
				}
				data, _ := json.Marshal(ids)
				// Announced exactly when the release below applies: the same
				// condition, read before it.
				ops = append(ops, SeqAllocWhereOps(topic, Cond{freeableSQL, []interface{}{r.AttachmentID, changeKey}})...)
				wk := freedWake{topic: topic, ids: ids, eventAt: len(ops)}
				ops = append(ops, Exec(
					`INSERT INTO events (topic, seq, type, data, server_timestamp)
					 SELECT ?, `+SeqRefSQL()+`, 'attachment.freed', ?, (unixepoch('now') * 1000)
					 WHERE `+freeableSQL,
					topic, topic, string(data), r.AttachmentID, changeKey,
				))
				wk.fetchAt = len(ops)
				ops = append(ops, SeqFetchOp(topic))
				wakes = append(wakes, wk)
			}
			// Its file and thumbnail queued while the row still carries the
			// mark, in the commit that releases it.
			ops = append(ops, QueueClearedOp(
				`SELECT file_id FROM message_attachments WHERE attachment_id = ? AND clearing_key = ?
				 UNION SELECT thumbnail_file_id AS file_id FROM message_attachments WHERE attachment_id = ? AND clearing_key = ?`,
				r.AttachmentID, changeKey, r.AttachmentID, changeKey))
			// The row stays, recorded released (the first time recorded is
			// kept), so it stops counting as stored space. The mark is cleared
			// in the same statement: a later run, or a later clearing, never
			// reads it as owed again.
			ops = append(ops, Exec(
				`UPDATE message_attachments
				 SET unpinned_at = COALESCE(unpinned_at, (unixepoch('now') * 1000)), clearing_key = NULL
				 WHERE attachment_id = ? AND clearing_key = ?`,
				r.AttachmentID, changeKey,
			))
		}
		result, err := DBTransaction(ops)
		if err != nil {
			return fmt.Errorf("releasing freed attachments failed: %w", err)
		}
		for _, wk := range wakes {
			if result.At(wk.eventAt).RowsAffected != 1 {
				continue // another run released it first
			}
			// The wake's seq is read after the commit, and may be a later
			// event's: it only makes readers fetch, and they find this one.
			if seq := ExtractSeq(result.At(wk.fetchAt)); seq != 0 {
				PublishWake(wk.topic, "attachment.freed", seq, wk.ids)
			}
		}
	}
	return nil
}
