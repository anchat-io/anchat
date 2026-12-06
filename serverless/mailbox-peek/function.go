// mailbox-peek — an iPhone's Notification Service Extension reads what waits
// in its device's mailbox (oramahost/mailboxpeek.go).
//
// The extension runs when a deposit's push arrives, with the app closed. It
// reads the page `mailbox.pull` would give the app, to say what arrived, and
// nothing else: it deletes nothing and moves no cursor of the app, which pulls
// and acknowledges the same deposits when it next runs.
//
// IT HAS NO CALLER. The function is public and asks for no session: the
// extension must never touch the account's refresh token (two processes
// renewing it rotate each other out). It believes one thing, the signature of
// the mailbox's peek key over `(mailbox_id, after_seq, at_min)`, with `at_min`
// within five minutes of the host's clock.
//
// ONE REFUSAL FOR FOUR FACTS. No such mailbox, a mailbox with no peek key, a
// signature that does not verify and a minute outside the window are answered
// alike (AUTH_FORBIDDEN, the same message), and the same work is done for
// each: the function is not a way to learn which mailbox ids exist. Which of
// the four it was is in the log, by step.
//
// A PEEK ONLY READS. It used to re-arm a "one push per batch" gate, so that an
// iPhone whose app stayed closed (and so never acked) was pushed again; the
// gate is gone (every urgent deposit pushes,
// oramahost/mailboxwake.go), and the peek writes nothing.
//
// THE BUDGET is the mailbox's, charged after the signature verified: whoever
// cannot sign spends nothing of a device's budget.
//
// A POSITION READ. An account wake names no id: it
// carries `p`, the seq of the event it is about on the account's own topic
// (oramahost/feedposition.go). The extension asks this function for that one
// event: `{mailbox_id, topic: "feed"|"account", feed_seq, at_min, sig}`, signed
// by the same peek key under a label of its own (oh.LabelFeedPeek: a page's
// signature is never a position read's, nor the reverse), and is answered
// oh.FeedItem — the ids the notification is composed from (oh.FeedItemOf),
// nothing else, of the mailbox OWNER's topic. One request asks one of the two
// things: a page (`after_seq`) or a position (`feed_seq`), never both. The
// same one refusal, the same budget.
//
// LOGGING: steps only. No mailbox and no account (mailbox-push-handler's
// rule): a line naming a mailbox beside a time is a timeline of who is
// written to.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

// absentKey stands in for the key of a mailbox that has none (or does not
// exist), so a refusal for it costs the verification a real one costs. A valid
// Ed25519 public key: RFC 8032 §7.1 test 1, whose secret key is PUBLISHED in
// that RFC, so anyone can sign for it. That is harmless: `believed` refuses a
// mailbox with no key whatever the signature says, so what verifies under it
// is thrown away and opens nothing.
var absentKey = []byte{
	0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07, 0x3a,
	0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07, 0x51, 0x1a,
}

// keyRow is a row of oh.MailboxPeekKeySQL (and oh.MailboxOwnerKeySQL, which
// adds the owner): NULL for a mailbox whose device registered no peek key.
type keyRow struct {
	PeekPub *string `json:"peek_pub"`
	UserID  string  `json:"user_id"`
}

type request struct {
	MailboxID string `json:"mailbox_id"`
	AfterSeq  *int64 `json:"after_seq"`
	// A position read: the topic kind and the seq, in place of
	// after_seq.
	Topic   *string `json:"topic"`
	FeedSeq *int64  `json:"feed_seq"`
	// A range read (the iPhone's catch-up): the topic kind, after_seq, and these
	// two, in place of feed_seq.
	ThroughSeq *int64 `json:"through_seq"`
	Limit      *int64 `json:"limit"`
	AtMin      *int64 `json:"at_min"`
	Sig        string `json:"sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if !oh.IsHex32(req.MailboxID) {
		oh.AckReason("VALIDATION_FAILED", "mailbox_id", false, nil)
		return
	}
	if req.ThroughSeq != nil || req.Limit != nil {
		// A range read, never beside a single position.
		if req.FeedSeq != nil {
			oh.AckReason("VALIDATION_FAILED", "feed_seq", false, nil)
			return
		}
		readRange(req)
		return
	}
	if req.FeedSeq != nil || req.Topic != nil {
		// A position read, never beside a page's position.
		if req.AfterSeq != nil {
			oh.AckReason("VALIDATION_FAILED", "after_seq", false, nil)
			return
		}
		readPosition(req)
		return
	}
	if req.AfterSeq == nil || *req.AfterSeq < 0 {
		oh.AckReason("VALIDATION_FAILED", "after_seq", false, nil)
		return
	}
	if req.AtMin == nil {
		oh.AckReason("VALIDATION_FAILED", "at_min", false, nil)
		return
	}
	sig, ok := oh.DecodeB64OneSpelling(req.Sig, oh.MailboxPeekSigBytes)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "sig", false, nil)
		return
	}
	afterSeq, atMin := *req.AfterSeq, *req.AtMin

	var keys []keyRow
	if err := oh.DBQueryV2(oh.MailboxPeekKeySQL, []interface{}{req.MailboxID}, &keys); err != nil {
		oh.AckDBError("mailbox-peek: step:read_key", err)
		return
	}
	step, ok := believed(keys, func(key []byte) bool {
		return oh.VerifyMailboxPeek(key, sig, req.MailboxID, afterSeq, atMin)
	}, atMin)
	if !ok {
		return
	}
	if step != "" {
		oh.LogInfo("mailbox-peek: step:refused " + step)
		oh.AckError("AUTH_FORBIDDEN", oh.MailboxPeekRefusal, false)
		return
	}
	if !oh.AckMailboxPeekBudgetSpent(req.MailboxID) {
		return
	}

	limit := oh.MailboxPageMaxDeposits
	var seqRows []oh.MailboxSeqRow
	var rows []oh.MailboxDepositRow
	if err := oh.DBQueryBatchInto(oh.MailboxPageQueries(req.MailboxID, afterSeq, limit),
		[]interface{}{&seqRows, &rows}); err != nil {
		oh.AckDBError("mailbox-peek: step:read", err)
		return
	}
	page, ok := oh.MailboxPageAnswer("mailbox-peek", req.MailboxID, seqRows, rows, limit)
	if !ok {
		return
	}
	oh.AckOk(page)
}

// believed judges the request's credential against the key row read for its
// mailbox. step is "" when the peek key signed this request inside the window,
// else which of the four refusals it is, for the log alone. ok=false: the row
// is broken and it has answered.
//
// The signature is verified whatever else is wrong, against a stand-in key
// where the mailbox has none: a refusal that skipped it would answer sooner
// for a mailbox that does not exist than for one that does.
func believed(keys []keyRow, verify func(key []byte) bool, atMin int64) (step string, ok bool) {
	key := absentKey
	switch {
	case len(keys) == 0:
		step = "no_mailbox"
	case keys[0].PeekPub == nil:
		step = "no_peek_key"
	default:
		stored, decoded := oh.DecodeB64OneSpelling(*keys[0].PeekPub, oh.MailboxPeekPubBytes)
		if !decoded {
			// mailbox-register stores only a key it checked: anything else is
			// a broken row, never a mailbox read as having no key.
			oh.LogError("mailbox-peek: step:read_key malformed row")
			oh.AckError("SERVER_ERROR", "the mailbox's peek key is malformed", false)
			return "", false
		}
		key = stored
	}
	signed := verify(key)
	switch {
	case step != "":
	case !signed:
		step = "bad_signature"
	case !oh.MailboxPeekInWindow(atMin, oh.NowMinute()):
		step = "stale"
	}
	return step, true
}

// readPosition answers a position read: the event at `feed_seq`
// of the mailbox owner's own topic, as oh.FeedItemOf projects it. The checks,
// the one refusal and the budget are the page's.
func readPosition(req request) {
	if req.Topic == nil || (*req.Topic != oh.PositionFeed && *req.Topic != oh.PositionAccount) {
		oh.AckReason("VALIDATION_FAILED", "topic", false, nil)
		return
	}
	if req.FeedSeq == nil || *req.FeedSeq < 1 {
		oh.AckReason("VALIDATION_FAILED", "feed_seq", false, nil)
		return
	}
	if req.AtMin == nil {
		oh.AckReason("VALIDATION_FAILED", "at_min", false, nil)
		return
	}
	sig, ok := oh.DecodeB64OneSpelling(req.Sig, oh.MailboxPeekSigBytes)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "sig", false, nil)
		return
	}
	topic, feedSeq, atMin := *req.Topic, *req.FeedSeq, *req.AtMin

	var keys []keyRow
	if err := oh.DBQueryV2(oh.MailboxOwnerKeySQL, []interface{}{req.MailboxID}, &keys); err != nil {
		oh.AckDBError("mailbox-peek: step:read_key", err)
		return
	}
	step, ok := believed(keys, func(key []byte) bool {
		return oh.VerifyFeedPeek(key, sig, req.MailboxID, topic, feedSeq, atMin)
	}, atMin)
	if !ok {
		return
	}
	if step != "" {
		oh.LogInfo("mailbox-peek: step:refused position " + step)
		oh.AckError("AUTH_FORBIDDEN", oh.MailboxPeekRefusal, false)
		return
	}
	if keys[0].UserID == "" {
		oh.LogError("mailbox-peek: step:read_key a mailbox row with no owner")
		oh.AckError("SERVER_ERROR", "the mailbox names no owner", false)
		return
	}
	if !oh.AckMailboxPeekBudgetSpent(req.MailboxID) {
		return
	}
	var rows []oh.FeedPeekRow
	if err := oh.DBQueryV2(oh.FeedPeekItemSQL,
		[]interface{}{oh.OwnTopic(keys[0].UserID, topic), feedSeq}, &rows); err != nil {
		oh.AckDBError("mailbox-peek: step:read_position", err)
		return
	}
	item := oh.FeedItemOf(topic, feedSeq, rows)
	// The kind alone: an event's type, "absent" or "other" — never an id.
	oh.LogInfo("mailbox-peek: step:position kind=" + item.Kind)
	oh.AckOk(item)
}

// readRange answers a range read: oh.FeedRange over the window it covers of the
// mailbox owner's own topic. The checks, the one refusal and the budget are the
// single read's.
func readRange(req request) {
	if req.Topic == nil || (*req.Topic != oh.PositionFeed && *req.Topic != oh.PositionAccount) {
		oh.AckReason("VALIDATION_FAILED", "topic", false, nil)
		return
	}
	if req.AfterSeq == nil || *req.AfterSeq < 0 {
		oh.AckReason("VALIDATION_FAILED", "after_seq", false, nil)
		return
	}
	if req.ThroughSeq == nil || *req.ThroughSeq <= *req.AfterSeq {
		oh.AckReason("VALIDATION_FAILED", "through_seq", false, nil)
		return
	}
	if req.Limit == nil || *req.Limit < 1 || *req.Limit > oh.FeedPeekRangeMax {
		oh.AckReason("VALIDATION_FAILED", "limit", false, nil)
		return
	}
	if req.AtMin == nil {
		oh.AckReason("VALIDATION_FAILED", "at_min", false, nil)
		return
	}
	sig, ok := oh.DecodeB64OneSpelling(req.Sig, oh.MailboxPeekSigBytes)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "sig", false, nil)
		return
	}
	topic, afterSeq, throughSeq, limit, atMin := *req.Topic, *req.AfterSeq, *req.ThroughSeq, *req.Limit, *req.AtMin

	var keys []keyRow
	if err := oh.DBQueryV2(oh.MailboxOwnerKeySQL, []interface{}{req.MailboxID}, &keys); err != nil {
		oh.AckDBError("mailbox-peek: step:read_key", err)
		return
	}
	step, ok := believed(keys, func(key []byte) bool {
		return oh.VerifyFeedPeekRange(key, sig, req.MailboxID, topic, afterSeq, throughSeq, limit, atMin)
	}, atMin)
	if !ok {
		return
	}
	if step != "" {
		oh.LogInfo("mailbox-peek: step:refused range " + step)
		oh.AckError("AUTH_FORBIDDEN", oh.MailboxPeekRefusal, false)
		return
	}
	owner := keys[0].UserID
	if owner == "" {
		oh.LogError("mailbox-peek: step:read_key a mailbox row with no owner")
		oh.AckError("SERVER_ERROR", "the mailbox names no owner", false)
		return
	}
	if !oh.AckMailboxPeekBudgetSpent(req.MailboxID) {
		return
	}
	floor, clipped := oh.FeedRangeFloor(afterSeq, throughSeq, limit)
	var rows []oh.FeedPeekRangeRow
	if err := oh.DBQueryV2(oh.FeedPeekRangeSQL,
		[]interface{}{owner, owner, owner, oh.OwnTopic(owner, topic), floor, throughSeq}, &rows); err != nil {
		oh.AckDBError("mailbox-peek: step:read_range", err)
		return
	}
	answer, err := oh.FeedRangeOf(topic, floor, throughSeq, clipped, rows)
	if err != nil {
		oh.LogError("mailbox-peek: step:read_range " + err.Error())
		oh.AckError("SERVER_ERROR", "the range read answered rows outside its window", false)
		return
	}
	// Counts alone: never an id, never a position.
	held := 0
	for _, item := range answer.Items {
		if item.Kind != oh.FeedItemAbsent {
			held++
		}
	}
	oh.LogInfo(fmt.Sprintf("mailbox-peek: step:range positions=%d held=%d clipped=%t", len(answer.Items), held, clipped))
	oh.AckOk(answer)
}
