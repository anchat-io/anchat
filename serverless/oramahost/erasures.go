package oramahost

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
)

// ONE QUEUE ERASES EVERY STORED FILE A RELEASE LET GO (migration 0368).
//
// A release is recorded in its own commit, and from that commit the file is
// the user's no longer: the quota drops, no fetch capability is minted for it,
// every device is told. Erasing it from the storage network is a storage call
// that takes seconds and sometimes hangs, so it is never made in that commit,
// and never in the request: the same commit queues the file's id
// (`file_erasures`), and storage-erase deletes it.
//
// WHY A QUEUE AND NOT A JOB A CHANGE. A clearing used to delete its files in
// its own job, one after another, only from the minute's sweep, and recorded a
// file released only once its delete was confirmed: the user's space came back
// at the pace of the slowest call, a failure stopped every file behind it, and
// a run killed in a hung call backed the whole clearing off for up to an hour.
// Here each file is its own row: released at once, erased by whichever lane
// takes it, failing and waiting alone.
//
// LANES. storage-erase is started by the kick a release publishes (within a
// second of its commit) and by its own cron (a kick lost, a lane killed). A
// lane leases a batch of files — its token, a lease that ends with the lane,
// the attempt counted, in one statement — deletes the whole batch in one host
// call (storage_file_delete_many), and records every file's outcome in one
// commit right after it, so a lane killed in a call loses nothing but that
// call: its lease runs out with it and the files are tried again, behind the
// files not yet tried. A lane starts another while fewer than EraseLanes are
// at work and more files are due than one batch, and hands its work on before
// its time runs out. The queue holds only file ids: what started a lane says
// nothing about who released what.

// EraseKickTopic is the topic a release publishes to, to start storage-erase
// at once. No client publishes to it; a lost kick costs only the wait for the
// cron. Every kick carries a nonce of its own (eraseKickPayload): the platform
// drops a publish identical to one of the last 30 s, and a release must not
// wait for the cron because another came just before it.
const EraseKickTopic = "storage:erase"

// EraseFunction is the function that erases the queue.
const EraseFunction = "storage-erase"

// EraseBatch is how many files a lane deletes in one host call. The host claims
// them together and answers before the run's end, reporting a file it has not
// finished as still being deleted; a lane then takes another batch.
const EraseBatch = 16

// EraseLanes is how many lanes may be at work at once: a second, so one long
// call does not stop the queue; no more, since the gateway bounds the removals
// of a namespace and a third lane would only wait on it.
const EraseLanes = 2

// EraseRunCapMs is how long a lane runs: storage-erase's own timeout (its
// function.yaml), which a kick, the cron and FunctionInvokeAsync all give it.
// A storage call can block until close to that end, so the lease must reach it.
const EraseRunCapMs = 60 * 1000

// eraseLeaseMarginMs is added to a lane's own end for its lease: the database
// clock counts whole seconds and a run is not cut at the exact millisecond.
const eraseLeaseMarginMs = 2 * 1000

// eraseBatchFloorMs is the least time left for a lane to start another batch.
// The host answers a batch before the run's end, keeping back a fifth of the
// time left and at most 3 s; with this much left it keeps about 3 s (a little
// less, the lease and the claims coming first), the time to record the batch
// and hand on.
const eraseBatchFloorMs = 15 * 1000

// eraseAskAgainMs is when a privacy file still being deleted is asked again:
// the call that answers it is quick, and the file ends only on an answer that
// says it is gone.
const eraseAskAgainMs = 5 * 1000

// eraseKickPayload is a kick's whole payload: a nonce, naming nothing.
func eraseKickPayload(nonce string) map[string]interface{} {
	return map[string]interface{}{"k": nonce}
}

// NewEraseKickCopy is the copy a client write owes to start storage-erase after
// its commit (ClientWrite.OweTo with the topic EraseKickTopic): published once,
// by the request's own drain, with a random nonce that names nothing — never
// one drawn from the write, whose key may be a user's.
func NewEraseKickCopy() Copy {
	return Copy{Kind: CopyPublish, EventType: "storage.erase", Data: eraseKickPayload(newKickNonce())}
}

// newKickNonce is 8 random bytes in hex; empty only when the platform's random
// source fails, and then the kick is still published (the cron is the floor).
func newKickNonce() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(b[:])
}

// KickErase starts storage-erase now, for a commit that queued files outside a
// client write. A kick that is not delivered is caught by the cron.
func KickErase() {
	b, _ := json.Marshal(eraseKickPayload(newKickNonce()))
	PubSubPublish(EraseKickTopic, b)
}

// QueueErasuresOp queues for erasure every stored file id the query `from`
// selects (a column `file_id`; NULLs skipped), a privacy delete or not, in the
// commit that released them. A file queued already keeps its row and minute,
// and a privacy release of it makes it a privacy delete; a routine one never
// makes a privacy delete routine.
func QueueErasuresOp(privacy bool, from string, args ...interface{}) DBOp {
	return queueOp(privacy, false, from, args...)
}

// QueueClearedOp is QueueErasuresOp for the files a "Free up space" released:
// privacy deletes, marked `cleared`, the only ones the Storage card follows
// (storage.usage `releasing_bytes`). A file queued already is marked too.
func QueueClearedOp(from string, args ...interface{}) DBOp {
	return queueOp(true, true, from, args...)
}

// QueueMissingOp queues, as QueueErasuresOp, only the files the query selects
// that are not queued already, and changes nothing of a file queued: for a pass
// that queues again what was lost, which must not turn a routine delete
// (an expiry still waiting) into a privacy one.
func QueueMissingOp(privacy bool, from string, args ...interface{}) DBOp {
	return Exec(`INSERT INTO file_erasures (file_id, privacy, cleared, queued_min)
		 SELECT DISTINCT q.file_id, ?, 0, CAST(unixepoch('now') / 60 AS INTEGER)
		 FROM (`+from+`) q WHERE q.file_id IS NOT NULL
		 ON CONFLICT(file_id) DO NOTHING`,
		append([]interface{}{bit(privacy)}, args...)...)
}

func queueOp(privacy, cleared bool, from string, args ...interface{}) DBOp {
	return Exec(`INSERT INTO file_erasures (file_id, privacy, cleared, queued_min)
		 SELECT DISTINCT q.file_id, ?, ?, CAST(unixepoch('now') / 60 AS INTEGER)
		 FROM (`+from+`) q WHERE q.file_id IS NOT NULL
		 ON CONFLICT(file_id) DO UPDATE SET privacy = MAX(privacy, excluded.privacy),
		                                    cleared = MAX(cleared, excluded.cleared)`,
		append([]interface{}{bit(privacy), bit(cleared)}, args...)...)
}

func bit(b bool) int {
	if b {
		return 1
	}
	return 0
}

// QueueMarkedRowsOp queues the files and thumbnails of the attachment rows the
// clearing `key` marked (`clearing_key`), as files a "Free up space" released.
func QueueMarkedRowsOp(key string) DBOp {
	return QueueClearedOp(
		`SELECT file_id FROM message_attachments WHERE clearing_key = ?
		 UNION SELECT thumbnail_file_id AS file_id FROM message_attachments WHERE clearing_key = ?`,
		key, key)
}

// QueueReleasedClaimsOp queues the file of every claim of `userID` that is
// released, as a privacy delete: a release's own and any earlier one whose
// erase was lost.
func QueueReleasedClaimsOp(userID string) DBOp {
	return QueueErasuresOp(true,
		`SELECT file_id FROM file_claims WHERE user_id = ? AND released_min IS NOT NULL`, userID)
}

// QueueClearedClaimsOp queues the files of the claims a "Free up space" of
// `userID` released at `releasedMin` — those of its own commit, never a delete
// for everyone's released earlier, which keeps its first minute.
func QueueClearedClaimsOp(userID string, releasedMin int64) DBOp {
	return QueueClearedOp(
		`SELECT file_id FROM file_claims WHERE user_id = ? AND released_min = ?`, userID, releasedMin)
}

// erasure is a queued file a lane holds.
type erasure struct {
	FileID   string `json:"file_id"`
	Privacy  int    `json:"privacy"`
	Attempts int    `json:"attempts"`
}

// eraseNowSQL is the database's clock in milliseconds.
const eraseNowSQL = `(unixepoch('now') * 1000)`

// eraseDueSQL: a row due and held by no live lease.
const eraseDueSQL = `next_attempt_at <= ` + eraseNowSQL + ` AND lease_until <= ` + eraseNowSQL

// eraseLanesLiveSQL counts the lanes at work: the tokens of live leases, one a
// lane however many files its batch holds.
const eraseLanesLiveSQL = `(SELECT COUNT(DISTINCT lease_token) FROM file_erasures WHERE lease_until > ` + eraseNowSQL + `)`

// leaseBatchSQL takes up to EraseBatch files due and held by no live lease, of
// one kind — privacy deletes while any is due, as the host call carries one
// immediate flag — the files tried least first, then the oldest, and only while
// fewer than EraseLanes lanes are at work. The lease ends with the lane (its
// length is an argument), and the attempt is counted and the next try set as if
// it fails, in the same statement: a lane killed in a call that hangs leaves its
// files waiting their back-off. Args: the token, the lease's length in ms.
var leaseBatchSQL = `UPDATE file_erasures
	 SET lease_token = ?, lease_until = ` + eraseNowSQL + ` + ?,
	     attempts = attempts + 1,
	     next_attempt_at = ` + eraseNowSQL + ` + MIN(15000 * (1 << MIN(attempts, 8)), 3600000)
	 WHERE file_id IN (SELECT file_id FROM file_erasures
	                   WHERE ` + eraseDueSQL + `
	                     AND privacy = (SELECT MAX(privacy) FROM file_erasures WHERE ` + eraseDueSQL + `)
	                   ORDER BY attempts, queued_min, file_id LIMIT ` + strconv.Itoa(EraseBatch) + `)
	   AND ` + eraseLanesLiveSQL + ` < ` + strconv.Itoa(EraseLanes)

// heldOf: something not released still holds the stored file the column `col`
// names — an attachment row not released, as its file or its thumbnail, or a
// claim not released.
func heldOf(col string) string {
	return `(EXISTS (SELECT 1 FROM message_attachments o
	           WHERE (o.file_id = ` + col + ` OR o.thumbnail_file_id = ` + col + `) AND o.unpinned_at IS NULL)
	    OR EXISTS (SELECT 1 FROM file_claims fc WHERE fc.file_id = ` + col + ` AND fc.released_min IS NULL))`
}

// keptBatchOps end, before the call, the files of this lane's batch that a
// holder keeps — their queue rows and their released claims — read inside the
// statements that act on them: a holder's own release queues the file again.
// Args of each: the token.
func keptBatchOps(token string) []DBOp {
	return []DBOp{
		Exec(`DELETE FROM file_claims WHERE released_min IS NOT NULL AND file_id IN
		        (SELECT e.file_id FROM file_erasures e WHERE e.lease_token = ? AND `+heldOf("e.file_id")+`)`, token),
		Exec(`DELETE FROM file_erasures WHERE lease_token = ? AND `+heldOf("file_erasures.file_id"), token),
	}
}

// batchSQL reads the files this lane still holds after keptBatchOps.
const batchSQL = `SELECT file_id, privacy, attempts FROM file_erasures WHERE lease_token = ? ORDER BY file_id`

// recordBatchOps record a batch's outcomes in one commit, each under this
// lane's token: a lane whose lease ran out changes nothing. The files erased
// end with every released claim of them, which has nothing left to hold; the
// files still being deleted are asked again in eraseAskAgainMs; every other
// file the lane holds failed and is given back to wait the back-off its lease
// set. Ids are JSON arrays.
//
// The first op ends, of the files erased, those a release raised to a privacy
// delete while a routine call was out (`routine`): gone at the network without
// eviction asked, nothing can ask again, so they end and are counted apart
// (its rows affected); for a call that evicted it matches nothing.
func recordBatchOps(token string, erased, again []string, routine bool) []DBOp {
	er, _ := json.Marshal(nonNil(erased))
	ag, _ := json.Marshal(nonNil(again))
	return []DBOp{
		Exec(`DELETE FROM file_claims WHERE released_min IS NOT NULL
		        AND file_id IN (SELECT e.file_id FROM file_erasures e
		                        WHERE e.lease_token = ? AND e.file_id IN (SELECT value FROM json_each(?)))`, token, string(er)),
		Exec(`DELETE FROM file_erasures WHERE lease_token = ? AND privacy = 1 AND ? = 1
		        AND file_id IN (SELECT value FROM json_each(?))`, token, bit(routine), string(er)),
		Exec(`DELETE FROM file_erasures WHERE lease_token = ? AND file_id IN (SELECT value FROM json_each(?))`, token, string(er)),
		Exec(`UPDATE file_erasures SET lease_token = NULL, lease_until = 0,
		        attempts = MAX(attempts - 1, 0),
		        next_attempt_at = `+eraseNowSQL+` + `+strconv.Itoa(eraseAskAgainMs)+`
		      WHERE lease_token = ? AND file_id IN (SELECT value FROM json_each(?))`, token, string(ag)),
		Exec(`UPDATE file_erasures SET lease_token = NULL, lease_until = 0 WHERE lease_token = ?`, token),
	}
}

func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// givenBackSQL gives a batch back untried — the invocation's storage calls
// spent: the attempt uncounted, due again at once. Args: the lane's token.
const givenBackSQL = `UPDATE file_erasures SET lease_token = NULL, lease_until = 0, attempts = attempts - 1,
	 next_attempt_at = 0 WHERE lease_token = ?`

// failedBatchSQL gives a batch whose call failed back, to wait the back-off its
// lease already set: 15 s after the first failure, doubling, at most an hour;
// never given up. Args: the lane's token.
const failedBatchSQL = `UPDATE file_erasures SET lease_token = NULL, lease_until = 0 WHERE lease_token = ?`

// ErasureTally is what one lane did. Unevicted and Shared are privacy deletes
// whose rows are gone but whose blocks were not removed; Again, files still
// being deleted, asked again soon.
type ErasureTally struct {
	Erased, Held, Failed, Invalid, Unevicted, Shared, Again int
}

// newLeaseToken is a token no other lane holds.
func newLeaseToken() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// errEraseStop is a lane stopping before the queue is empty: the invocation's
// storage calls are spent.
var errEraseStop = errors.New("the lane stops; the rest is handed on")

// leaseBatch takes this lane's next batch, under a token of its own, for a
// lease that ends `leaseMs` from now; an empty token when nothing is due or the
// lanes are full.
func leaseBatch(leaseMs int64) (string, error) {
	token, err := newLeaseToken()
	if err != nil {
		return "", fmt.Errorf("no lease token: %w", err)
	}
	n, err := DBExecuteV2(leaseBatchSQL, []interface{}{token, leaseMs})
	if err != nil {
		return "", fmt.Errorf("could not lease files to erase: %w", err)
	}
	if n == 0 {
		return "", nil
	}
	return token, nil
}

// eraseBatch erases the batch this lane holds under `token`, and records it.
// errEraseStop when the invocation's storage calls are spent (the batch given
// back, no attempt counted).
func eraseBatch(token string, tally *ErasureTally) error {
	kept, err := DBTransaction(keptBatchOps(token))
	if err != nil {
		return failBatch(token, fmt.Errorf("could not drop the files still held: %w", err), tally, 0)
	}
	tally.Held += int(kept.At(1).RowsAffected)
	var rows []erasure
	if err := DBQueryV2(batchSQL, []interface{}{token}, &rows); err != nil {
		return failBatch(token, fmt.Errorf("could not read the batch: %w", err), tally, 0)
	}
	var ids, invalid []string
	privacy := false
	for _, r := range rows {
		if !ValidFileID(r.FileID) {
			// Never a stored file id: nothing to delete, and nothing to keep it for.
			invalid = append(invalid, r.FileID)
			continue
		}
		ids = append(ids, r.FileID)
		// A batch is leased of one kind, but a release may raise a routine row to a
		// privacy delete under the lease: one such row makes the call evict.
		if r.Privacy == 1 {
			privacy = true
		}
	}
	if len(invalid) > 0 {
		LogError(fmt.Sprintf("storage erase: %d value(s) that are not stored file ids, dropped", len(invalid)))
		tally.Invalid += len(invalid)
	}
	if len(ids) == 0 {
		_, err := DBTransaction(recordBatchOps(token, invalid, nil, false))
		return err
	}
	results, err := DeleteStoredFiles(ids, privacy)
	if err != nil {
		if errors.Is(err, ErrStorageCallsSpent) {
			if _, gerr := DBExecuteV2(givenBackSQL, []interface{}{token}); gerr != nil {
				LogError("storage erase: could not give a batch back: " + gerr.Error())
			}
			return errEraseStop
		}
		return failBatch(token, err, tally, len(ids))
	}
	erased := invalid
	var again []string
	unevicted, shared := 0, 0
	for _, r := range results {
		switch r.Outcome {
		case Erased:
			erased = append(erased, r.FileID)
			tally.Erased++
		case ErasedUnevicted:
			erased = append(erased, r.FileID)
			unevicted++
		case ErasedShared:
			erased = append(erased, r.FileID)
			shared++
		case EraseAgain:
			again = append(again, r.FileID)
			tally.Again++
		default:
			tally.Failed++
		}
	}
	res, err := DBTransaction(recordBatchOps(token, erased, again, !privacy))
	if err != nil {
		// Gone from the network, their rows still queued: the next lane finds them
		// gone (NOT_FOUND is erased) and ends them.
		LogError("storage erase: erased, not recorded: " + err.Error())
	} else if raised := int(res.At(1).RowsAffected); !privacy && raised > 0 {
		// Raised to a privacy delete while the routine call was out.
		unevicted += raised
		tally.Erased -= raised
	}
	tally.Unevicted += unevicted
	tally.Shared += shared
	if unevicted > 0 || shared > 0 {
		// Unreadable already; what lingers is ciphertext on the nodes until the
		// network's own collection. Nothing can ask again: said, every time.
		LogError(fmt.Sprintf("storage erase: privacy deletes whose blocks were not removed unevicted=%d shared=%d",
			unevicted, shared))
	}
	return nil
}

// failBatch gives the batch back to wait its turn again.
func failBatch(token string, cause error, tally *ErasureTally, n int) error {
	tally.Failed += n
	LogError(fmt.Sprintf("storage erase: a batch failed err=%q (tried again)", cause.Error()))
	if _, err := DBExecuteV2(failedBatchSQL, []interface{}{token}); err != nil {
		// The lease runs out by itself.
		LogError("storage erase: could not record the failure: " + err.Error())
	}
	return nil
}

// eraseLoadSQL reads the lanes at work and the files due that no lane holds.
const eraseLoadSQL = `SELECT ` + eraseLanesLiveSQL + ` AS live,
	   (SELECT COUNT(*) FROM file_erasures WHERE ` + eraseDueSQL + `) AS due`

// eraseLoad reads eraseLoadSQL; ok=false when it could not be read.
func eraseLoad() (live, due int, ok bool) {
	var rows []struct {
		Live int `json:"live"`
		Due  int `json:"due"`
	}
	if err := DBQueryV2(eraseLoadSQL, nil, &rows); err != nil || len(rows) != 1 {
		return 0, 0, false
	}
	return rows[0].Live, rows[0].Due, true
}

// startLane starts one more lane, when fewer than EraseLanes are at work and
// more files are due than this lane takes in its batch.
func startLane() {
	live, due, ok := eraseLoad()
	if ok && live < EraseLanes && due > EraseBatch {
		FunctionInvokeAsync(EraseFunction, []byte(`{}`))
	}
}

// staleErasuresSQL counts the files queued over an hour ago and still queued.
const staleErasuresSQL = `SELECT COUNT(*) AS n FROM file_erasures
	 WHERE queued_min < CAST(unixepoch('now') / 60 AS INTEGER) - 60`

// sayStale says, loudly and in counts only, how many files have waited over an
// hour: the queue never gives one up, so one that cannot be erased must be seen.
func sayStale() {
	var rows []struct {
		N int `json:"n"`
	}
	if err := DBQueryV2(staleErasuresSQL, nil, &rows); err == nil && len(rows) == 1 && rows[0].N > 0 {
		LogError(fmt.Sprintf("storage erase: %d file(s) queued over an hour ago are still not erased", rows[0].N))
	}
}

// RunEraseLane erases queued files a batch at a time until none is due or the
// lanes are full, starting one more lane when more is due than a batch. `endMs`
// is when the run may be cut (its start plus EraseRunCapMs). Each lease ends
// with the run (eraseLeaseMarginMs past `endMs`), so a lane cut in its call
// blocks no other for longer. The first batch is always taken, the run's whole
// budget being ahead of it; each next one only while eraseBatchFloorMs is left,
// since a call may last until close to the end whatever the last one took. It
// hands the rest to a new invocation when it stops with files still due and a
// lane free.
func RunEraseLane(endMs int64) (ErasureTally, error) {
	var tally ErasureTally
	startLane()
	for first := true; first || endMs-NowMillis() >= eraseBatchFloorMs; first = false {
		leaseMs := endMs - NowMillis()
		if leaseMs < 0 {
			leaseMs = 0
		}
		token, err := leaseBatch(leaseMs + eraseLeaseMarginMs)
		if err != nil {
			return tally, err
		}
		if token == "" {
			sayStale()
			return tally, nil
		}
		if err := eraseBatch(token, &tally); err != nil {
			if errors.Is(err, errEraseStop) {
				break
			}
			return tally, err
		}
	}
	// Out of time or storage calls with files still due: the next invocation
	// goes on at once, not at the next minute — while a lane is free for it.
	if live, due, ok := eraseLoad(); ok && due > 0 && live < EraseLanes {
		FunctionInvokeAsync(EraseFunction, []byte(`{}`))
	}
	return tally, nil
}
