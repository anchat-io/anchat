package oramahost

import "encoding/base64"

// A MAILBOX'S PEEK KEY (the iPhone's notification extension;
// migration 0209).
//
// An iPhone's Notification Service Extension runs when a deposit's push
// arrives, with the app not running. It must read what waits in its device's
// mailbox to say what arrived — and it must not use the account's session:
// the extension and the app renewing one refresh token rotate each other out.
// So the device mints an Ed25519 key pair for this purpose only and registers
// the public half with its mailbox (`mailbox.register`, `mailboxes.peek_pub`).
//
// `mailbox-peek` is public and has no caller. The whole credential is a
// signature by the mailbox's peek key over
//
//	CanonicalBytes(LabelMailboxPeek, mailbox_id, after_seq, at_min)
//
// where `at_min` is the signer's clock as a unix minute, believed within
// MailboxPeekWindowMin of the host's. Every field the request acts on is
// signed, so a request cannot be turned into one for another mailbox or
// another position. Inside the window a captured request can be sent again:
// it reads the same sealed page, which is what the first did.
//
// WHAT THE KEY CAN DO: read a page of that one mailbox (sealed deposits, which
// it cannot open without the device's delivery keys). It writes nothing: it
// cannot acknowledge, deposit, or reach any op of the account.

// LabelMailboxPeek is the first field of the bytes a peek signs.
const LabelMailboxPeek = "anchat-mailbox-peek-v1"

// MailboxPeekWindowMin: how far, either way, a peek's `at_min` may lie from
// the host's minute. Wide enough for a phone's clock, narrow enough that a
// captured request stops working. Configuration.
const MailboxPeekWindowMin = 5

// MailboxPeeksPerHour / MailboxPeeksPerDay: what one mailbox's peek key may
// read. A peek answers a push, and every urgent deposit pushes: a phone in a busy day peeks a few hundred times. Starting values, configuration, not protocol: change
// them here, in one place.
const (
	MailboxPeeksPerHour = 120
	MailboxPeeksPerDay  = 1000
)

// ReasonMailboxPeekBudget — the reason of a RATE_LIMITED peek, with
// `retry_after` (seconds).
const ReasonMailboxPeekBudget = "mailbox_peek_budget"

// MailboxPeekRefusal is the one message of every refusal of a peek's
// credential (AUTH_FORBIDDEN): no such mailbox, a mailbox with no peek key, a
// signature that does not verify, a minute outside the window. One answer for
// the four, so the function never says which mailbox ids exist.
const MailboxPeekRefusal = "the peek was refused"

// MailboxPeekKeySQL reads a mailbox's peek key. Args: the mailbox.
const MailboxPeekKeySQL = `SELECT peek_pub FROM mailboxes WHERE mailbox_id = ?`

// MailboxPeekBudgetKey is a mailbox's peek budget in user_lookups. It begins
// with the deposit budget's `dep:`, so mailbox-prune's pass over that prefix
// range removes its stamps once they are past the day window: a mailbox that
// went with its device is never peeked again, and nothing else would remove
// them. Mailbox ids are hex, so no id spells a prefix.
func MailboxPeekBudgetKey(mailboxID string) string { return "dep:peek:" + mailboxID }

// AckMailboxPeekBudgetSpent charges one peek to the mailbox and reports true
// when it may go on; over budget it has answered RATE_LIMITED
// `mailbox_peek_budget` with `retry_after`, a host failure as one. Call it
// only after the signature verified: whoever cannot sign must not be able to
// spend a device's budget.
func AckMailboxPeekBudgetSpent(mailboxID string) bool {
	retryAfter, allowed, err := spendUnits(MailboxPeekBudgetKey(mailboxID), 1,
		MailboxPeeksPerHour, MailboxPeeksPerDay)
	return ackBudget("mailbox-peek: step:budget_failed", ReasonMailboxPeekBudget, retryAfter, allowed, err)
}

// CanonicalMailboxPeek — the exact bytes a mailbox's peek key signs.
func CanonicalMailboxPeek(mailboxID string, afterSeq, atMin int64) []byte {
	return CanonicalBytes(LabelMailboxPeek, mailboxID, afterSeq, atMin)
}

// MailboxPeekInWindow reports whether a peek signed at `atMin` is believed at
// the host's minute `nowMin`.
func MailboxPeekInWindow(atMin, nowMin int64) bool {
	return atMin >= nowMin-MailboxPeekWindowMin && atMin <= nowMin+MailboxPeekWindowMin
}

// VerifyMailboxPeek reports whether `sig` is the signature of the peek key
// `peekPub` over this request's bytes.
func VerifyMailboxPeek(peekPub, sig []byte, mailboxID string, afterSeq, atMin int64) bool {
	return VerifyEd25519Strict(sig, CanonicalMailboxPeek(mailboxID, afterSeq, atMin), peekPub)
}

// DecodeB64OneSpelling is DecodeB64 that also refuses a text which is not the
// one canonical spelling of its bytes: Go's decoder passes over line breaks
// inside the text, so two texts could name one value. A key compared and
// stored by its text has exactly one.
func DecodeB64OneSpelling(s string, length int) ([]byte, bool) {
	b, ok := DecodeB64(s, length)
	if !ok || base64.StdEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

// MailboxPeekPubBytes: an Ed25519 public key.
const MailboxPeekPubBytes = ed25519PublicBytes

// MailboxPeekSigBytes: an Ed25519 signature.
const MailboxPeekSigBytes = ed25519SignatureBytes

// ValidMailboxPeekPub reports whether `s` is a peek key as `mailbox.register`
// stores it: the one base64 spelling of 32 bytes.
func ValidMailboxPeekPub(s string) bool {
	_, ok := DecodeB64OneSpelling(s, MailboxPeekPubBytes)
	return ok
}
