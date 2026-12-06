// archivekey-link — handler for `archivekey.link`. Stores the caller's OWN links
// between archive keys of ONE conversation: an older key sealed under a newer one,
// so whoever holds the newest key walks back to every key before it with nobody's
// device online.
//
// WHAT THE SERVER CAN AND CANNOT DO WITH A LINK. It cannot open one (it holds no
// archive key) and cannot forge one: the reader checks the key inside against
// `prev_key_id`, which is its hash, and a signature inside the sealed bytes. So
// nothing here judges the content, and a link that does not open harms nobody —
// each member files its own row for a pair, and another member's row for the same
// pair stands beside it. What the server does judge is what it can see:
//
//   - the row is the caller's own, written from a device of the account that stands;
//   - the caller is a current, accepted member of the conversation — a group or one
//     of its rooms, which keeps a row per member — and the conversation still stands;
//   - the caller holds no more than 2048 rows in that conversation once this write
//     lands. The server cannot tell a real key id from a made-up one, so without a
//     bound one member could fill the table. A pair the caller already holds is
//     sealed again in place and counts once.
//
// And per link, in the link's own statement: the caller keeps at most 8 rows
// under one NEWER key id in the conversation. A pair past that bound is not
// kept, and the write still succeeds. A reader is served the rows of the keys it
// asks for in filing order, 8000 at most, so without it four accounts' junk rows
// under one key could fill the reader's window ahead of the real link; with it,
// that takes a thousand accepted members. An honest device files a key as the
// newer side of two pairs, and of one more per key it learns out of order, so 8
// is far above anything honest. Refusing the whole write instead would block
// the good pairs beside an over-bound one, and the device treats the budget's
// refusal as final for every later batch too. A pair the caller holds already is
// sealed again in place at any count.
//
// All are read in the commit's guard, the membership named first; the read before
// it only tells someone who is not a member so without opening a transaction.
//
// A REMOVED MEMBER GAINS NOTHING HERE. A link is sealed under the NEWER key of its
// pair, and a removed member holds only keys older than the one minted when it was
// removed: it can open no link written after, and can file none at all.
//
// FIXED SIZES, CHECKED BEFORE ANYTHING IS READ: a key id is exactly 44 characters
// of standard base64 (32 bytes) and `sealed` exactly 652 (489 bytes, with no
// padding). A row of any other length would say something by its length.
//
// NOBODY IS TOLD. No event, no topic, no push: a link is read by whoever next
// needs it, so a write here is not a signal to any other member.
//
// THE REQUEST KEY is the outbox row's nonce. The digest covers the account, the
// nonce, the conversation and the pairs of key ids, sorted — never the sealed
// bytes: a retry seals again (a fresh random nonce inside), so its bytes
// legitimately differ between sends of one write. A write that landed is answered
// as it was.
//
//	Request:  { conversation_id, nonce, sender_device_id,
//	            links: [1..8 of {key_id, prev_key_id, sealed}] }
//	Response: { stored: <how many of the request's links the caller holds now —
//	            a pair past the per-key bound is not kept, and not counted> }
package main

import (
	"encoding/base64"
	"encoding/json"
	"sort"

	oh "anchat/serverless/oramahost"
)

const (
	// A device files the links of the keys it just learned: a handful.
	maxLinks = 8
	// The rows one account may hold in one conversation. A group replaces its key
	// when a member is removed; a member links each key to the one before it, and
	// to a few before that.
	maxRowsPerMember = 2048
	// The rows one account may hold under one newer key id in one conversation.
	maxRowsPerMemberPerKey = 8
	// An archive key id: 32 bytes, 44 characters of standard base64.
	keyIDBytes, keyIDChars = 32, 44
	// A sealed link: 489 bytes, 652 characters of standard base64, no padding.
	sealedBytes, sealedChars = 489, 652
)

type link struct {
	KeyID     string `json:"key_id"`
	PrevKeyID string `json:"prev_key_id"`
	Sealed    string `json:"sealed"`
}

type request struct {
	ConversationID string `json:"conversation_id"`
	// The outbox row's key (the outbox sets `nonce` on every op).
	Nonce string `json:"nonce"`
	// The device that sealed the links, stamped by the outbox when it sends.
	SenderDeviceID *string `json:"sender_device_id"`
	Links          []link  `json:"links"`
}

// pair names one link: the newer key and the older one.
type pair struct {
	KeyID     string `json:"key_id"`
	PrevKeyID string `json:"prev_key_id"`
}

// requestKey is what a retry must repeat: the account, the nonce, the
// conversation and which pairs it links — not the sealed bytes.
type requestKey struct {
	UserID         string `json:"user_id"`
	Nonce          string `json:"nonce"`
	ConversationID string `json:"conversation_id"`
	Pairs          []pair `json:"pairs"`
}

// standsSQL: the conversation still stands. A group that ended and a room that was
// deleted are stamped, and take no more links. Args: the conversation.
const standsSQL = `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL)`

// budgetSQL: the caller's rows in the conversation, and the pairs of this request it
// does not hold yet, stay inside the bound. Args: the conversation, the account, the
// request's pairs as a JSON array of [newer, older], the conversation, the account,
// the bound.
const budgetSQL = `(SELECT COUNT(*) FROM archive_key_links WHERE conversation_id = ? AND user_id = ?)
	  + (SELECT COUNT(*) FROM json_each(?) AS asked
	      WHERE NOT EXISTS (SELECT 1 FROM archive_key_links held
	                         WHERE held.conversation_id = ? AND held.user_id = ?
	                           AND held.key_id = json_extract(asked.value, '$[0]')
	                           AND held.prev_key_id = json_extract(asked.value, '$[1]'))) <= ?`

// refusedSQL: a write the membership let through and the guard refused, the first
// failing fact under its own name: a conversation that no longer stands is told as
// the membership is, then the budget with its bound. oh.RefusalSQL's shape, spelled
// here so every statement of this function is a constant. Args: the conversation.
const refusedSQL = `CASE WHEN NOT ` + standsSQL + ` THEN json_object('result', NULL, 'error', json_object(
	'code', 'AUTH_FORBIDDEN', 'message', 'not_a_participant', 'retryable', json('false'),
	'details', json_object('reason', 'not_a_participant')))
	     ELSE json_object('result', NULL, 'error', json_object(
	'code', 'RATE_LIMITED', 'message', 'link_budget', 'retryable', json('false'),
	'details', json_object('reason', 'link_budget', 'max', 2048))) END`

// putSQL stores the caller's row for one pair over the one it filed before. The
// account is part of the row's key, so it never reaches another member's row.
// Args: the conversation, the newer key id, the older one, the account, the sealed
// bytes, then the write's applied condition.
const putSQL = `INSERT INTO archive_key_links (conversation_id, key_id, prev_key_id, user_id, sealed)
  SELECT ?, ?, ?, ?, ? WHERE `

// perKeySQL holds one link to the per-key bound: the caller holds the pair
// already (sealed again in place), or fewer than the bound under its newer key.
// Read per statement, so a write's earlier links count against its later ones.
// Args: the conversation, the newer key id, the older, the account; the
// conversation, the newer key id, the account; the bound.
const perKeySQL = ` AND (EXISTS (SELECT 1 FROM archive_key_links h
	              WHERE h.conversation_id = ? AND h.key_id = ? AND h.prev_key_id = ? AND h.user_id = ?)
	  OR (SELECT COUNT(*) FROM archive_key_links h
	       WHERE h.conversation_id = ? AND h.key_id = ? AND h.user_id = ?) < ?)`

const putConflictSQL = `
  ON CONFLICT(conversation_id, key_id, prev_key_id, user_id) DO UPDATE SET sealed = excluded.sealed`

// storedSQL is the answer: how many of the request's pairs the caller holds once
// the commit lands. Args: the conversation, the account, the pairs as budgetSQL
// reads them.
const storedSQL = `json_object('result', json_object('stored',
	  (SELECT COUNT(*) FROM archive_key_links k
	    WHERE k.conversation_id = ? AND k.user_id = ?
	      AND EXISTS (SELECT 1 FROM json_each(?) AS asked
	                   WHERE json_extract(asked.value, '$[0]') = k.key_id
	                     AND json_extract(asked.value, '$[1]') = k.prev_key_id))))`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckReason("VALIDATION_FAILED", "conversation_id_required", false, nil)
		return
	}
	if req.SenderDeviceID == nil || *req.SenderDeviceID == "" {
		oh.AckReason("VALIDATION_FAILED", "sender_device_id_required", false, nil)
		return
	}
	if len(req.Links) == 0 || len(req.Links) > maxLinks {
		oh.AckReason("VALIDATION_FAILED", "links_required", false, map[string]interface{}{"max": maxLinks})
		return
	}
	if reason := malformed(req.Links); reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth: a write that landed and is sent again is answered as it
	// was, even if its writer left the group since.
	w, done := oh.BeginWrite("archivekey.link", caller, req.Nonce,
		requestKey{caller, req.Nonce, req.ConversationID, pairsOf(req.Links)})
	if done {
		return
	}
	// The device may write as this account, and is the one its session proved —
	// after the record check, so a write that landed is answered even if the
	// device was removed since.
	if !oh.RequireActiveDevice(caller, *req.SenderDeviceID) {
		return
	}

	// Read before the commit so someone who is not a member is told without
	// opening a transaction; the commit's guard is what decides. A membership that
	// could not be read is "could not tell", never "not a member".
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNotAParticipant, false, nil)
		return
	}

	asked, err := json.Marshal(pairList(req.Links))
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not encode the pairs", false)
		return
	}
	conv := req.ConversationID

	// One statement per link, eight at most.
	applied := w.Applied()
	change := []oh.DBOp{}
	for _, l := range req.Links {
		args := append([]interface{}{conv, l.KeyID, l.PrevKeyID, caller, l.Sealed}, applied.Args...)
		// MUTATION: the count taken per conversation, or across accounts — the
		// ninth pair under one key stored, or an honest member's pair dropped for
		// another member's rows.
		args = append(args, conv, l.KeyID, l.PrevKeyID, caller, conv, l.KeyID, caller, maxRowsPerMemberPerKey)
		change = append(change, oh.Exec(putSQL+applied.SQL+perKeySQL+putConflictSQL, args...))
	}
	w.Commit(oh.Write{
		Guard: oh.AndCond(oh.MemberStands(conv, caller), oh.Cond{
			SQL:  standsSQL + ` AND ` + budgetSQL,
			Args: []interface{}{conv, conv, caller, string(asked), conv, caller, maxRowsPerMember}}),
		Change: change,
	}, oh.AnswerFrom(storedSQL, conv, caller, string(asked)),
		oh.MemberWriteRefusal(conv, caller, oh.RefusedFrom(refusedSQL, conv)))
}

// pairList is the request's pairs as budgetSQL reads them: [newer, older] each.
func pairList(links []link) [][2]string {
	out := make([][2]string, 0, len(links))
	for _, l := range links {
		out = append(out, [2]string{l.KeyID, l.PrevKeyID})
	}
	return out
}

// malformed names the first fault among the links, "" with none: a key id that is
// not one, a link from a key to itself, sealed bytes of another size, or one pair
// named twice.
func malformed(links []link) string {
	seen := make(map[pair]bool, len(links))
	for _, l := range links {
		if !isBase64Of(l.KeyID, keyIDChars, keyIDBytes) || !isBase64Of(l.PrevKeyID, keyIDChars, keyIDBytes) {
			return "link_key_id_malformed"
		}
		if l.KeyID == l.PrevKeyID {
			return "link_same_key"
		}
		if !isBase64Of(l.Sealed, sealedChars, sealedBytes) {
			return "link_sealed_malformed"
		}
		p := pair{l.KeyID, l.PrevKeyID}
		if seen[p] {
			return "link_repeated"
		}
		seen[p] = true
	}
	return ""
}

// pairsOf is the pairs a request links, sorted, so the same links in another
// order are the same request.
func pairsOf(links []link) []pair {
	out := make([]pair, 0, len(links))
	for _, l := range links {
		out = append(out, pair{l.KeyID, l.PrevKeyID})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].KeyID != out[j].KeyID {
			return out[i].KeyID < out[j].KeyID
		}
		return out[i].PrevKeyID < out[j].PrevKeyID
	})
	return out
}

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
