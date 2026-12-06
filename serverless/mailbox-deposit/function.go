// mailbox-deposit — handler for the `mailbox.deposit` op.
//
// A sender drops a sealed deposit into a recipient device's mailbox, through a
// door the recipient handed out, on the socket that door opened. That socket
// carries no account: the router passes this function the door's grant
// (`__cap`, the capability's id and resource, as the gateway attached them),
// and nothing of who sends. So the server learns "a deposit came through door
// D into mailbox M at minute T" — one account's door and the same account's
// mailbox — and never the pair.
//
// PUBLIC, AND REACHABLE ONLY THROUGH THE ROUTER. The router's nested call from
// a capability socket carries no wallet and no capability (Orama does not
// propagate the grant to a nested call), so the function is `public: true`;
// `invocable_by: [rpc-router]` is what keeps every other caller out.
//
// THE ORDER, each refusal by name:
//
//  1. no `__cap` → DEPOSIT_NEEDS_CAP_SOCKET (the router refuses a deposit on a
//     credential socket; this is the same line, held again);
//  2. shapes, then the framing the server can check of a sealed blob
//     (oh.AckUnlessDepositFramed: size class, version, suite);
//  3. the door (oh.JudgeDoor, the gate every door-socket op shares): it
//     exists, answers to this capability, is not closed and has not expired →
//     else DOOR_CLOSED, ONE name for all four, so a sender cannot tell a block
//     from an expiry; closed by its account's vanish → ACCOUNT_VANISHED with
//     the signed statement, a fact apart;
//  4. the mailbox belongs to the door's account → else MAILBOX_NOT_BEHIND_DOOR;
//  5. an intro door takes an intro token (INTRO_TOKEN_REQUIRED, _INVALID,
//     _SPENT); a contact door takes none (INTRO_TOKEN_UNEXPECTED);
//  6. the door's budget (RATE_LIMITED `door_deposit_budget`, `retry_after`);
//     for a ring's start, the ring budget first (below); then the mailbox's
//     room: MailboxStoredMax deposits stored at once, and the door's own
//     room in it: DoorStoredMax deposits that door keeps stored there, and
//     the intro and QR doors' room together (SharedDoorsStoredMax) — each
//     also in size classes, a deposit weighing its k (MailboxStoredClassesMax,
//     DoorStoredClassesMax, SharedDoorsClassesMax), and for a
//     ring's start or end of at most oh.RingReserveMaxClasses classes each
//     raised by the rings' reserve, so a call still rings on a full mailbox
//     (oh.MailboxRoomsFor; a larger "ring" has no reserve), the mailbox's
//     reserve entered only within the door's share of it (ringShareCond;
//     oh.RingReserveDoorDeposits / oh.RingReserveDoorClasses: one door's rings
//     never fill it for the others) (MAILBOX_FULL, ONE name for
//     all) — a retry under a held id
//     is judged as a landing is, so a full mailbox or door answers it
//     alike;
//  7. a deposit under the same `deposit_id` in that mailbox: answered as a
//     landing is, and charged as one (below), whatever its blob — the held
//     deposit is never overwritten;
//  8. the deposit lands at the mailbox's next position, with the kind of the
//     door it came through (the device opens it by it, and the pull
//     returns it).
//
// A RETRY IS JUDGED AND CHARGED AS A LANDING. The first design
// answered a duplicate first, `deduped: true`, for free: through a closed door
// too, and differently once the device had pulled and acked the deposit (the
// same id then lands afresh). A sender who resent one frame learned, per
// device and at no cost, whether that device had collected it — what a hidden
// presence (`shows_presence = 0`) and a block both exist to withhold. The same
// held for another blob under the id, answered DEPOSIT_ID_TAKEN until the
// device acked. So a request under a held id meets the whole gate
// first, and then the answer is the same body as a landing
// (`{"accepted": true}`) whatever blob it carries: ids are 128 random bits, so
// no honest sender meets another blob under its own, and the held deposit is
// never touched. It takes what a landing takes
// from the door: one stamp of the door's budget and, on an intro door, one use
// of its token (the client draws a token per attempt, so an honest retry pays
// with a token nothing else holds). It inserts nothing, wakes nobody and
// pushes nothing. Not charged on a retry, stated: a ring's budgets; a sender
// who drove those to their last unit could tell a retry from a landing by the
// next ring, which reaches the person anyway.
//
// THE DOOR'S STORED COUNT (oramahost/mailboxrefund.go). The commit that lands
// a deposit raises its door's counter (by one deposit and its k classes),
// keyed by the door's TAG (an HMAC of the
// door id under the namespace secret MAILBOX_REFUND_KEY), and stores on the
// deposit its REFUND (the tag masked per deposit), so the ack and the prune
// lower the right counter while nobody reading the database can group the
// deposits by door. No key: NAMESPACE_MISCONFIGURED, retryable, nothing read.
//
// Steps 3-8 are read first to answer by name, then held in ONE commit whose
// statements each carry the conditions (the event_seq pattern): the deposit
// is inserted only while the door, the mailbox, the token's spend and the
// budget still allow it; the position, the budget's stamp and the token's
// spend move only when it was. A commit that inserted nothing is read again to
// name why.
//
// THE ANSWER NEVER CARRIES THE POSITION: a sender must not learn how many
// deposits the recipient's mailbox has had; nor whether the deposit was there
// already. The commit reads it back for the
// OWNER's wake (oh.PublishMailboxWake): a wake on the owner's own
// mailbox topic for every deposit, and — only when the request says
// `urgent: true` — the push trigger mailbox-push-handler answers, once for the
// deposit's position and within the mailbox's push budget (there is no
// "armed" gate any more: every urgent deposit pushes). `urgent` is REQUIRED (a boolean; absent →
// VALIDATION_FAILED `urgent`): the sender sets it exactly when the deposit
// tells its person something (an interim measure). It is the one bit the
// server learns of a deposit:
// never logged, and kept at rest only as the push claim's mark
// (oh.MailboxPushClaimSQL: the position of the newest urgent deposit) and the
// push's own minute stamps and audible minute (oramahost/mailboxpush.go).
//
// `wake: "quiet"` (OPTIONAL, only beside `urgent: false`) asks for a QUIET
// wake instead: a deposit that tells nothing but must reach the owner's device
// behind (an own device's read receipt, so the sibling takes down that chat's
// notification). The trigger names it, and mailbox-push-handler sends a
// background wake under a lower ceiling of the push budget
// (oramahost/mailboxwake.go). Never logged, like `urgent`.
//
// A RING. `ring: {r, phase}` (OPTIONAL) makes
// the deposit a 1:1 call's ring ("start"), its end ("end"), or the callee's
// answer stored beside its relay ("answer"): `r` is the ring
// seal (oh.IsRingSeal, base64 of 797 bytes) the caller sealed for the rung
// device, which the phone opens in its PushKit / Android handler. A ring is
// never `urgent` and asks no `wake` (VALIDATION_FAILED `ring`): its push is
// the ring's own. Judged after the door (step 4):
//
//   - only a `contact` door rings (RING_NEEDS_CONTACT: an intro or a QR door
//     is not a contact yet);
//   - a start rings only through a door whose `rings` flag is up (a call block
//     silences every door handed to the person) into a mailbox whose
//     account has not turned calls off (`rings_off`) — else
//     CALL_DECLINED_BY_RECIPIENT, ONE name for both, nothing stored, no push:
//     the caller cannot tell a call block from calls off;
//   - a start is charged to the ring budget, per door and per mailbox
//     (RATE_LIMITED `door_ring_budget`, oh.RingBudgetGate), held in the same
//     commit as the deposit budget;
//   - an END is pushed at high priority too, so it rings only through a door
//     whose `rings` flag is up (CALL_DECLINED_BY_RECIPIENT otherwise; the
//     mailbox's calls off is not read, or a ring would ring on past a switch
//     turned off during it) and is charged to the ring-end budget, per door and
//     per mailbox (RATE_LIMITED `door_ring_end_budget`, oh.RingEndBudgetGate).
// An own device's `call.taken` goes through the account's
//     own door, which its device raises when it takes it (DoorKeeper
//     .ensureOwnDoors);
//   - an answer takes the deposit budget alone (it pushes nothing).
//
// Then the deposit lands as any deposit and the owner is woken; for a start
// or an end the ring trigger (oh.PublishMailboxRang) carries `r` to
// mailbox-push-handler (an answer pushes nothing: the caller's device is the
// one calling, and pulls it). `r` is never stored and never logged.
//
// LOGGING: a success logs nothing; a failure the function and the step. No
// door, mailbox, capability or deposit id, no token, not `urgent` or `wake`,
// and no ring seal.
package main

import (
	"encoding/json"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	MailboxID  string             `json:"mailbox_id"`
	DepositID  string             `json:"deposit_id"`
	Blob       string             `json:"blob"`
	IntroToken *oh.IntroTokenWire `json:"intro_token"`
	// Urgent: push the owner's account for this deposit. A pointer so that an
	// absent field is refused, never read as false: a sender that did not
	// decide would silence a message, or (read as true) ring for a receipt.
	Urgent *bool `json:"urgent"`
	// Wake: "quiet" for a quiet wake of a deposit that is not urgent; absent
	// otherwise. An urgent deposit's push already wakes the device.
	Wake *string `json:"wake"`
	// Ring: a 1:1 call's ring or its end; absent for every other
	// deposit.
	Ring *ringRequest  `json:"ring"`
	Cap  *oh.DoorGrant `json:"__cap"`
}

// ringRequest is a ring's seal and its phase.
type ringRequest struct {
	R     string `json:"r"`
	Phase string `json:"phase"`
}

// ringStart reports whether the request rings (a ring's start, which the
// door's flags, the mailbox's calls off and the ring budget judge).
func (r request) ringStart() bool { return r.Ring != nil && r.Ring.Phase == oh.RingPhaseStart }

// ringEnd reports whether the request ends a ring (the door's flag and the
// ring-end budget judge it).
func (r request) ringEnd() bool { return r.Ring != nil && r.Ring.Phase == oh.RingPhaseEnd }

const (
	// dedupeSQL: a deposit already under this id in this mailbox (its blob is
	// not read: any request under a held id is answered alike).
	dedupeSQL = `SELECT 1 AS held FROM deposits WHERE mailbox_id = ? AND deposit_id = ?`
	// mailboxOwnerSQL: whose mailbox it is.
	mailboxOwnerSQL = `SELECT user_id FROM mailboxes WHERE mailbox_id = ?`
	// spendSQL: the token's spend so far.
	spendSQL = `SELECT door_id, uses, first_spent_min FROM intro_spent WHERE token_hash = ?`

	// doorOpenCond: the door is there, answers to this capability, is of the
	// kind the request was judged as, is not closed and has not expired.
	doorOpenCond = `EXISTS (SELECT 1 FROM mailbox_doors WHERE door_id = ? AND cap_id = ? AND kind = ?
	                  AND revoked_min IS NULL AND expires_min > ?)`
	// behindDoorCond: the mailbox is the door's account's.
	behindDoorCond = `EXISTS (SELECT 1 FROM mailboxes m JOIN mailbox_doors d ON d.user_id = m.user_id
	                  WHERE m.mailbox_id = ? AND d.door_id = ?)`
	// tokenUsableCond: the token was never spent, or was spent on this door,
	// has uses left, and is within its window.
	tokenUsableCond = `(NOT EXISTS (SELECT 1 FROM intro_spent WHERE token_hash = ?)
	                  OR EXISTS (SELECT 1 FROM intro_spent WHERE token_hash = ? AND door_id = ?
	                             AND uses < ? AND first_spent_min + ? > ?))`
	// landedCond: THIS commit inserted the deposit — it stands AT the
	// mailbox's position, which only this commit's insert can fill: every
	// commit that inserted moved the position past its deposit (bumpSeqSQL, in
	// the same commit), so a deposit from an earlier commit stands below it.
	// Every statement held to it runs BEFORE bumpSeqSQL. (It used to read
	// `next_seq - 1` after the move, which a racing request under the same id
	// met as true: its insert selected nothing, the first request's deposit
	// stood there, and the door was charged a unit no deposit stood behind and
	// no refund would ever take back.)
	landedCond = `EXISTS (SELECT 1 FROM deposits d JOIN mailbox_seq s ON s.mailbox_id = d.mailbox_id
	                  WHERE d.mailbox_id = ? AND d.deposit_id = ? AND d.seq = s.next_seq)`

	// budgetCond: the door's deposit budget has room in both windows
	// (oh.DepositBudgetGate's statement, its args).
	budgetCond = `(SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
	    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`

	// THE ROOMS (in classes).
	// Each is a condition that THIS deposit, of k classes, fits: held in the commit's insert,
	// and read with the gate as its negation (`full`, `door_full`, `shared_full`), so the answer
	// by name and the commit judge the one statement with the one set of bounds
	// (oh.MailboxRoomsFor: a ring's start or end with the rings' reserve).
	//
	// mailboxRoomCond: the mailbox stores fewer than its deposit bound, and its classes plus k
	// stay within its class bound; one pass over the mailbox's range of the deposits' covering
	// index (server migration 0275). Args: the deposit bound, k, the class bound, the mailbox.
	mailboxRoomCond = `(SELECT COUNT(*) < ? AND COALESCE(SUM(size_class), 0) + ? <= ?
	                      FROM deposits WHERE mailbox_id = ?)`
	// doorRoomCond: the door's counters in the mailbox (oramahost/mailboxrefund.go) — its
	// deposits' (oh.DoorStoredTag) and its rings' (oh.RingStoredTag), summed — are under its
	// deposit bound, and their classes plus k within its class bound; no counter is an empty
	// door (the sum of no rows is NULL, which no bound refuses). Args: the mailbox, the door's
	// tag, its ring tag, the deposit bound, k, the class bound.
	doorRoomCond = `NOT EXISTS (SELECT 1 FROM (SELECT SUM(stored) AS stored, SUM(classes) AS classes
	                  FROM mailbox_door_stored WHERE mailbox_id = ? AND door_tag IN (?, ?))
	                  WHERE stored >= ? OR classes + ? > ?)`
	// sharedRoomSQL: the doors no contact holds alone (intro, QR) keep, together, fewer than
	// their deposit bound and their classes plus k within their class bound (the covering
	// index's range by kind). Args: the deposit bound, k, the class bound, the mailbox.
	sharedRoomSQL = `(SELECT COUNT(*) < ? AND COALESCE(SUM(size_class), 0) + ? <= ?
	                    FROM deposits WHERE mailbox_id = ? AND door_kind IN ('intro', 'qr'))`
	// sharedRoomCond: a contact's door is not held to it; an intro or QR door only while it
	// holds. Args: the door's kind, then sharedRoomSQL's.
	sharedRoomCond = `(? = 'contact' OR ` + sharedRoomSQL + `)`

	insertDepositSQL = `INSERT INTO deposits (mailbox_id, seq, deposit_id, blob, size_class, deposited_min, door_kind, refund)
	 SELECT ?, s.next_seq, ?, ?, ?, ?, ?, ? FROM mailbox_seq s
	  WHERE s.mailbox_id = ? AND ` + doorOpenCond + ` AND ` + behindDoorCond + `
	    AND ` + tokenUsableCond + `
	    AND ` + mailboxRoomCond + `
	    AND ` + doorRoomCond + `
	    AND ` + sharedRoomCond + `
	    AND ` + budgetCond

	// chargeDoorSQL raises the door's counter in the mailbox by one deposit and
	// its k classes, only where the deposit this commit inserted is there. Args:
	// the mailbox, the tag, k, then landedCond's.
	chargeDoorSQL = `INSERT INTO mailbox_door_stored (mailbox_id, door_tag, stored, classes)
	 SELECT ?, ?, 1, ? WHERE ` + landedCond + `
	 ON CONFLICT(mailbox_id, door_tag) DO UPDATE SET stored = stored + 1, classes = classes + excluded.classes`

	// retryHeldCond: a deposit is in the mailbox under the id already, whatever
	// its blob. Args: the mailbox, the deposit id.
	retryHeldCond = `EXISTS (SELECT 1 FROM deposits WHERE mailbox_id = ? AND deposit_id = ?)`
	// retryStampSQL charges a retry the door's budget, as a landing is
	// charged, while the deposit is held and the gate stands. Args: the key,
	// the minute stamp, retryHeld's, doorOpen's, behindDoor's, tokenUsable's,
	// the budget's.
	retryStampSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at)
	 SELECT ?, ? WHERE ` + retryHeldCond + ` AND ` + doorOpenCond + ` AND ` + behindDoorCond + `
	    AND ` + tokenUsableCond + ` AND ` + budgetCond
	// retrySpendSQL spends a use of the retry's token, as a landing's is
	// spent, while the deposit is held and the door and the token stand (the
	// budget's stamp, just written, is not asked again). Args: the token's
	// hash, epoch, the door, the minute, then retryHeld's, doorOpen's,
	// behindDoor's, tokenUsable's.
	retrySpendSQL = `INSERT INTO intro_spent (token_hash, key_epoch, door_id, uses, first_spent_min)
	 SELECT ?, ?, ?, 1, ? WHERE ` + retryHeldCond + ` AND ` + doorOpenCond + ` AND ` + behindDoorCond + `
	    AND ` + tokenUsableCond + `
	 ON CONFLICT(token_hash) DO UPDATE SET uses = uses + 1`
	// ringShareCond: a ring enters the mailbox's rings' reserve only within its door's share of
	// it (oh.RingReserveDoorDeposits / oh.RingReserveDoorClasses): it
	// fits the mailbox's own bound (mailboxRoomCond with the base bounds), or the rings the door
	// keeps stored in the mailbox (its oh.RingStoredTag counter) plus this one stay within the
	// share. Held in the ring's commit and read with the ring's gate. Args: mailboxRoomCond's
	// with the base bounds, then the mailbox, the ring tag, the share's deposits, k, its classes.
	ringShareCond = `(` + mailboxRoomCond + `
	    OR NOT EXISTS (SELECT 1 FROM mailbox_door_stored WHERE mailbox_id = ? AND door_tag = ?
	                    AND (stored >= ? OR classes + ? > ?)))`
	// ringsCond: the door rings (no call block silenced it) and the mailbox's
	// account takes calls (no calls off). Args: the door, the mailbox.
	ringsCond = `EXISTS (SELECT 1 FROM mailbox_doors WHERE door_id = ? AND rings = 1)
	    AND EXISTS (SELECT 1 FROM mailboxes WHERE mailbox_id = ? AND rings_off = 0)`
	// insertRingSQL is a ring's start: the deposit's insert, held also to the
	// flags and the ring budget in the commit.
	insertRingSQL = insertDepositSQL + `
	    AND ` + ringsCond + `
	    AND ` + oh.RingRoomSQL + `
	    AND ` + ringShareCond
	// doorRingsCond: the door's ring flag is up. Args: the door.
	doorRingsCond = `EXISTS (SELECT 1 FROM mailbox_doors WHERE door_id = ? AND rings = 1)`
	// insertRingEndSQL is a ring's end: the deposit's insert, held also to the
	// door's flag and the ring-end budget in the commit.
	insertRingEndSQL = insertDepositSQL + `
	    AND ` + doorRingsCond + `
	    AND ` + oh.RingRoomSQL + `
	    AND ` + ringShareCond
	// ringFlagsSQL reads the door's ring flag and the mailbox's calls off, to
	// answer by name. Args: the mailbox, the door.
	ringFlagsSQL = `SELECT d.rings AS rings, m.rings_off AS rings_off
	  FROM mailbox_doors d JOIN mailboxes m ON m.mailbox_id = ? WHERE d.door_id = ?`
	// bumpSeqSQL moves the position past the deposit this commit inserted
	// (and only then: a deposit at the current position with this id is this
	// commit's).
	bumpSeqSQL = `UPDATE mailbox_seq SET next_seq = next_seq + 1
	 WHERE mailbox_id = ? AND EXISTS (SELECT 1 FROM deposits d
	        WHERE d.mailbox_id = mailbox_seq.mailbox_id AND d.deposit_id = ? AND d.seq = mailbox_seq.next_seq)`
	// spendTokenSQL records the token's use, where the deposit landed.
	spendTokenSQL = `INSERT INTO intro_spent (token_hash, key_epoch, door_id, uses, first_spent_min)
	 SELECT ?, ?, ?, 1, ? WHERE ` + landedCond + `
	 ON CONFLICT(token_hash) DO UPDATE SET uses = uses + 1`
	// landedSeqSQL reads back, in the commit, where the deposit stands: the
	// owner's wake carries it. Never the sender's answer.
	landedSeqSQL = `SELECT seq FROM deposits WHERE mailbox_id = ? AND deposit_id = ?`
)

// The token's input and its hash use introvoprf's pinned functions.
var tokenInput = introvoprf.TokenInput

// evaluateIntro is the server's evaluation of a token input under the intro
// root with its epoch as the info (RFC 9497 §3.3.3 Evaluate, a non-blinded
// input): introvoprf, through a variable so a test drives the gate without the
// curve.
var evaluateIntro = func(seed []byte, epoch uint32, input []byte) ([]byte, error) {
	k, err := introvoprf.DeriveIntroRoot(seed)
	if err != nil {
		return nil, err
	}
	return k.Evaluate(input, introvoprf.IntroInfo(epoch))
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	// 1. Only a door socket deposits.
	if req.Cap == nil {
		oh.AckError("DEPOSIT_NEEDS_CAP_SOCKET", "a deposit is sent on a door socket", false)
		return
	}
	doorID := oh.GrantDoorID(*req.Cap)
	if doorID == "" {
		// The router passes the gateway's grant as it is: a grant of another
		// form is no door of ours.
		oh.AckDoorClosed()
		return
	}
	// 2. Shapes and framing.
	if !oh.IsHex32(req.MailboxID) {
		oh.AckReason("VALIDATION_FAILED", "mailbox_id", false, nil)
		return
	}
	if !oh.IsHex32(req.DepositID) {
		oh.AckReason("VALIDATION_FAILED", "deposit_id", false, nil)
		return
	}
	if req.Urgent == nil {
		oh.AckReason("VALIDATION_FAILED", "urgent", false, nil)
		return
	}
	push, ok := pushOf(*req.Urgent, req.Wake)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "wake", false, nil)
		return
	}
	if req.Ring != nil && !ringShaped(*req.Ring, *req.Urgent, req.Wake) {
		oh.AckReason("VALIDATION_FAILED", "ring", false, nil)
		return
	}
	var token *oh.IntroToken
	if req.IntroToken != nil {
		t, ok := oh.ParseIntroToken(*req.IntroToken, codec())
		if !ok {
			oh.AckReason("VALIDATION_FAILED", "intro_token", false, nil)
			return
		}
		token = &t
	}
	_, k, ok := oh.AckUnlessDepositFramed(req.Blob)
	if !ok {
		return
	}
	// The key the door's counter is kept under (oramahost/mailboxrefund.go).
	// MUTATION: a deposit landed with no refund — its door's counter never comes down.
	refundKey, reason := oh.MailboxRefundKey()
	if reason != "" {
		oh.AckMailboxRefundKeyRefusal(reason)
		return
	}
	doorTag := oh.DoorStoredTag(refundKey, doorID)
	ringTag := oh.RingStoredTag(refundKey, doorID)

	nowMs := oh.NowMillis()
	nowMin := nowMs / 60000
	var dupes []struct {
		Held int `json:"held"`
	}
	g := newGate(req, doorTag, ringTag, k)
	if err := oh.DBQueryBatchInto(append([]oh.DBOp{oh.Query(dedupeSQL, req.MailboxID, req.DepositID)},
		g.reads(req, token, doorID, nowMs)...), append([]interface{}{&dupes}, g.dests()...)); err != nil {
		oh.AckDBError("mailbox-deposit: step:read", err)
		return
	}
	// 3-6, for every request: a retry meets the door before anything else is
	// said of it.
	if !g.judge(req, token, doorID, nowMs, true) {
		return
	}
	kind := g.doors[0].Kind
	tokenArgs := []interface{}{"", "", "", oh.IntroTokenMaxUses, oh.IntroTokenWindowMin, nowMin}
	if token != nil {
		tokenArgs = []interface{}{token.Hash, token.Hash, doorID, oh.IntroTokenMaxUses, oh.IntroTokenWindowMin, nowMin}
	}
	// 7. A deposit held under the id: a retry, or another blob — the same
	// answer and the same charge either way.
	if len(dupes) > 0 {
		chargeRetry(req, token, doorID, kind, k, tokenArgs, nowMs)
		return
	}
	budget := oh.DepositBudgetGate(doorID, nowMs)

	// 8. One commit.
	// A ring's start or end is charged to its door's ring counter, every other deposit to the
	// door's own (the share of the rings' reserve counts the door's rings alone).
	// MUTATION: a ring charged to the door's counter — the share never binds.
	chargeTag := g.chargeTag()
	refund := oh.DepositRefund(refundKey, req.MailboxID, req.DepositID, chargeTag)
	insertArgs := []interface{}{req.MailboxID, req.DepositID, req.Blob, k, nowMin, kind, refund, req.MailboxID,
		doorID, req.Cap.CapID, kind, nowMin, req.MailboxID, doorID}
	insertArgs = append(insertArgs, tokenArgs...)
	// MUTATION: the room not held in the commit — deposits racing the read pass the bound.
	insertArgs = append(insertArgs, g.mailboxRoomArgs(req.MailboxID)...)
	// MUTATION: the door's room not held — one door of a contact fills the mailbox alone.
	insertArgs = append(insertArgs, g.doorRoomArgs(req.MailboxID)...)
	// MUTATION: the shared doors' room not held — strangers through intro and QR doors, door
	//   by door, take the mailbox from the account's contacts.
	insertArgs = append(insertArgs, kind)
	insertArgs = append(insertArgs, g.sharedRoomArgs(req.MailboxID)...)
	insertArgs = append(insertArgs, budget.Args...)
	insert := oh.Exec(insertDepositSQL, insertArgs...)
	if req.ringStart() {
		insertArgs = append(insertArgs, doorID, req.MailboxID)
		insertArgs = append(insertArgs, oh.RingBudgetGate(doorID, req.MailboxID, nowMs).Args...)
		// MUTATION: the share not held in the commit — rings racing the read take it all.
		insertArgs = append(insertArgs, g.ringShareArgs(req.MailboxID)...)
		insert = oh.Exec(insertRingSQL, insertArgs...)
	} else if req.ringEnd() {
		insertArgs = append(insertArgs, doorID)
		insertArgs = append(insertArgs, oh.RingEndBudgetGate(doorID, req.MailboxID, nowMs).Args...)
		insertArgs = append(insertArgs, g.ringShareArgs(req.MailboxID)...)
		insert = oh.Exec(insertRingEndSQL, insertArgs...)
	}
	landed := oh.Cond{SQL: landedCond, Args: []interface{}{req.MailboxID, req.DepositID}}
	// Everything held to `landed` runs between the insert and the move of the
	// position (landedCond).
	ops := []oh.DBOp{
		oh.DepositBudgetPruneOp(doorID, nowMs),
		insert,
		oh.DepositBudgetStampOp(doorID, nowMs, landed),
		// MUTATION: not charged — the door's bound never binds.
		// MUTATION: charged after the position moved, on `next_seq - 1` — a racing
		//   request under the same id charges the door for the other's deposit.
		// MUTATION: charged one class whatever k — one door keeps 256 MiB.
		oh.Exec(chargeDoorSQL, append([]interface{}{req.MailboxID, chargeTag, k}, landed.Args...)...),
		// The deposit that takes a room of the mailbox past its high
		// mark sets the mailbox's mark, once per fill (oh.MailboxFillingMarkSQL),
		// after the charge so the door's counter counts it; its rows_affected 1
		// is this run's to tell the device. Never a condition of the deposit.
		// MUTATION: the mark not held to `landed` — a refused deposit tells.
		oh.MailboxFillingMarkOp(req.MailboxID, landed),
	}
	const fillingAt = 4
	if req.ringStart() {
		ops = append(ops, oh.RingBudgetPruneOps(doorID, req.MailboxID, nowMs)...)
		ops = append(ops, oh.RingBudgetStampOps(doorID, req.MailboxID, nowMs, landed)...)
	}
	if req.ringEnd() {
		ops = append(ops, oh.RingEndBudgetPruneOps(doorID, req.MailboxID, nowMs)...)
		ops = append(ops, oh.RingEndBudgetStampOps(doorID, req.MailboxID, nowMs, landed)...)
	}
	if token != nil {
		ops = append(ops, oh.Exec(spendTokenSQL,
			append([]interface{}{token.Hash, token.Epoch, doorID, nowMin}, landed.Args...)...))
	}
	ops = append(ops, oh.Exec(bumpSeqSQL, req.MailboxID, req.DepositID),
		oh.Query(landedSeqSQL, req.MailboxID, req.DepositID))
	const insertAt = 1
	res, err := oh.DBTransaction(ops)
	if err != nil {
		if oh.ConstraintFailedAt(err, insertAt) {
			// A deposit under the same id landed between the read and this
			// commit, which charged nothing: answered and charged as any
			// request under a held id.
			chargeRetry(req, token, doorID, kind, k, tokenArgs, nowMs)
			return
		}
		oh.AckDBError("mailbox-deposit: step:commit", err)
		return
	}
	if res.At(insertAt).RowsAffected == 1 {
		ackAccepted()
		wakeOwner(g.doors[0].UserID, req.MailboxID, res.At(len(ops)-1), push, req.Ring)
		// After the deposit's own wakes (a ring's trigger is out first): the
		// device is told its mailbox is filling, by this deposit alone.
		// MUTATION: told on every deposit above the mark — once per fill is the rule.
		if res.At(fillingAt).RowsAffected == 1 {
			oh.TellMailboxFilling("mailbox-deposit", req.MailboxID)
		}
		return
	}
	// Nothing inserted: something the gate reads moved after it was read.
	nameWhyNotLanded(req, token, doorID, k, nowMs)
}

type spendRow struct {
	DoorID        string `json:"door_id"`
	Uses          int    `json:"uses"`
	FirstSpentMin int64  `json:"first_spent_min"`
}

// codec is the intro token's VOPRF side, for oramahost's token helpers.
func codec() oh.IntroCodec {
	return oh.IntroCodec{Input: tokenInput, Hash: introvoprf.TokenHash, Evaluate: evaluateIntro,
		NonceBytes: introvoprf.NonceBytes, OutputBytes: introvoprf.OutputBytes}
}

// ringShaped: a ring carries a seal of the right shape and a known phase, and
// is never urgent and asks no wake (its push is the ring's own).
func ringShaped(r ringRequest, urgent bool, wake *string) bool {
	if urgent || wake != nil || !oh.IsRingSeal(r.R) {
		return false
	}
	return r.Phase == oh.RingPhaseStart || r.Phase == oh.RingPhaseEnd || r.Phase == oh.RingPhaseAnswer
}

// pushOf is how the owner is pushed for the deposit: the alert of an urgent
// one, the quiet wake asked for one that is not, or nothing. A `wake` that is
// not "quiet", or one beside `urgent: true`, is refused: a sender asking for
// two pushes, or for one this build does not know, decided nothing clear.
func pushOf(urgent bool, wake *string) (oh.MailboxPush, bool) {
	switch {
	case wake == nil && urgent:
		return oh.MailboxPushAlert, true
	case wake == nil:
		return oh.MailboxPushNone, true
	case *wake == oh.MailboxWakeQuiet && !urgent:
		return oh.MailboxPushQuiet, true
	}
	return oh.MailboxPushNone, false
}

// wakeOwner wakes the mailbox's account for the deposit that landed, at the
// position the commit read back, and pushes it as `push` says
// (oh.PublishMailboxWake) — a ring by its own trigger (oh.PublishMailboxRang).
// A commit that landed it and read nothing back is said and wakes nothing: the
// device's next poll finds the deposit.
func wakeOwner(owner, mailboxID string, read oh.DBOpResult, push oh.MailboxPush, ring *ringRequest) {
	var seqs []struct {
		Seq uint64 `json:"seq"`
	}
	if len(read.Rows) == 1 {
		if raw, err := json.Marshal(read.Rows); err == nil {
			_ = json.Unmarshal(raw, &seqs)
		}
	}
	if len(seqs) != 1 || seqs[0].Seq == 0 {
		oh.LogError("mailbox-deposit: step:wake the landed deposit did not read back")
		return
	}
	oh.PublishMailboxWake(owner, mailboxID, seqs[0].Seq, push)
	if ring != nil && ring.Phase != oh.RingPhaseAnswer {
		oh.PublishMailboxRang(mailboxID, seqs[0].Seq, ring.R, ring.Phase)
	}
}

// ackAccepted is the one answer of a deposit the mailbox holds: a landing and
// a retry of one alike. Nothing in it says which, or where.
func ackAccepted() {
	oh.AckOk(map[string]interface{}{"accepted": true})
}

// chargeRetry takes from the door what a landing would have, for a request
// under an id the mailbox holds already (its blob or another: the held deposit
// is left as it is), and answers as a landing: the door's budget, and
// on an intro door a use of the token. Nothing is inserted, woken or pushed. A
// commit that charged nothing is named from a fresh read of the gate.
func chargeRetry(req request, token *oh.IntroToken, doorID, kind string, k int, tokenArgs []interface{}, nowMs int64) {
	nowMin := nowMs / 60000
	held := []interface{}{req.MailboxID, req.DepositID}
	door := []interface{}{doorID, req.Cap.CapID, kind, nowMin, req.MailboxID, doorID}
	stampArgs := append([]interface{}{oh.DepositBudgetKey(doorID), nowMs / 60000 * 60000}, held...)
	stampArgs = append(stampArgs, door...)
	stampArgs = append(stampArgs, tokenArgs...)
	stampArgs = append(stampArgs, oh.DepositBudgetGate(doorID, nowMs).Args...)
	ops := []oh.DBOp{
		oh.DepositBudgetPruneOp(doorID, nowMs),
		oh.Exec(retryStampSQL, stampArgs...),
	}
	if token != nil {
		spendArgs := append([]interface{}{token.Hash, token.Epoch, doorID, nowMin}, held...)
		spendArgs = append(spendArgs, door...)
		spendArgs = append(spendArgs, tokenArgs...)
		ops = append(ops, oh.Exec(retrySpendSQL, spendArgs...))
	}
	res, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("mailbox-deposit: step:retry", err)
		return
	}
	if res.At(1).RowsAffected == 1 && (token == nil || res.At(2).RowsAffected == 1) {
		ackAccepted()
		return
	}
	nameWhyNotLanded(req, token, doorID, k, nowMs)
}

// gate is what steps 4-7 are judged from: the door, the mailbox's owner, the
// token's spend so far and whether the door's budget has room — and for a
// ring's start the door's ring flag, the mailbox's calls off and whether the
// ring budget has room — read in one batch, before the commit and again after
// one that inserted nothing.
type gate struct {
	ringStart bool
	ringEnd   bool
	// doorTag is the door's counter key in the mailbox (oh.DoorStoredTag), ringTag its rings'
	// (oh.RingStoredTag).
	doorTag string
	ringTag string
	// k is the deposit's size in classes (oh.AckUnlessDepositFramed), what it
	// weighs in every class room.
	k int
	// rooms are the bounds this deposit is judged against (oh.MailboxRoomsFor).
	rooms  oh.MailboxRooms
	doors  []oh.DoorRow
	owners []struct {
		UserID string `json:"user_id"`
	}
	spends []spendRow
	fits   []struct {
		Fits       int `json:"fits"`
		Full       int `json:"full"`
		DoorFull   int `json:"door_full"`
		SharedFull int `json:"shared_full"`
	}
	flags []struct {
		Rings    int `json:"rings"`
		RingsOff int `json:"rings_off"`
	}
	ringFits []struct {
		Fits int `json:"fits"`
		// ShareFull: the ring does not fit the mailbox's own bound and its door's share of the
		// reserve is spent (ringShareCond's negation).
		ShareFull int `json:"share_full"`
	}
}

// newGate is the gate of a request of k classes through the door of tag
// `doorTag`: a ring's start or end of a ring's size is judged against the rooms
// with the rings' reserve, every other deposit — a larger
// "ring" included (oh.RingReserveMaxClasses) — against the rooms
// alone.
func newGate(req request, doorTag, ringTag string, k int) gate {
	// MUTATION: no reserve — a call to a full mailbox never rings.
	// MUTATION: the reserve for every deposit — storage takes the room kept for rings.
	// MUTATION: the reserve for a ring of any class — eight 8-class "rings" empty it.
	ring := req.ringStart() || req.ringEnd()
	return gate{ringStart: req.ringStart(), ringEnd: req.ringEnd(), doorTag: doorTag, ringTag: ringTag,
		k: k, rooms: oh.MailboxRoomsFor(ring, k)}
}

// chargeTag is the counter this deposit is charged to: its door's rings' for a ring's start or
// end, its door's own for every other deposit.
func (g *gate) chargeTag() string {
	if g.ringStart || g.ringEnd {
		return g.ringTag
	}
	return g.doorTag
}

// ringShareArgs binds ringShareCond: the mailbox's own bound (no reserve), then the door's
// share of the reserve.
func (g *gate) ringShareArgs(mailboxID string) []interface{} {
	return []interface{}{g.rooms.BaseMailboxDeposits, g.k, g.rooms.BaseMailboxClasses, mailboxID,
		mailboxID, g.ringTag, g.rooms.ShareDeposits, g.k, g.rooms.ShareClasses}
}

// mailboxRoomArgs, doorRoomArgs and sharedRoomArgs bind the three rooms
// (mailboxRoomCond, doorRoomCond, sharedRoomSQL), the same for the gate's read
// and the commit's insert.
func (g *gate) mailboxRoomArgs(mailboxID string) []interface{} {
	return []interface{}{g.rooms.MailboxDeposits, g.k, g.rooms.MailboxClasses, mailboxID}
}

func (g *gate) doorRoomArgs(mailboxID string) []interface{} {
	return []interface{}{mailboxID, g.doorTag, g.ringTag, g.rooms.DoorDeposits, g.k, g.rooms.DoorClasses}
}

func (g *gate) sharedRoomArgs(mailboxID string) []interface{} {
	return []interface{}{g.rooms.SharedDeposits, g.k, g.rooms.SharedClasses, mailboxID}
}

func (g *gate) reads(req request, token *oh.IntroToken, doorID string, nowMs int64) []oh.DBOp {
	tokenArg := ""
	if token != nil {
		tokenArg = token.Hash
	}
	budget := oh.DepositBudgetGate(doorID, nowMs)
	ops := []oh.DBOp{
		oh.Query(oh.DoorRowSQL, doorID),
		oh.Query(mailboxOwnerSQL, req.MailboxID),
		oh.Query(spendSQL, tokenArg),
		oh.Query(`SELECT (`+budget.SQL+`) AS fits, NOT `+mailboxRoomCond+` AS full, NOT (`+doorRoomCond+
			`) AS door_full, NOT `+sharedRoomSQL+` AS shared_full`,
			append(append(append(append([]interface{}{}, budget.Args...), g.mailboxRoomArgs(req.MailboxID)...),
				g.doorRoomArgs(req.MailboxID)...), g.sharedRoomArgs(req.MailboxID)...)...),
	}
	if g.ringStart || g.ringEnd {
		ring := oh.RingBudgetGate(doorID, req.MailboxID, nowMs)
		if g.ringEnd {
			ring = oh.RingEndBudgetGate(doorID, req.MailboxID, nowMs)
		}
		ops = append(ops,
			oh.Query(ringFlagsSQL, req.MailboxID, doorID),
			oh.Query(`SELECT (`+ring.SQL+`) AS fits, NOT `+ringShareCond+` AS share_full`,
				append(append([]interface{}{}, ring.Args...), g.ringShareArgs(req.MailboxID)...)...))
	}
	return ops
}

func (g *gate) dests() []interface{} {
	d := []interface{}{&g.doors, &g.owners, &g.spends, &g.fits}
	if g.ringStart || g.ringEnd {
		d = append(d, &g.flags, &g.ringFits)
	}
	return d
}

// judge answers steps 4-7 from the reads and reports whether to go on.
// `verify` evaluates the token (the first judgement); the judgement after a
// commit asks only what the commit could have met moved.
func (g *gate) judge(req request, token *oh.IntroToken, doorID string, nowMs int64, verify bool) bool {
	nowMin := nowMs / 60000
	door, ok := oh.JudgeDoor(g.doors, req.Cap.CapID, nowMin, nil, "mailbox-deposit")
	if !ok {
		return false
	}
	if req.Ring != nil && door.Kind != oh.DoorKindContact {
		oh.AckError("RING_NEEDS_CONTACT", "only a contact's door rings", false)
		return false
	}
	if len(g.owners) != 1 || g.owners[0].UserID != door.UserID {
		oh.AckError("MAILBOX_NOT_BEHIND_DOOR", "this door does not open this mailbox", false)
		return false
	}
	if (g.ringStart || g.ringEnd) && !g.judgeRing(doorID, req.MailboxID, nowMs) {
		return false
	}
	switch door.Kind {
	case oh.DoorKindContact, oh.DoorKindQR:
		if token != nil {
			oh.AckError("INTRO_TOKEN_UNEXPECTED", "a contact door takes no intro token", false)
			return false
		}
	case oh.DoorKindIntro:
		if token == nil {
			oh.AckError("INTRO_TOKEN_REQUIRED", "an intro door takes an intro token", false)
			return false
		}
		if verify && !oh.AckUnlessIntroTokenGenuine(*token, codec(), nowMs, "mailbox-deposit") {
			return false
		}
		if len(g.spends) > 0 && !spendLeft(g.spends[0], doorID, nowMin) {
			oh.AckError("INTRO_TOKEN_SPENT", "the intro token is spent", false)
			return false
		}
	}
	if len(g.fits) != 1 {
		oh.LogError("mailbox-deposit: step:budget_read no row")
		oh.AckError("STORAGE_ERROR", "the door's budget could not be read", true)
		return false
	}
	if g.fits[0].Fits == 0 {
		retryAfter, err := oh.DepositBudgetRetryAfter(doorID, nowMs)
		if err != nil {
			oh.AckDBError("mailbox-deposit: step:budget_read", err)
			return false
		}
		oh.AckReason("RATE_LIMITED", oh.ReasonDoorDepositBudget, true, map[string]interface{}{"retry_after": retryAfter})
		return false
	}
	// The mailbox's room and the door's room in it: what drains either is the device reading, not a moment's wait. ONE
	// name for both, so a sender cannot tell its door's bound from the
	// mailbox's; the same for a landing and a retry under a held id.
	// MUTATION: not judged — a contact piles deposits on an absent device without end.
	// MUTATION: the door's bound named apart — a sender learns its door is the one full.
	// MUTATION: the shared doors' bound not judged — strangers take the mailbox from contacts.
	shared := door.Kind != oh.DoorKindContact && g.fits[0].SharedFull != 0
	// MUTATION: the door's share of the rings' reserve not judged — one contact's rings fill it.
	share := (g.ringStart || g.ringEnd) && len(g.ringFits) == 1 && g.ringFits[0].ShareFull != 0
	if g.fits[0].Full != 0 || g.fits[0].DoorFull != 0 || shared || share {
		oh.AckError("MAILBOX_FULL", "the device's mailbox holds all it may", false)
		return false
	}
	return true
}

// judgeRing answers a ring's start or end from the reads. A start: the door
// rings and the mailbox takes calls (else CALL_DECLINED_BY_RECIPIENT, one name
// for both), and the ring budget has room (else RATE_LIMITED
// `door_ring_budget`). An end: the door rings (the same name), and the ring-end
// budget has room (else RATE_LIMITED `door_ring_end_budget`).
func (g *gate) judgeRing(doorID, mailboxID string, nowMs int64) bool {
	if len(g.flags) != 1 || len(g.ringFits) != 1 {
		oh.LogError("mailbox-deposit: step:ring_read no row")
		oh.AckError("STORAGE_ERROR", "the ring's gate could not be read", true)
		return false
	}
	// MUTATION: an end judged by no flag — any door holder's high-priority push.
	if g.flags[0].Rings != 1 || (g.ringStart && g.flags[0].RingsOff != 0) {
		oh.AckError("CALL_DECLINED_BY_RECIPIENT", "the call cannot ring", false)
		return false
	}
	if g.ringFits[0].Fits == 0 {
		retry, reason := oh.RingBudgetRetryAfter, oh.ReasonDoorRingBudget
		if g.ringEnd {
			retry, reason = oh.RingEndBudgetRetryAfter, oh.ReasonDoorRingEndBudget
		}
		retryAfter, err := retry(doorID, mailboxID, nowMs)
		if err != nil {
			oh.AckDBError("mailbox-deposit: step:ring_budget_read", err)
			return false
		}
		oh.AckReason("RATE_LIMITED", reason, true, map[string]interface{}{"retry_after": retryAfter})
		return false
	}
	return true
}

// spendLeft: a token spent before may pay again only on the same door, with
// uses left, within its window (spec D6).
func spendLeft(s spendRow, doorID string, nowMin int64) bool {
	return s.DoorID == doorID && s.Uses < oh.IntroTokenMaxUses && s.FirstSpentMin+oh.IntroTokenWindowMin > nowMin
}

// nameWhyNotLanded reads the gate again after a commit that inserted nothing,
// and answers what holds now, each fact by its own name. A gate that passes
// again on the read is the state moving back between the commit and the read:
// said as a retryable failure (the same deposit may be sent again, and dedups).
func nameWhyNotLanded(req request, token *oh.IntroToken, doorID string, k int, nowMs int64) {
	refundKey, reason := oh.MailboxRefundKey()
	if reason != "" {
		oh.AckMailboxRefundKeyRefusal(reason)
		return
	}
	g := newGate(req, oh.DoorStoredTag(refundKey, doorID), oh.RingStoredTag(refundKey, doorID), k)
	if err := oh.DBQueryBatchInto(g.reads(req, token, doorID, nowMs), g.dests()); err != nil {
		oh.AckDBError("mailbox-deposit: step:reread", err)
		return
	}
	if !g.judge(req, token, doorID, nowMs, false) {
		return
	}
	oh.LogError("mailbox-deposit: step:commit inserted nothing and the gate holds again")
	oh.AckError("STORAGE_ERROR", "the deposit did not land; send it again", true)
}
