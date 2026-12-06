package oramahost

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

// WHAT ONE DOOR KEEPS STORED IN A MAILBOX (the selective
// acknowledgement's re-check).
//
// A mailbox stores at most MailboxStoredMax deposits, and a door at most
// DoorStoredMax of them (mailboxbudget.go); the same rooms are held in size
// classes too (DoorStoredClassesMax). The door's share is a
// counter, `mailbox_door_stored (mailbox_id, door_tag, stored, classes)`: how
// many deposits it keeps there and how many classes they span, raised in the
// commit that lands a deposit (by one and by its `size_class`), lowered in the
// commit that deletes it (the ack, the prune: by the rows still there and the
// `size_class` each carries). Lowering it needs, from a deposit row, the counter it was charged to;
// storing the door id there would let anyone who reads the database group a
// mailbox's deposits by the contact they came from, the very grouping the
// design keeps from the server. So:
//
//   - the counter is keyed by the door's TAG, HMAC(K, door id), never the id:
//     the table names no door to a reader without K;
//   - the deposit row keeps a REFUND, the tag XORed with HMAC(K, mailbox,
//     deposit id): pseudorandom per deposit (deposit ids are 128 random bits,
//     unique in their mailbox), so two deposits through one door carry
//     unrelated refunds, and only a function holding K maps one back to its
//     counter (RefundTag).
//
// K is the function secret MAILBOX_REFUND_KEY, 32 random bytes as 64 hex.
// THE OPERATOR SETS IT (from their vault, synced by `secrets:sync`), never
// this code. Permanent for a namespace: a refund made
// under one key does not map back under another (a rotation would strand every
// stored deposit's counter until the prune).

// MailboxRefundKeySecret names the secret; the read below names it as a
// literal (secrets:sync finds the secrets a function reads by that literal).
const MailboxRefundKeySecret = "MAILBOX_REFUND_KEY"

// MailboxRefundKeyBytes is the key's length.
const MailboxRefundKeyBytes = 32

// The reasons of a NAMESPACE_MISCONFIGURED mailbox call: no key, a key that is
// not 64 hex characters. Retryable: a deposit or an ack waits for the owner.
const (
	ReasonMailboxRefundKeyMissing   = "mailbox_refund_key_missing"
	ReasonMailboxRefundKeyMalformed = "mailbox_refund_key_malformed"
)

// refundBytes is the length of a tag and a refund (hex: twice it).
const refundBytes = 16

// MailboxRefundKey reads the namespace's key. reason is "" when it is there and
// well formed, else one of the two reasons above.
func MailboxRefundKey() (key []byte, reason string) {
	raw := GetSecret("MAILBOX_REFUND_KEY")
	if raw == "" {
		return nil, ReasonMailboxRefundKeyMissing
	}
	if len(raw) != 2*MailboxRefundKeyBytes {
		return nil, ReasonMailboxRefundKeyMalformed
	}
	k, err := hex.DecodeString(raw)
	if err != nil {
		return nil, ReasonMailboxRefundKeyMalformed
	}
	return k, ""
}

// AckMailboxRefundKeyRefusal answers a call that needs the key and has none fit
// to use. Retryable.
func AckMailboxRefundKeyRefusal(reason string) {
	AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
}

func refundMAC(key []byte, label string, parts ...string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(label))
	for _, p := range parts {
		m.Write([]byte{0})
		m.Write([]byte(p))
	}
	return m.Sum(nil)[:refundBytes]
}

// DoorStoredTag is the counter key of a door: hex(HMAC(K, "anchat-door-stored-v1"
// ‖ 0 ‖ door id)[:16]).
func DoorStoredTag(key []byte, doorID string) string {
	return hex.EncodeToString(refundMAC(key, "anchat-door-stored-v1", doorID))
}

// RingStoredTag is the counter key of a door's RINGS in a mailbox: hex(HMAC(K,
// "anchat-ring-stored-v1" ‖ 0 ‖ door id)[:16]). A ring's start or end is charged
// here, not to DoorStoredTag, so the rings one door keeps stored are counted on
// their own: that count is the door's share of the rings' reserve
// (RingReserveDoorDeposits / RingReserveDoorClasses, mailboxbudget.go). The
// door's room sums the two rows, so a door's rings still count in its room as
// before. The refund of a ring maps back to this tag (DepositRefund takes it),
// so the ack and the prune lower it like any counter. A reader without K can
// tell neither row's door nor that the two rows are one door's.
func RingStoredTag(key []byte, doorID string) string {
	return hex.EncodeToString(refundMAC(key, "anchat-ring-stored-v1", doorID))
}

// depositMask is the one-time mask of a deposit's refund.
func depositMask(key []byte, mailboxID, depositID string) []byte {
	return refundMAC(key, "anchat-deposit-refund-v1", mailboxID, depositID)
}

// DepositRefund is what a deposit row keeps of its door's tag: the tag XORed
// with the deposit's mask. `tag` is DoorStoredTag's (or RingStoredTag's) hex; a malformed one panics
// (a bug of this code, never input).
func DepositRefund(key []byte, mailboxID, depositID, tag string) string {
	t, err := hex.DecodeString(tag)
	if err != nil || len(t) != refundBytes {
		panic("mailboxrefund: a door tag that is not 16 bytes of hex")
	}
	mask := depositMask(key, mailboxID, depositID)
	out := make([]byte, refundBytes)
	for i := range out {
		out[i] = t[i] ^ mask[i]
	}
	return hex.EncodeToString(out)
}

// RefundTag maps a deposit's refund back to its door's tag. ok is false for a
// refund that is not 16 bytes of hex.
func RefundTag(key []byte, mailboxID, depositID, refund string) (tag string, ok bool) {
	r, err := hex.DecodeString(refund)
	if err != nil || len(r) != refundBytes {
		return "", false
	}
	mask := depositMask(key, mailboxID, depositID)
	out := make([]byte, refundBytes)
	for i := range out {
		out[i] = r[i] ^ mask[i]
	}
	return hex.EncodeToString(out), true
}

// DoorStoredRow is one deposit read before its delete, with its refund.
type DoorStoredRow struct {
	MailboxID string  `json:"mailbox_id"`
	Seq       int64   `json:"seq"`
	DepositID string  `json:"deposit_id"`
	Refund    *string `json:"refund"`
}

// doorStoredItem is one deposit to refund: its mailbox, its seq, the counter
// (door tag) it was charged to.
type doorStoredItem struct {
	M string `json:"m"`
	S int64  `json:"s"`
	T string `json:"t"`
}

// DoorStoredRefundList is the deposits of `rows` to refund, as the one JSON
// array DoorStoredRefundSQL and DoorStoredCleanSQL take ("[]" for none), and
// how many counters it lowers. A row with no refund (stored before the
// counters, migration 0268) was never counted and is skipped; `malformed`
// counts the refunds that do not map back (a contract break, said by the
// caller without the value).
func DoorStoredRefundList(key []byte, rows []DoorStoredRow) (list string, counters, malformed int) {
	items := make([]doorStoredItem, 0, len(rows))
	seen := map[string]bool{}
	for _, r := range rows {
		if r.Refund == nil {
			continue
		}
		tag, ok := RefundTag(key, r.MailboxID, r.DepositID, *r.Refund)
		if !ok {
			malformed++
			continue
		}
		if !seen[r.MailboxID+":"+tag] {
			seen[r.MailboxID+":"+tag] = true
			counters++
		}
		items = append(items, doorStoredItem{M: r.MailboxID, S: r.Seq, T: tag})
	}
	b, err := json.Marshal(items)
	if err != nil {
		panic("mailboxrefund: the refund list does not marshal")
	}
	return string(b), counters, malformed
}

// doorStoredKeyed names the counters a refund list lists BY THEIR KEY, so the
// primary key (mailbox_id, door_tag) finds each one: the statements below touch
// the listed counters and read no other (an EXISTS over the
// list made SQLite scan every counter of the namespace per ack and per prune
// batch, 4.1 s at 200,000 counters, inside the commit on the one writer). Arg:
// the list.
const doorStoredKeyed = `(mailbox_id, door_tag) IN (SELECT json_extract(j.value, '$.m'), json_extract(j.value, '$.t')
                                FROM json_each(?) j)`

// doorStoredStillThere is the listed deposits of the counter being updated
// that are STILL THERE (joined to their rows). Arg: the list.
const doorStoredStillThere = `FROM json_each(?) j
                            JOIN deposits d ON d.mailbox_id = json_extract(j.value, '$.m')
                                           AND d.seq = json_extract(j.value, '$.s')
                           WHERE json_extract(j.value, '$.m') = mailbox_door_stored.mailbox_id
                             AND json_extract(j.value, '$.t') = mailbox_door_stored.door_tag`

// DoorStoredRefundSQL lowers every counter the list names by its deposits
// STILL THERE, read in the commit before their delete: an ack or a prune that
// took some between the read and this commit refunded them once, there. The
// count by one each, the classes by each row's own `size_class` (what the deposit was charged, read from the row, never from the request that
// deletes it). ONE statement for any number of doors (a transaction holds at
// most 100), each counter found by its key. Args: the list
// (DoorStoredRefundList), three times.
const DoorStoredRefundSQL = `UPDATE mailbox_door_stored
   SET stored = stored - (SELECT COUNT(*) ` + doorStoredStillThere + `),
       classes = classes - (SELECT COALESCE(SUM(d.size_class), 0) ` + doorStoredStillThere + `)
 WHERE ` + doorStoredKeyed

// DoorStoredCleanSQL removes the listed counters that reached zero: a counter
// at rest says only that some door has deposits stored now. Its classes are
// zero with its count: both are lowered by the same rows. Found by key, as the
// refund. Args: the list.
const DoorStoredCleanSQL = `DELETE FROM mailbox_door_stored
 WHERE stored <= 0 AND ` + doorStoredKeyed

// DoorStoredRefundOp is DoorStoredRefundSQL bound to a refund list: the one
// place its arguments are counted (mailbox-ack, mailbox-prune).
func DoorStoredRefundOp(list string) DBOp { return Exec(DoorStoredRefundSQL, list, list, list) }
