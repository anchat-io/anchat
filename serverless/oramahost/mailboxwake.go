package oramahost

// A DEPOSIT WAKES ITS MAILBOX'S ACCOUNT.
//
// After a deposit lands, mailbox-deposit tells the owner, never the sender:
//
//   - a WAKE on the owner's own topic `user/<owner>/mailbox` (type `deposit`,
//     the mailbox's position as its seq, the mailbox id): a foreground device
//     of the account pulls its mailbox, another device ignores a wake for a
//     mailbox not its own. Only the account may subscribe to it (TopicAccess:
//     every `user/<uid>/…` is that user's alone);
//   - for an URGENT deposit only, a TRIGGER on `mailbox:deposited` (the
//     mailbox id, and the deposit's position as its seq), for
//     mailbox-push-handler, which pushes the account for every one. Pubsub
//     delivers at least once, so the handler claims the position before it
//     pushes (MailboxPushClaimSQL): a trigger delivered twice pushes once.
//
// THE SENDER'S `urgent` BIT DECIDES THE PUSH. It was removed once: a bit the
// sender sets outside the seal is a stated leak of what the deposit is. It is
// back as an interim measure: without it an iPhone shows "New message" for a receipt, a hand-over
// or a declined request, because its notification extension may not drop a
// notification until Apple grants the filtering entitlement. The sender sets
// it exactly when the deposit tells its person something (a message, a
// request, an accept). A non-urgent deposit still wakes a connected device,
// and is pulled at the device's next pull (connect, foreground, the next
// push). The bit is kept nowhere but in the push claim's mark (below), and no
// log line carries it. Calls keep their own VoIP path.
//
// EVERY URGENT DEPOSIT PUSHES. There used to be one push per batch of
// unacknowledged deposits (`mailbox_seq.push_armed`, re-armed by the ack): an
// iPhone cannot acknowledge its mailbox while the app is closed, so after one
// push its second message did not ring until the app was opened. The gate
// existed to keep controls and bursts from flooding a phone; now that only a
// message, a request or an accept reaches the push at all, it had no job left
// (migration 0210 drops the column).
//
// Both are published after the commit, unrecorded: a lost wake costs at most
// the device's next poll (every 60 s in the foreground), a lost trigger
// the push of that one deposit (the next urgent deposit pushes as always).
//
// A QUIET WAKE (`wake: "quiet"` beside `urgent: false`). A deposit that tells
// its person nothing may still have to reach a device that is behind: an own
// device's read receipt, so the sibling takes down the notification of a chat
// read elsewhere (a backgrounded phone is not connected and never hears the
// mailbox topic). Its trigger names the mailbox and `wake: "quiet"`, and the
// handler sends the deposit wake in the background (oramahost.WakeOpts
// Background: an APNs content-available push, the Android wake marked
// `background`): the device pulls and shows nothing for it. It is held under a
// lower ceiling of the same push budget (mailboxpush.go), so reads never spend
// the pushes a message needs. Like `urgent`, the bit is never logged; at rest
// it leaves the claim's mark and the budget's minute stamps, nothing more.

// MailboxWakeEvent is the type of the wake on the owner's mailbox topic.
const MailboxWakeEvent = "deposit"

// MailboxWakeTopic is the owner's mailbox topic.
func MailboxWakeTopic(userID string) string { return "user/" + userID + "/mailbox" }

// MailboxDepositedTopic is the static topic mailbox-push-handler is triggered
// by (serverless/triggers.json).
const MailboxDepositedTopic = "mailbox:deposited"

// MailboxDepositedEvent is the trigger's event type.
const MailboxDepositedEvent = "mailbox.deposited"

// MailboxPush is how a deposit's account is pushed: not at all, with the
// alert of an urgent deposit, or with a quiet (background) wake.
type MailboxPush int

const (
	MailboxPushNone MailboxPush = iota
	MailboxPushAlert
	MailboxPushQuiet
)

// MailboxWakeKey / MailboxWakeQuiet: the trigger's id that asks for a quiet
// wake (absent for an urgent deposit's push).
const (
	MailboxWakeKey   = "wake"
	MailboxWakeQuiet = "quiet"
)

// PublishMailboxWake publishes the owner's wake for a deposit at `seq` in
// `mailboxID`, and, when the deposit is pushed, the push trigger (naming a
// quiet wake as such). Each failure is said, never fails the deposit (it
// landed).
func PublishMailboxWake(ownerUserID, mailboxID string, seq uint64, push MailboxPush) {
	ids := map[string]string{"mailbox_id": mailboxID}
	if !PublishWake(MailboxWakeTopic(ownerUserID), MailboxWakeEvent, seq, ids) {
		LogError("mailbox-deposit: step:wake not published")
	}
	switch push {
	case MailboxPushAlert:
	case MailboxPushQuiet:
		ids = map[string]string{"mailbox_id": mailboxID, MailboxWakeKey: MailboxWakeQuiet}
	default:
		return
	}
	if !PublishWake(MailboxDepositedTopic, MailboxDepositedEvent, seq, ids) {
		LogError("mailbox-deposit: step:push_trigger not published")
	}
}

// MailboxPushClaimSQL claims the push of the deposit at a position: it affects
// one row only for a position above every one already pushed, and raises the
// mark to it. So a trigger delivered again pushes nothing, and neither does a
// trigger that arrives after a later deposit's push (that push already told
// the device to pull, this deposit included). The mark is the one trace of the
// urgent bit at rest: the position of the mailbox's newest urgent deposit,
// overwritten, with no time. Args: the position, the mailbox, the position.
const MailboxPushClaimSQL = `UPDATE mailbox_seq SET pushed_seq = ? WHERE mailbox_id = ? AND pushed_seq < ?`

// A RING. A 1:1 call's ring, and its end,
// is a deposit through the callee's contact door that carries the ring seal
// `r` beside it (`mailbox.deposit {ring: {r, phase}}`). The deposit wakes the
// owner like any other (and is never `urgent`); its push is the RING's: a
// trigger on `mailbox:rang` naming the mailbox, the deposit's position, `r`
// and the phase, for mailbox-push-handler, which claims THAT deposit's push
// (`mailbox_rings`, one row per ring deposit pushed, never the deposit's
// `pushed_seq`) and sends the ring wake to the device's topic. `r` lives in the trigger alone:
// it is never stored, and no log line carries it.

// MailboxRangTopic is the static topic mailbox-push-handler is triggered by
// for a ring (serverless/triggers.json).
const MailboxRangTopic = "mailbox:rang"

// MailboxRangEvent is the ring trigger's event type.
const MailboxRangEvent = "mailbox.rang"

// The phases of a ring deposit: it starts ringing; it stops (the caller
// cancelled, another device took the call); or it is the callee's answer,
// stored as well as relayed so a
// caller's device that missed the relay pulls it. Start and end are pushed
// (the ring trigger); an answer wakes the owner's connected device like any
// deposit and pushes nothing: the caller's device is the one calling.
const (
	RingPhaseStart  = "start"
	RingPhaseEnd    = "end"
	RingPhaseAnswer = "answer"
)

// The ring trigger's ids beside `mailbox_id`.
const (
	MailboxRangSealKey  = "r"
	MailboxRangPhaseKey = "phase"
)

// PublishMailboxRang publishes the ring trigger of the deposit at `seq` in
// `mailboxID`. A failure is said, never fails the deposit (it landed): the
// owner's wake went, and a connected device pulls the ring.
func PublishMailboxRang(mailboxID string, seq uint64, ring, phase string) {
	ids := map[string]string{"mailbox_id": mailboxID, MailboxRangSealKey: ring, MailboxRangPhaseKey: phase}
	if !PublishWake(MailboxRangTopic, MailboxRangEvent, seq, ids) {
		LogError("mailbox-deposit: step:ring_trigger not published")
	}
}

// MailboxRingClaimSQL claims the ring push of the deposit at a position: one
// row per (mailbox, position) in `mailbox_rings`, inserted once. A trigger
// delivered again pushes nothing; a later urgent deposit's push cannot take a
// ring's claim, nor a ring a message's. The claim is PER DEPOSIT, never a
// high-water mark: with a mark, a ring end at a higher
// position whose trigger ran first made a real ring below it `already_rung`.
// The rows live an hour (prune-ring-stamps, RingClaimsPruneSQL). A mailbox that
// is gone claims nothing. Args: the mailbox, the position, the minute, the
// mailbox.
const MailboxRingClaimSQL = `INSERT INTO mailbox_rings (mailbox_id, seq, rung_min)
  SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM mailbox_seq WHERE mailbox_id = ?)
  ON CONFLICT(mailbox_id, seq) DO NOTHING`

// A RELAYED CALL FRAME. Every frame of a 1:1
// call after its ring (an answer, ICE, the end) goes through the other party's
// door as `mailbox.relay`: checked like a deposit, never stored, published on
// the door's account's mailbox topic as a wake of this type, carrying the
// mailbox it is for and the sealed blob. A device not connected misses it (a
// ring's end that must reach a closed app is a deposit instead).
const MailboxRelayEvent = "relay"
