package oramahost

import "strconv"

// A PAGE OF A MAILBOX.
//
// Two functions read a page: `mailbox.pull` (the app, under its session) and
// `mailbox-peek` (an iPhone's notification extension, under the mailbox's peek
// key). They answer the same page of the same mailbox, so one decoder on the
// device serves both — which holds only while there is one statement, one pair
// of bounds and one shaping. They are here, and neither function has its own.
//
// The deposits after the position the reader has (`after_seq`), oldest first:
// at most MailboxPageMaxDeposits, and at most MailboxPageMaxBlobBytes of
// deposit text (one deposit always, whatever its size, so a page always
// moves).
//
// A LOSS IS A FACT WITH A NAME. The page states `pruned_below`: every position
// below it that was never acknowledged was pruned. A reader whose `after_seq`
// lies below it (`pruned_below > after_seq + 1`) lost deposits, and is told so
// — never handed an empty page that reads as "nothing came".
//
// The page names no sender and no door: the server has neither. Each deposit
// carries the KIND of the door it came through (`door_kind`: contact, intro,
// qr), which the device opens it by, and its `deposit_id`: the random 32-hex
// key the sender chose for it, which the device holds only for a deposit it
// already knows of (a call's ring seal names its own), to find that one exactly.

const (
	MailboxPageMaxDeposits  = 64
	MailboxPageMaxBlobBytes = 1 << 20

	// MailboxSeqReadSQL reads a mailbox's position. Args: the mailbox.
	MailboxSeqReadSQL = `SELECT next_seq, pruned_below FROM mailbox_seq WHERE mailbox_id = ?`
	// MailboxPageReadSQL reads the deposits after a position, oldest first.
	// Args: the mailbox, the position, how many.
	MailboxPageReadSQL = `SELECT seq, deposit_id, blob, size_class, deposited_min, door_kind FROM deposits
	 WHERE mailbox_id = ? AND seq > ? ORDER BY seq LIMIT ?`
)

// MailboxSeqRow is a row of MailboxSeqReadSQL.
type MailboxSeqRow struct {
	NextSeq     int64 `json:"next_seq"`
	PrunedBelow int64 `json:"pruned_below"`
}

// MailboxDepositRow is a row of MailboxPageReadSQL.
type MailboxDepositRow struct {
	Seq          int64  `json:"seq"`
	DepositID    string `json:"deposit_id"`
	Blob         string `json:"blob"`
	SizeClass    int    `json:"size_class"`
	DepositedMin int64  `json:"deposited_min"`
	DoorKind     string `json:"door_kind"`
}

// MailboxDeposit is a deposit as a page states it.
type MailboxDeposit struct {
	Seq          int64  `json:"seq"`
	DepositID    string `json:"deposit_id"`
	Blob         string `json:"blob"`
	K            int    `json:"k"`
	DepositedMin int64  `json:"deposited_min"`
	DoorKind     string `json:"door_kind"`
}

// mailboxDoorKinds are the kinds a deposit's door may be (deposits.door_kind).
var mailboxDoorKinds = map[string]bool{DoorKindContact: true, DoorKindIntro: true, DoorKindQR: true}

// MailboxPageQueries are the two reads of a page of at most `limit` deposits,
// in the order MailboxPageAnswer takes their rows: the position, then one
// deposit more than the page holds, to know whether more wait.
func MailboxPageQueries(mailboxID string, afterSeq int64, limit int) []DBOp {
	return []DBOp{
		Query(MailboxSeqReadSQL, mailboxID),
		Query(MailboxPageReadSQL, mailboxID, afterSeq, limit+1),
	}
}

// MailboxPageAnswer shapes what MailboxPageQueries read into the page's
// answer. ok=false: the rows are broken, it has answered (SERVER_ERROR, logged
// under `who`), and the caller returns.
func MailboxPageAnswer(who, mailboxID string, seqRows []MailboxSeqRow, rows []MailboxDepositRow,
	limit int) (map[string]interface{}, bool) {
	if !mailboxHasPosition(who, seqRows) {
		return nil, false
	}
	page, more, ok := mailboxPageOf(who, rows, limit)
	if !ok {
		return nil, false
	}
	return map[string]interface{}{
		"mailbox_id":   mailboxID,
		"deposits":     page,
		"pruned_below": seqRows[0].PrunedBelow,
		"next_seq":     seqRows[0].NextSeq,
		"more":         more,
	}, true
}

// mailboxHasPosition: mailbox-register makes both rows in one commit, so a
// mailbox with no position is a broken invariant, not an empty mailbox (it has
// answered SERVER_ERROR when false).
func mailboxHasPosition(who string, seqRows []MailboxSeqRow) bool {
	if len(seqRows) == 1 {
		return true
	}
	LogError(who + ": step:read mailbox without its position")
	AckError("SERVER_ERROR", "the mailbox has no position row", false)
	return false
}

// mailboxPageOf is the one shaping of deposit rows into a page: at most `limit`
// deposits and MailboxPageMaxBlobBytes of text (one deposit always); more=true
// when rows were left for the next read.
func mailboxPageOf(who string, rows []MailboxDepositRow, limit int) ([]MailboxDeposit, bool, bool) {
	page := make([]MailboxDeposit, 0, len(rows))
	bytes := 0
	for i, r := range rows {
		if i == limit || (len(page) > 0 && bytes+len(r.Blob) > MailboxPageMaxBlobBytes) {
			return page, true, true
		}
		if !mailboxDoorKinds[r.DoorKind] {
			// The column's CHECK holds it to the three: anything else is a
			// broken row, never a page served without the kind.
			LogError(who + ": step:read a deposit with no door kind")
			AckError("SERVER_ERROR", "a deposit's door kind is malformed", false)
			return nil, false, false
		}
		if !IsHex32(r.DepositID) {
			// mailbox-deposit takes only 32 lowercase hex: anything else is a
			// broken row, never a page served without the id.
			LogError(who + ": step:read a deposit with no deposit id")
			AckError("SERVER_ERROR", "a deposit's id is malformed", false)
			return nil, false, false
		}
		bytes += len(r.Blob)
		page = append(page, MailboxDeposit{Seq: r.Seq, DepositID: r.DepositID, Blob: r.Blob, K: r.SizeClass,
			DepositedMin: r.DepositedMin, DoorKind: r.DoorKind})
	}
	return page, false, true
}

// HELD DEPOSITS, READ AGAIN BY POSITION (selective acknowledgement).
//
// A device acknowledges a window of its mailbox except the deposits it cannot
// judge yet (`mailbox.ack` `held`): those stay here, under the mailbox's own
// retention, and the device reads them again by their seqs when the fact it
// waited for arrives (`mailbox.pull {seqs}`). The answer is a page of the same
// shape, plus `missing`: the asked seqs the mailbox does not hold. Below
// `pruned_below` a missing seq was pruned (a named fact on the device); at or
// above it, it was deleted by an ack (never one that held it).

const (
	// MailboxAckMaxListed bounds each list of an ack (`held`, `release`): twice
	// a page, so one page's window always fits one ack.
	MailboxAckMaxListed = 128
	// MailboxHeldReadMax bounds a read by seqs: a page's count.
	MailboxHeldReadMax = MailboxPageMaxDeposits

	// MailboxHeldReadSQL reads the asked deposits, oldest first. Args: the
	// mailbox, the seqs as one JSON array.
	MailboxHeldReadSQL = `SELECT seq, deposit_id, blob, size_class, deposited_min, door_kind FROM deposits
	 WHERE mailbox_id = ? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq`
)

// SeqList checks a list of positions: strictly ascending (so distinct), each
// in [lo, hi], at most max of them (an empty list passes). The one check of
// every list of seqs the delivery plane takes.
func SeqList(seqs []int64, lo, hi int64, max int) bool {
	if len(seqs) > max {
		return false
	}
	for i, s := range seqs {
		if s < lo || s > hi || (i > 0 && s <= seqs[i-1]) {
			return false
		}
	}
	return true
}

// SeqsJSON is a list of seqs as the one JSON array argument json_each reads.
func SeqsJSON(seqs []int64) string {
	if len(seqs) == 0 {
		return "[]"
	}
	out := make([]byte, 0, len(seqs)*8)
	out = append(out, '[')
	for i, s := range seqs {
		if i > 0 {
			out = append(out, ',')
		}
		out = strconv.AppendInt(out, s, 10)
	}
	return string(append(out, ']'))
}

// MailboxHeldQueries are the two reads of a read by seqs, in the order
// MailboxHeldAnswer takes their rows: the position, then the asked deposits.
func MailboxHeldQueries(mailboxID string, seqs []int64) []DBOp {
	return []DBOp{
		Query(MailboxSeqReadSQL, mailboxID),
		Query(MailboxHeldReadSQL, mailboxID, SeqsJSON(seqs)),
	}
}

// MailboxHeldAnswer shapes a read by seqs. ok=false: it has answered (a seq
// at or past the mailbox's next position is `seqs_ahead`, the device's
// positions are wrong; broken rows are SERVER_ERROR) and the caller returns.
func MailboxHeldAnswer(who, mailboxID string, seqs []int64, seqRows []MailboxSeqRow,
	rows []MailboxDepositRow) (map[string]interface{}, bool) {
	if !mailboxHasPosition(who, seqRows) {
		return nil, false
	}
	if seqs[len(seqs)-1] >= seqRows[0].NextSeq {
		AckReason("VALIDATION_FAILED", "seqs_ahead", false, nil)
		return nil, false
	}
	page, more, ok := mailboxPageOf(who, rows, len(seqs))
	if !ok {
		return nil, false
	}
	found := make(map[int64]bool, len(rows))
	for _, r := range rows {
		found[r.Seq] = true
	}
	missing := make([]int64, 0)
	for _, s := range seqs {
		if !found[s] {
			missing = append(missing, s)
		}
	}
	return map[string]interface{}{
		"mailbox_id":   mailboxID,
		"deposits":     page,
		"missing":      missing,
		"pruned_below": seqRows[0].PrunedBelow,
		"next_seq":     seqRows[0].NextSeq,
		"more":         more,
	}, true
}
