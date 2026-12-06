// prune-attachments — cron-trigger reclaim of the files a DM carried, held as
// claims (`file_claims`, migration 0205; oramahost/fileclaims.go).
//
// A file is a claim: no message row names it, its uploader claimed it. The pass
// reclaims every claim that is due — past its expiry (the uploader's tier
// retention from the claim, a routine unpin), or released (the uploader's delete
// for everyone, or its vanish: an immediate unpin, a privacy delete) — its
// object (a file, or a thumbnail claimed as its own object), then the claim
// row, deleted. No event: no device is
// told (a download answered 404 marks the file released on the device). A claim
// that cannot be reclaimed now is kept, said, and tried next run.
//
// WHAT WAS HERE AND IS NOT (migration 0212). Two passes read the rows of
// `message_attachments` — tier retention (FREE 30d, PREMIUM 90d, VIP 180d) and
// the lost owner — and both exempted every ARCHIVE conversation: a
// public group's attachments are part of a history every member is promised
// permanently, so the server never reclaims them for their sender. With the
// private groups gone from the server, an archive is the only kind of
// conversation it holds, and both passes had no row left to read. The files of
// a private group's messages are claims now, reclaimed here like a DM's.
//
// BOUNDED BY ITS RUN (oramahost/prune.go). Each claim is an HTTP delete of its
// stored file (oh.DeleteStoredFile, migration 0309)
// and a commit; a storage call starts only if it ends, at its worst case,
// before the run's end; each page read counts against the run's cap. A run that
// stops leaves the rest to the next, a page later.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

// rowPageSize is how many claims one read returns: a claim costs up to two
// storage calls, so a page is more than a run usually reclaims.
const rowPageSize = 25

// pruner is one run: its bound and what it did.
type pruner struct {
	run *oh.PruneRun
	// released counts rows released by this run, kept counts rows left
	// pinned to be tried next run (a failure said in the log).
	released, kept int64
}

// stopped is a pass stopped before it drained: why, and for an error, what.
type stopped struct {
	why oh.PruneStop
	err error
}

func budget() *stopped { return &stopped{why: oh.PruneBudget} }

func failed(err error) *stopped { return &stopped{why: oh.PruneError, err: err} }

// page counts one read against the run's cap; nil while the run has room.
func (p *pruner) page() *stopped {
	if why := p.run.TakeBatch(); why != "" {
		return &stopped{why: why}
	}
	return nil
}

// result is a pass as the run reports it: the rows it released, and why it
// stopped.
func (p *pruner) result(name string, before int64, s *stopped) oh.PruneResult {
	res := oh.PruneResult{Name: name, Rows: p.released - before, Stop: oh.PruneDrained}
	if s != nil {
		res.Stop, res.Err = s.why, s.err
	}
	p.run.LogPass(res)
	return res
}

// dueClaimsSQL: the DM file claims due — released, or past their expiry —
// after the keyset `?` (a file id), `LIMIT ?` of them. Args: now (a unix
// minute), the keyset ("" first), the page size.
const dueClaimsSQL = `SELECT file_id, attachment_id, released_min FROM file_claims
		 WHERE (released_min IS NOT NULL OR expires_min <= ?) AND file_id > ?
		 ORDER BY file_id
		 LIMIT ?`

// deleteClaimSQL ends a reclaimed claim. Args: the file id, the attachment.
const deleteClaimSQL = `DELETE FROM file_claims WHERE file_id = ? AND attachment_id = ?`

type claim struct {
	FileID       string `json:"file_id"`
	AttachmentID string `json:"attachment_id"`
	ReleasedMin  *int64 `json:"released_min"`
}

// claimsPass reclaims the file claims that are due, a page at a time.
func (p *pruner) claimsPass(nowMs int64) *stopped {
	after := ""
	for {
		if s := p.page(); s != nil {
			return s
		}
		var rows []claim
		if err := oh.DBQueryV2(dueClaimsSQL, []interface{}{nowMs / 60000, after, rowPageSize}, &rows); err != nil {
			return failed(fmt.Errorf("could not read the claims due: %w", err))
		}
		for _, c := range rows {
			if s := p.reclaim(c); s != nil {
				return s
			}
		}
		if len(rows) < rowPageSize {
			return nil
		}
		after = rows[len(rows)-1].FileID
	}
}

// reclaim deletes one claim's stored file — evicted at once for a released
// one — and
// deletes the claim. A thumbnail is a claim of its own: nothing on a claim
// names another object. A storage call starts only if it ends before the
// run's end; a claim that cannot be reclaimed now is kept and tried next
// run.
func (p *pruner) reclaim(c claim) *stopped {
	immediate := c.ReleasedMin != nil
	ok, stop := p.deleteClaimed(c, immediate)
	if stop != nil || !ok {
		return stop
	}
	if _, err := oh.DBExecuteV2(deleteClaimSQL, []interface{}{c.FileID, c.AttachmentID}); err != nil {
		// Deleted, the claim still standing: the next run deletes again
		// (the gateway's "no such file" is gone, oh.StoredFileGoneAnswer) and ends it. Said.
		oh.LogError("prune-attachments: claim att=" + c.AttachmentID + " file deleted, claim not ended (retry next run): " + err.Error())
		p.kept++
		return nil
	}
	p.released++
	return nil
}

// deleteClaimed deletes a claim's stored file: ok=false when the claim must
// stay and be tried next run. A file held elsewhere is kept (ok).
func (p *pruner) deleteClaimed(c claim, immediate bool) (bool, *stopped) {
	inUse, ok := oh.FileInUseElsewhere(c.FileID, c.AttachmentID)
	if !ok {
		oh.LogError("prune-attachments: could not tell whether claim att=" + c.AttachmentID + "'s file is in use (kept, retry next run)")
		p.kept++
		return false, nil
	}
	if inUse {
		return true, nil
	}
	if !p.run.StorageCallFits() {
		return false, budget()
	}
	if err := oh.DeleteStoredFile(c.FileID, immediate); err != nil {
		oh.LogError(fmt.Sprintf("prune-attachments: delete_failed claim att=%s file=%s err=%q (kept, retry next run)",
			c.AttachmentID, c.FileID, err.Error()))
		p.kept++
		return false, nil
	}
	return true, nil
}

func main() {
	p := &pruner{run: oh.StartPrune("prune-attachments")}
	nowMs := oh.NowMillis()

	claimsRes := p.result("claims", 0, p.claimsPass(nowMs))

	if claimsRes.Err != nil {
		oh.AckDBError("prune-attachments: pass "+claimsRes.Name+" failed", claimsRes.Err)
		return
	}
	oh.AckOk(map[string]interface{}{
		"claims": claimsRes.Answer(),
		"kept":   p.kept,
	})
}
