// group-card-publish — handler for `group-card.publish`. Stores, or takes down, the
// caller's OWN card key for ONE public group: 425 bytes its device sealed under the
// group's archive key and signed with the account's key, so a member that joins
// later reads every member's name and avatar with nobody's device online.
//
// WHAT THE SERVER CAN AND CANNOT DO WITH A ROW. It cannot read it (it holds no
// archive key) and cannot forge one (the account's signature is inside the sealed
// bytes, and readers verify it). So nothing here judges the content. What it does
// judge is everything a server can see, and each is a rule a reader relies on:
//
//   - the row is the caller's own, written from a device of the account that stands;
//   - the caller is a current, accepted member of the conversation, and the
//     conversation is a group — a room has no card rows of its own;
//   - a member hidden by Ghost Trail has no row unless it made an exception for
//     this group or showed itself there (a message or a reaction of its own that
//     stands), so the list of rows never names someone the history does not;
//   - the key is the one of the profile's CURRENT epoch: a device that is behind a
//     sibling's rotation must not put an old key back;
//   - compare-and-set on what is stored, so two devices of one account converge:
//     the writer says what it read (`expected`) and lands only over exactly that.
//
// All five are read in the commit's guard, so no two writes pass on the same
// state; the reads before it only tell a stale writer where things stand without
// opening a transaction. A refusal names its fact and carries what the device
// needs to decide again.
//
// FIXED SIZES, CHECKED BEFORE ANYTHING IS READ: `sealed` is exactly 568 characters
// of standard base64 (425 bytes) and an archive key id exactly 44 (32 bytes). A row
// of any other length would say something by its length.
//
// NOBODY IS TOLD. No event, no topic, no push: a card that moved is read by whoever
// next needs it. A write here is therefore not a signal to any other member.
//
// THE REQUEST KEY is the outbox row's nonce and the digest covers the account and
// the nonce only: a retry seals again from the latest state (a fresh random nonce
// inside the sealed bytes), so its bytes legitimately differ between sends of one
// write. A write that landed is answered as it was.
//
//	Request:  { user_id, nonce, sender_device_id, conversation_id,
//	            expected: {archive_key_id, profile_epoch} | null,
//	            card: {archive_key_id, profile_epoch, sealed} | null }
//	Response: { stored: true }   the card stands as sent
//	          { stored: false }  no card stands (`card: null`)
package main

import (
	"encoding/base64"
	"encoding/json"
	"strconv"

	oh "anchat/serverless/oramahost"
)

const (
	maxEpoch = 0xffffffff
	// An archive key id: 32 bytes, 44 characters of standard base64.
	keyIDBytes, keyIDChars = 32, 44
	// A sealed card: 425 bytes, 568 characters of standard base64.
	sealedBytes, sealedChars = 425, 568
)

// The refusals of the commit's guard, each under its own name.
const (
	reasonGroupOnly   = "group_only"
	reasonCardHidden  = "card_hidden"
	reasonCardEpoch   = "card_epoch"
	reasonCardChanged = "card_changed"
)

type request struct {
	UserID string `json:"user_id"`
	// The outbox row's key (the outbox sets `nonce` on every op).
	Nonce string `json:"nonce"`
	// The device that sealed the card, stamped by the outbox when it sends.
	SenderDeviceID *string `json:"sender_device_id"`
	ConversationID string  `json:"conversation_id"`
	// Both are required to be PRESENT, and null is an answer: "I read no row" and
	// "take my row down". An absent field is neither — a request that lost its
	// card must never be read as a take-down.
	Expected json.RawMessage `json:"expected"`
	Card     json.RawMessage `json:"card"`
}

// position is which card a row holds: the archive key that seals it and the
// profile epoch of the key inside.
type position struct {
	ArchiveKeyID string `json:"archive_key_id"`
	ProfileEpoch int64  `json:"profile_epoch"`
}

type card struct {
	ArchiveKeyID string `json:"archive_key_id"`
	ProfileEpoch int64  `json:"profile_epoch"`
	Sealed       string `json:"sealed"`
}

// requestKey is what a retry must repeat: the account and the nonce.
type requestKey struct {
	UserID string `json:"user_id"`
	Nonce  string `json:"nonce"`
}

// groupOnlySQL: the conversation is a group that still stands, and no room. A
// room keeps its group's members and has no cards of its own. Args: the
// conversation, twice.
const groupOnlySQL = `(EXISTS (SELECT 1 FROM conversations
	                WHERE conversation_id = ? AND conversation_type = 'GROUP' AND deleted_at IS NULL)
	  AND NOT EXISTS (SELECT 1 FROM group_rooms WHERE conversation_id = ?))`

// mayStandSQL: the account's card may stand in this group — it is not hidden
// there (Ghost Trail off, or its own exception for the group), or it showed
// itself there by a message or a reaction that stands: the one definition every
// server site shares (oramahost/ghosttrail.go). Args: mayStandArgs.
var mayStandSQL = oh.CardMayStandSQL("?", "?")

// mayStandArgs are mayStandSQL's, in the order oh.CardMayStand binds them.
func mayStandArgs(conv, user string) []interface{} { return oh.CardMayStand(user, conv).Args }

// currentEpochSQL: the epoch of the account's profile, 0 with none. Args: the account.
const currentEpochSQL = `COALESCE((SELECT epoch FROM profiles WHERE user_id = ?), 0)`

// storedMarkSQL: the stored row as one value, the empty string with none — the archive key id
// (44 characters of base64, so never empty and never holding a colon), a colon,
// the epoch. Compared with markOf of what the writer read. Args: the conversation,
// the account.
const storedMarkSQL = `COALESCE((SELECT archive_key_id || ':' || profile_epoch FROM group_card_keys
	                    WHERE conversation_id = ? AND user_id = ?), '')`

// storedJSONSQL: the stored row as the refusal carries it, NULL with none. Args:
// the conversation, the account.
const storedJSONSQL = `json((SELECT json_object('archive_key_id', archive_key_id, 'profile_epoch', profile_epoch)
	         FROM group_card_keys WHERE conversation_id = ? AND user_id = ?))`

// putGuardSQL: where a card may be stored, beside the membership (oh.MemberStands).
// Args: putGuardArgs.
var putGuardSQL = groupOnlySQL + ` AND ` + mayStandSQL + ` AND ` + currentEpochSQL + ` = ? AND ` + storedMarkSQL + ` = ?`

// downGuardSQL: where a card may be taken down. Hiding and the epoch are rules of
// what may STAND; removing a row breaks neither. Args: downGuardArgs.
const downGuardSQL = groupOnlySQL + ` AND ` + storedMarkSQL + ` = ?`

// changedRefusalSQL: another write moved the row since the writer read it; the
// refusal carries the row as it stands. Args: the conversation, the account.
const changedRefusalSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT', 'message', 'card_changed', 'retryable', json('false'),
	'details', json_object('reason', 'card_changed', 'current', ` + storedJSONSQL + `)))`

// epochRefusalSQL: the card's key is not the current epoch's; the refusal carries
// the epoch the profile is at. Args: the account.
const epochRefusalSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT', 'message', 'card_epoch', 'retryable', json('false'),
	'details', json_object('reason', 'card_epoch', 'current_epoch', ` + currentEpochSQL + `)))`

// groupOnlyRefusalSQL and hiddenRefusalSQL are oh.RefusalSQL's shape, spelled here
// so every statement of this function is a constant.
const groupOnlyRefusalSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'VALIDATION_FAILED', 'message', 'group_only', 'retryable', json('false'),
	'details', json_object('reason', 'group_only')))`

const hiddenRefusalSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT', 'message', 'card_hidden', 'retryable', json('false'),
	'details', json_object('reason', 'card_hidden')))`

// putRefusedSQL: a refused put, built from the state it was refused on, the first
// failing fact under its own name (after the membership, which
// oh.MemberWriteRefusal names first). Args: putRefusedArgs.
var putRefusedSQL = `CASE WHEN NOT ` + groupOnlySQL + ` THEN ` + groupOnlyRefusalSQL + `
	     WHEN NOT ` + mayStandSQL + ` THEN ` + hiddenRefusalSQL + `
	     WHEN ` + currentEpochSQL + ` != ? THEN ` + epochRefusalSQL + `
	     ELSE ` + changedRefusalSQL + ` END`

// downRefusedSQL: a refused take-down. Args: downRefusedArgs.
const downRefusedSQL = `CASE WHEN NOT ` + groupOnlySQL + ` THEN ` + groupOnlyRefusalSQL + `
	     ELSE ` + changedRefusalSQL + ` END`

// putSQL stores the card over whatever row stands. Args: the conversation, the
// account, the archive key id, the epoch, the sealed bytes, then the write's
// applied condition.
const putSQL = `INSERT INTO group_card_keys (conversation_id, user_id, archive_key_id, profile_epoch, sealed)
  SELECT ?, ?, ?, ?, ? WHERE `

const putConflictSQL = `
  ON CONFLICT(conversation_id, user_id) DO UPDATE SET
    archive_key_id = excluded.archive_key_id, profile_epoch = excluded.profile_epoch,
    sealed = excluded.sealed`

// downSQL takes the caller's row down. Args: the conversation, the account, then
// the write's applied condition.
const downSQL = `DELETE FROM group_card_keys WHERE conversation_id = ? AND user_id = ? AND `

// standing is where things stand for one account in one conversation, read before
// the commit.
type standing struct {
	Member       int     `json:"member"`
	GroupOnly    int     `json:"group_only"`
	MayStand     int     `json:"may_stand"`
	ProfileEpoch int64   `json:"profile_epoch"`
	ArchiveKeyID *string `json:"archive_key_id"`
	CardEpoch    int64   `json:"card_epoch"`
}

// standingSQL: every fact the guard judges, in one read. Args: standingArgs.
var standingSQL = `SELECT EXISTS (SELECT 1 FROM conversation_participants
	                WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
	                  AND ` + oh.AcceptedMemberSQL + `) AS member,
	       ` + groupOnlySQL + ` AS group_only,
	       ` + mayStandSQL + ` AS may_stand,
	       ` + currentEpochSQL + ` AS profile_epoch,
	       (SELECT archive_key_id FROM group_card_keys WHERE conversation_id = ? AND user_id = ?) AS archive_key_id,
	       COALESCE((SELECT profile_epoch FROM group_card_keys WHERE conversation_id = ? AND user_id = ?), 0) AS card_epoch`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckReason("VALIDATION_FAILED", "user_id_required", false, nil)
		return
	}
	if req.ConversationID == "" {
		oh.AckReason("VALIDATION_FAILED", "conversation_id_required", false, nil)
		return
	}
	if req.SenderDeviceID == nil {
		oh.AckReason("VALIDATION_FAILED", "sender_device_id_required", false, nil)
		return
	}
	expected, reason := readExpected(req.Expected)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	put, reason := readCard(req.Card)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Right after auth: a write that landed and is sent again is answered as it
	// was, never judged again against the row it wrote.
	w, done := oh.BeginWrite("group-card.publish", caller, req.Nonce, requestKey{req.UserID, req.Nonce})
	if done {
		return
	}
	// The device may write as this account, and is the one its session proved —
	// after the record check, so a write that landed is answered even if the
	// device was removed since.
	if !oh.RequireActiveDevice(caller, *req.SenderDeviceID) {
		return
	}

	// Where things stand, read before the commit so a stale writer is told without
	// opening a transaction; the commit's guard is what decides. The same order of
	// refusals as the commit's.
	var cur []standing
	if !oh.DBQueryInto(standingSQL, standingArgs(req.ConversationID, req.UserID), &cur) || len(cur) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read where the card stands", true)
		return
	}
	now := cur[0]
	if now.Member == 0 {
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNotAParticipant, false, nil)
		return
	}
	if now.GroupOnly == 0 {
		oh.AckReason("VALIDATION_FAILED", reasonGroupOnly, false, nil)
		return
	}
	if put != nil && now.MayStand == 0 {
		oh.AckReason("CONFLICT", reasonCardHidden, false, nil)
		return
	}
	if put != nil && now.ProfileEpoch != put.ProfileEpoch {
		oh.AckReason("CONFLICT", reasonCardEpoch, false, map[string]interface{}{"current_epoch": now.ProfileEpoch})
		return
	}
	stored := storedOf(now)
	if markOf(stored) != markOf(expected) {
		oh.AckReason("CONFLICT", reasonCardChanged, false, map[string]interface{}{"current": currentOf(stored)})
		return
	}

	if put == nil {
		takeDown(w, req, expected)
		return
	}
	store(w, req, expected, *put)
}

// store commits a card over exactly the row the writer read.
func store(w oh.ClientWrite, req request, expected *position, c card) {
	conv, user := req.ConversationID, req.UserID
	applied := w.Applied()
	args := append([]interface{}{conv, user, c.ArchiveKeyID, c.ProfileEpoch, c.Sealed}, applied.Args...)
	w.Commit(oh.Write{
		Guard: oh.AndCond(oh.MemberStands(conv, user), oh.Cond{SQL: putGuardSQL, Args: joinArgs(
			[]interface{}{conv, conv}, mayStandArgs(conv, user),
			[]interface{}{user, c.ProfileEpoch, conv, user, markOf(expected)})}),
		Change: []oh.DBOp{oh.Exec(putSQL+applied.SQL+putConflictSQL, args...)},
	}, oh.Done(map[string]interface{}{"stored": true}),
		oh.MemberWriteRefusal(conv, user, oh.RefusedFrom(putRefusedSQL, joinArgs(
			[]interface{}{conv, conv}, mayStandArgs(conv, user),
			[]interface{}{user, c.ProfileEpoch, user, conv, user})...)))
}

// takeDown commits the removal of exactly the row the writer read. With no row
// and none expected it changes nothing and is done: taking down what is not there
// is not an error.
func takeDown(w oh.ClientWrite, req request, expected *position) {
	conv, user := req.ConversationID, req.UserID
	applied := w.Applied()
	args := append([]interface{}{conv, user}, applied.Args...)
	w.Commit(oh.Write{
		Guard: oh.AndCond(oh.MemberStands(conv, user), oh.Cond{SQL: downGuardSQL, Args: []interface{}{
			conv, conv, conv, user, markOf(expected)}}),
		Change: []oh.DBOp{oh.Exec(downSQL+applied.SQL, args...)},
	}, oh.Done(map[string]interface{}{"stored": false}),
		oh.MemberWriteRefusal(conv, user, oh.RefusedFrom(downRefusedSQL, conv, conv, conv, user)))
}

// standingArgs are standingSQL's: the membership, the group, whether the card
// may stand, the profile, the stored row twice.
func standingArgs(conv, user string) []interface{} {
	return joinArgs([]interface{}{conv, user, conv, conv}, mayStandArgs(conv, user),
		[]interface{}{user, conv, user, conv, user})
}

// joinArgs is the argument lists in order, as one.
func joinArgs(parts ...[]interface{}) []interface{} {
	var out []interface{}
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// readExpected decodes `expected`: nil for JSON null (the writer read no row), or
// the position it read. A reason when it is absent or not a position.
func readExpected(raw json.RawMessage) (*position, string) {
	if len(raw) == 0 {
		return nil, "expected_required"
	}
	if string(raw) == "null" {
		return nil, ""
	}
	var p position
	if json.Unmarshal(raw, &p) != nil || !isKeyID(p.ArchiveKeyID) || p.ProfileEpoch < 1 || p.ProfileEpoch > maxEpoch {
		return nil, "expected_malformed"
	}
	return &p, ""
}

// readCard decodes `card`: nil for JSON null (take the row down), or the card to
// store. A reason, by the field at fault, when it is absent or not a card.
func readCard(raw json.RawMessage) (*card, string) {
	if len(raw) == 0 {
		return nil, "card_required"
	}
	if string(raw) == "null" {
		return nil, ""
	}
	var c card
	if json.Unmarshal(raw, &c) != nil {
		return nil, "card_malformed"
	}
	if !isKeyID(c.ArchiveKeyID) {
		return nil, "card_key_id_malformed"
	}
	if c.ProfileEpoch < 1 || c.ProfileEpoch > maxEpoch {
		return nil, oh.ProfileRefusedEpochOutOfRange
	}
	if !isBase64Of(c.Sealed, sealedChars, sealedBytes) {
		return nil, "card_sealed_malformed"
	}
	return &c, ""
}

func isKeyID(s string) bool { return isBase64Of(s, keyIDChars, keyIDBytes) }

// isBase64Of: exactly `chars` characters of canonical standard base64 decoding to
// `size` bytes. Strict, so no two strings name the same bytes and none carries a
// line break the length would not show.
func isBase64Of(s string, chars, size int) bool {
	if len(s) != chars {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(s)
	return err == nil && len(raw) == size
}

// storedOf is the stored row of a standing read, nil with none.
func storedOf(s standing) *position {
	if s.ArchiveKeyID == nil {
		return nil
	}
	return &position{ArchiveKeyID: *s.ArchiveKeyID, ProfileEpoch: s.CardEpoch}
}

// markOf is a position as storedMarkSQL spells the stored row: "" for none.
func markOf(p *position) string {
	if p == nil {
		return ""
	}
	return p.ArchiveKeyID + ":" + strconv.FormatInt(p.ProfileEpoch, 10)
}

// currentOf is a position as a refusal carries it: JSON null for none.
func currentOf(p *position) interface{} {
	if p == nil {
		return nil
	}
	return map[string]interface{}{"archive_key_id": p.ArchiveKeyID, "profile_epoch": p.ProfileEpoch}
}
