package oramahost

import "fmt"

// A MAILBOX THAT IS FILLING TELLS ITS DEVICE, ONCE.
//
// A mailbox's rooms are bounded (mailboxbudget.go): past one, a deposit is
// refused MAILBOX_FULL and its sender retries on its backoff. A device that is
// not draining its mailbox (a phone left closed, a stream blocked, an app that
// cannot reach the network) would learn of it only from the senders' failures.
// So when a deposit takes ANY room of the mailbox past its high mark, the
// mailbox's own device is told once: a `mailbox.filling` wake (`{v, type, t}`,
// worded on the device: "Messages are waiting for you. Open AnChat to receive
// them.").
//
// ONCE PER FILL: `mailboxes.filling` (server migration 0317) is set by the
// deposit's own commit, held to the deposit landing, only while it is 0 — the
// statement's rows_affected 1 is "this deposit crossed", and only that
// deposit's run sends the wake. Staying above sends nothing more. The ack and
// the prune clear it when EVERY room is back under its low mark; crossing again
// after that sends again. A mark whose wake was not delivered (its topic could
// not be read, the wake not built, the transport failed, no device took it) is
// given back, so the next deposit above the mark tries again: the mark says the
// device was TOLD, never only that a send was tried. A device that named no
// push topic keeps it (there is nothing to send to, said by name; naming a
// topic is the device's own step, and its next deposit is told then only after
// the mailbox drains and fills again).
//
// RINGS ARE NEVER HELD UP: the wake is sent after the deposit's own wakes (a
// ring's trigger is published first), and the mark is one more statement of a
// commit that lands or refuses on its own conditions, never a condition of it.

// The marks, in percent of each room's bound: the high mark a deposit crosses
// to tell the device, the low mark every room must be under to tell it again.
// Configuration.
const (
	MailboxFillingHighPercent = 75
	MailboxFillingLowPercent  = 50
)

// fillingMark is `percent` of `bound`.
func fillingMark(bound, percent int) int { return bound * percent / 100 }

// mailboxRoomsAtSQL holds for the mailbox `mailboxes.mailbox_id` when one of
// its rooms has reached `%` of its bound: a door's counters (oramahost/
// mailboxrefund.go: a door's deposits and its rings are two counters, each
// judged), the mailbox's own deposits and classes, the shared doors' (intro,
// QR) together.
//
// CHEAP WHILE FAR FROM ANY MARK (it runs in every deposit's commit while the
// mailbox is unmarked). The door rooms are the counters themselves, one range of
// `mailbox_door_stored` (a row per door of the mailbox). The other two rooms are
// counted over the mailbox's deposits, which may hold 100,000 rows: they are
// counted ONLY when the same counters, summed, say a room could be at its mark.
// Every deposit that lands is charged to one counter of its mailbox (its door's
// or its door's rings', in its own commit, mailbox-deposit's chargeDoorSQL) and
// lowered by its refund when it is deleted, so the sum of a mailbox's counters
// is never under what it stores, and the shared doors' deposits are some of
// them: a sum under the smaller of the two rooms' marks (the shared doors') means
// no room counted from the deposits can be at its mark, and nothing is counted.
// SQLite evaluates OR and AND left to right and stops at the first that
// decides; the counts are the exact judgement whenever they run. Args (one mark,
// built by fillingArgs): the door's deposits and classes, the counters' gate in
// deposits and classes, the mailbox's deposits and classes, the shared doors'
// deposits and classes.
const mailboxRoomsAtSQL = `(EXISTS (SELECT 1 FROM mailbox_door_stored ds
	      WHERE ds.mailbox_id = mailboxes.mailbox_id AND (ds.stored >= ? OR ds.classes >= ?))
	   OR ((SELECT COALESCE(SUM(ds.stored), 0) >= ? OR COALESCE(SUM(ds.classes), 0) >= ?
	          FROM mailbox_door_stored ds WHERE ds.mailbox_id = mailboxes.mailbox_id)
	       AND ((SELECT COUNT(*) >= ? OR COALESCE(SUM(size_class), 0) >= ?
	               FROM deposits d WHERE d.mailbox_id = mailboxes.mailbox_id)
	         OR (SELECT COUNT(*) >= ? OR COALESCE(SUM(size_class), 0) >= ?
	               FROM deposits d WHERE d.mailbox_id = mailboxes.mailbox_id AND d.door_kind IN ('intro', 'qr')))))`

// fillingArgs are mailboxRoomsAtSQL's arguments at `percent` of every bound.
// The counters' gate is the smaller of the two counted rooms' marks, in each
// unit: under it, neither can be at its mark.
func fillingArgs(percent int) []interface{} {
	mailboxDeposits, mailboxClasses := fillingMark(MailboxStoredMax, percent), fillingMark(MailboxStoredClassesMax, percent)
	sharedDeposits, sharedClasses := fillingMark(SharedDoorsStoredMax, percent), fillingMark(SharedDoorsClassesMax, percent)
	return []interface{}{
		fillingMark(DoorStoredMax, percent), fillingMark(DoorStoredClassesMax, percent),
		minInt(mailboxDeposits, sharedDeposits), minInt(mailboxClasses, sharedClasses),
		mailboxDeposits, mailboxClasses,
		sharedDeposits, sharedClasses,
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// MailboxFillingMarkSQL sets the mark of a mailbox one of whose rooms reached
// its high mark, only while it is not set, and only where `landed` (the
// deposit this commit inserted is there; its SQL and args follow). Args: the
// mailbox, the high marks (fillingArgs), then landed's.
const MailboxFillingMarkSQL = `UPDATE mailboxes SET filling = 1
	 WHERE mailbox_id = ? AND filling = 0 AND ` + mailboxRoomsAtSQL

// MailboxFillingMarkOp is MailboxFillingMarkSQL for a deposit into `mailboxID`,
// held to `landed`. Its rows_affected 1 is "this deposit crossed".
func MailboxFillingMarkOp(mailboxID string, landed Cond) DBOp {
	args := append([]interface{}{mailboxID}, fillingArgs(MailboxFillingHighPercent)...)
	args = append(args, landed.Args...)
	return Exec(MailboxFillingMarkSQL+` AND `+landed.SQL, args...)
}

// MailboxFillingClearSQL clears the mark of every marked mailbox none of whose
// rooms is at its low mark any more (`mailbox_id = ?` or every one when the
// first two args are ”): the ack's, for its mailbox, and the prune's, for all.
// Args: the mailbox twice (” twice for all), the low marks (fillingArgs).
const MailboxFillingClearSQL = `UPDATE mailboxes SET filling = 0
	 WHERE filling = 1 AND (? = '' OR mailbox_id = ?) AND NOT ` + mailboxRoomsAtSQL

// MailboxFillingClearOp is MailboxFillingClearSQL for `mailboxID` ("" for
// every marked mailbox).
func MailboxFillingClearOp(mailboxID string) DBOp {
	args := append([]interface{}{mailboxID, mailboxID}, fillingArgs(MailboxFillingLowPercent)...)
	return Exec(MailboxFillingClearSQL, args...)
}

// mailboxFillingUnmarkSQL gives a mark back that could not be sent for (the
// transport failed): the next deposit that finds a room above its mark tries
// again. Args: the mailbox.
const mailboxFillingUnmarkSQL = `UPDATE mailboxes SET filling = 0 WHERE mailbox_id = ? AND filling = 1`

// mailboxAlertTopicSQL reads the mailbox's own device's alert topic and tag.
// Args: the mailbox.
const mailboxAlertTopicSQL = `SELECT push_topic_id, push_provider, push_tag FROM mailboxes WHERE mailbox_id = ?`

// The outcomes of TellMailboxFilling, by name.
const (
	FillingSent         = "sent"
	FillingNoTopic      = "no_topic"
	FillingNotDelivered = "not_delivered"
	FillingGivenBack    = "given_back"
	FillingFailed       = "failed"
)

// TellMailboxFilling sends the `mailbox.filling` wake to the mailbox's own
// device, for the deposit whose commit set the mark (`who` names the caller in
// the log). Every outcome but `sent` and `no_topic` gives the mark back
// (`given_back`, `not_delivered`, `failed`); a device that named no topic keeps
// it. Every outcome is logged by name, with no mailbox and no tag.
func TellMailboxFilling(who, mailboxID string) string {
	var rows []struct {
		TopicID  string `json:"push_topic_id"`
		Provider string `json:"push_provider"`
		Tag      string `json:"push_tag"`
	}
	if err := DBQueryV2(mailboxAlertTopicSQL, []interface{}{mailboxID}, &rows); err != nil {
		LogError(who + ": mailbox_filling step:read_topic " + err.Error())
		giveFillingBack(who, mailboxID)
		return FillingGivenBack
	}
	if len(rows) != 1 || rows[0].TopicID == "" || !IsPushAlertProvider(rows[0].Provider) || !IsPushTag(rows[0].Tag) {
		LogInfo(who + ": mailbox_filling no_topic: the device named no push topic; the mark stays")
		return FillingNoTopic
	}
	out, err := SendTopicWake(who, rows[0].TopicID, rows[0].Provider,
		Wake{Type: WakeMailboxFilling, Tag: rows[0].Tag}, WakeOpts{})
	switch {
	case err != nil:
		LogError(who + ": mailbox_filling not built: " + err.Error())
		giveFillingBack(who, mailboxID)
		return FillingFailed
	case out.TransportErrors > 0:
		giveFillingBack(who, mailboxID)
		return FillingGivenBack
	case out.Succeeded > 0:
		LogInfo(who + ": mailbox_filling sent")
		return FillingSent
	}
	LogInfo(fmt.Sprintf("%s: mailbox_filling not_delivered lapsed=%d", who, out.TopicLapsed))
	giveFillingBack(who, mailboxID)
	return FillingNotDelivered
}

func giveFillingBack(who, mailboxID string) {
	if _, err := DBExecuteV2(mailboxFillingUnmarkSQL, []interface{}{mailboxID}); err != nil {
		LogError(who + ": mailbox_filling step:give_back " + err.Error())
		return
	}
	LogInfo(who + ": mailbox_filling given_back: the next deposit tries again")
}
