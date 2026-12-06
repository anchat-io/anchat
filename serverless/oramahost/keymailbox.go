package oramahost

import (
	"strconv"
	"strings"
)

// A DEVICE'S KEY MAILBOX IS BOUNDED.
//
// `archive_key_shares` is a per-device mailbox (the only key mailbox the server
// holds: a private group's sender keys are deposits through doors,
// migration 0212): a member deposits a key sealed to a device, the device
// fetches its rows and acks them away. Nothing bounded what went in or what came out, so a member —
// or a stranger who had only asked to join — could address envelope after large
// envelope to a victim's device id, and the victim's fetch, which read the whole
// mailbox at once, timed out: that device never got a group's or a room's keys
// again. Four bounds, each on the side it protects:
//
//   - an envelope is at most the largest control envelope (MaxSealedShareBytes):
//     every call bound is derived from that size already (wire-sizes-codegen);
//   - it is addressed only to a standing device of a current participant
//     (KeyMailboxRecipient), never to any device id the sender names;
//   - each deposit call is charged to the sender's account (AckKeyMailboxBudgetSpent);
//   - a fetch is served in pages (KeyMailboxPageRows) behind a cursor, so a
//     mailbox of any size is read in bounded answers and a page of rows the
//     device keeps (waiting for a sender's roster) cannot hide the next.

// MaxSealedShareBytes is the most a sealed archive
// share may be, as the base64 text the call carries: the largest control
// envelope, the size every deposit bound is derived from.
const MaxSealedShareBytes = MaxControlEnvelopeBase64

// The deposit budget. An honest device spends one call per archive hand-over,
// so a rotation of a large public group is a handful of calls; this leaves that room
// many times over and bounds a script. Starting values, configuration, not
// protocol.
const (
	// KeyMailboxDepositsPerHour: deposit calls an account may make in any rolling hour.
	KeyMailboxDepositsPerHour = 300
	// keyMailboxDepositsPerDay: the day window the shared statement also counts.
	keyMailboxDepositsPerDay = 2000
)

// ReasonKeyMailboxBudget — the reason of a RATE_LIMITED key deposit, with
// `retry_after` (seconds) in the details. Retryable: the outbox sends it again.
const ReasonKeyMailboxBudget = "key_mailbox_budget"

// keyMailboxRowKey: the budget lives in the lookup table under a key of its own,
// like the gift and block budgets (user ids are UUIDs, so no id spells it).
func keyMailboxRowKey(userID string) string { return "archivekeymail:" + userID }

// KeyMailboxBudgetRowKey is the caller_user_id the deposit budget's rows carry,
// for the vanish that deletes them with the account.
func KeyMailboxBudgetRowKey(userID string) string { return keyMailboxRowKey(userID) }

// AckKeyMailboxBudgetSpent charges one deposit call to the account and reports
// true when it may go on; over budget it has answered RATE_LIMITED with
// `retry_after`, a host failure as one.
func AckKeyMailboxBudgetSpent(userID, context string) bool {
	now := NowMillis()
	key := keyMailboxRowKey(userID)
	args := []interface{}{key, now, key, now - userLookupHourMs, KeyMailboxDepositsPerHour,
		key, now - userLookupDayMs, keyMailboxDepositsPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{KeyMailboxDepositsPerHour}, keyMailboxDepositsPerDay, now)
	return ackBudget(context+": step:budget_failed", ReasonKeyMailboxBudget, retryAfter, allowed, err)
}

// KeyMailboxRecipientSQL holds when the device is a standing device (its
// credential is here, and its account has not revoked it) of a current
// participant of the conversation that is not a join request. An invitee is
// one: its admission link already names it in the group's chain, and the keys
// a member sealed to the chain's devices are owed to it when it accepts. A
// requester was never admitted and is owed nothing. Args: the device, the
// conversation.
//
// One line, each term once: it is written once per envelope of a call, and the
// derived bound counts what a call's statements weigh (WirePerEntryOverheadBytes).
// The requester term is JoinRequestRowSQL's, negated, on one line:
// tests/specs/archivekey-mailbox-sql holds it to that on every row shape.
const KeyMailboxRecipientSQL = `EXISTS (SELECT 1 FROM device_credentials rdc ` +
	`JOIN conversation_participants rp ON rp.user_id = rdc.user_id ` +
	`WHERE rdc.device_id = ? AND rp.conversation_id = ? AND rp.left_at IS NULL ` +
	`AND (COALESCE(rp.requested_by, '') != rp.user_id ` +
	`OR COALESCE(rp.acceptance_status, 'ACCEPTED') NOT IN ('PENDING', 'DECLINED')) ` +
	`AND NOT EXISTS (SELECT 1 FROM revoked_devices rv WHERE rv.user_id = rdc.user_id AND rv.device_id = rdc.device_id))`

// KeyMailboxSenderSQL holds when the user is an accepted, current participant
// of the conversation: who may deposit a key in it (a join request or a pending
// invitation holds a participant row, and is no member). MemberStands as a
// constant, for the statements that bind it inline, on one line for the same
// reason. Args: the conversation, the user.
const KeyMailboxSenderSQL = `EXISTS (SELECT 1 FROM conversation_participants ` +
	`WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND ` + AcceptedMemberSQL + `)`

// ReasonNotAKeyRecipient names an envelope addressed to a device that is not a
// standing device of a current participant.
const ReasonNotAKeyRecipient = "not_a_key_recipient"

// KeyMailboxPageRows is the most rows one fetch answers: a hundred envelopes
// of at most MaxSealedShareBytes, about 1.3 MB.
const KeyMailboxPageRows = 100

// KeyMailboxCursor is the position after a served row, as the fetch's
// `next_cursor` says it: its `created_at` and its rowid, which together order a
// mailbox as it was written.
func KeyMailboxCursor(createdAt, rowID int64) string {
	return strconv.FormatInt(createdAt, 10) + "." + strconv.FormatInt(rowID, 10)
}

// ParseKeyMailboxCursor reads a cursor KeyMailboxCursor wrote; "" is the start
// of the mailbox (-1, -1). ok=false for anything else.
func ParseKeyMailboxCursor(cursor string) (createdAt, rowID int64, ok bool) {
	if cursor == "" {
		return -1, -1, true
	}
	parts := strings.Split(cursor, ".")
	if len(parts) != 2 {
		return 0, 0, false
	}
	at, err1 := strconv.ParseInt(parts[0], 10, 64)
	id, err2 := strconv.ParseInt(parts[1], 10, 64)
	if err1 != nil || err2 != nil || at < 0 || id < 0 {
		return 0, 0, false
	}
	return at, id, true
}

// ShareHidesWantSQL holds when an unacked share answers the want aliased `w` (its key, to its
// device) and that share's SENDER STILL STANDS: an accepted, current member of the conversation's
// group (a room's: its parent group's, as the governing conversation is read everywhere), from a
// device it recorded (`sender_device_id`, migration 0337) that its account has not removed.
//
// A want answered by an unacked share is not served to other holders: its
// recipient closes it with the ack, or asks again. But the recipient keeps a share waiting,
// unacked, while it cannot judge the sender, and it never can once the sending device was removed
// or the sender left or vanished: the share hid the want from every holder for good, and the
// member's messages under that key stayed shut. A share of a sender that does
// not stand hides nothing; one with no recorded device (written before 0337) cannot be judged
// standing, and hides nothing either. No args: every term is bound to `w`.
//
// The two want reads (`archivekey.wants`, `archivekey.wants-pending`) ask it as `NOT` this, so
// "who may hand the key out" is one rule there.
const ShareHidesWantSQL = `EXISTS (SELECT 1 FROM archive_key_shares s
	                 WHERE s.conversation_id = w.conversation_id
	                   AND s.key_id = w.key_id
	                   AND s.recipient_device_id = w.requester_device_id
	                   AND s.sender_device_id IS NOT NULL
	                   AND EXISTS (SELECT 1 FROM conversation_participants sp
	                                WHERE sp.conversation_id = COALESCE(
	                                        (SELECT gr.parent_group_id FROM group_rooms gr
	                                          WHERE gr.conversation_id = s.conversation_id),
	                                        s.conversation_id)
	                                  AND sp.user_id = s.sender_user_id
	                                  AND sp.left_at IS NULL
	                                  AND COALESCE(sp.acceptance_status, 'ACCEPTED') = 'ACCEPTED')
	                   AND NOT EXISTS (SELECT 1 FROM revoked_devices srd
	                                    WHERE srd.user_id = s.sender_user_id
	                                      AND srd.device_id = s.sender_device_id))`
