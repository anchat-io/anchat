// archivekey-links — handler for `archivekey.links`. Serves the links between
// archive keys of ONE conversation to a member of it. Read-only.
//
// A link is an older archive key sealed under a newer one (archivekey-link). The
// caller names the keys it holds and is served every link sealed under one of
// them; it opens each, checks the key inside against the link's `prev_key_id` and
// the signature beside it, and asks again with the keys it just learned. So a
// device handed only the newest key reads back to the first with nobody online.
//
// THE GATE IS THE MEMBERSHIP: the caller is a current, accepted member of the
// conversation — a group or one of its rooms. Anyone else is refused by name, and
// a membership that could not be read is "could not tell", retryable — never "not
// a member". The server cannot tell which keys a caller really holds, and need
// not: a link opens only under the key it names.
//
// WHO FILED A LINK IS NOT SERVED. Several members may file the same pair and each
// row is served; the signer is inside the sealed bytes, where the reader verifies
// it. An id with no link is simply not in the answer.
//
// THE ANSWER IS BOUNDED AND PAGED: at most 400 links, in the order they were filed.
// Each carries its `seq`, the row's place in that order. The statement reads one
// more than the bound; when it finds it, the first 400 are served with `more: true`
// and `next_seq`, the seq of the last one served, and the caller asks again with
// `after_seq` set to it, until an answer carries no `more`.
//
// NO LINK THAT STANDS IS BEHIND A READER'S PLACE UNSEEN. `seq` is a column of the
// table, not its hidden row number (which a compaction may renumber). A link sealed
// again keeps its seq; a new one takes a seq above every row that stands; and the
// only row ever deleted — one of two nameless rows of the same pair, when a second
// writer of it is gone — is the EARLIER of the two, so the highest seq is never
// freed to be given out again. A reader between two pages therefore loses nothing:
// the pair whose earlier row went is still served by the later row, ahead of it or
// already seen.
//
//	Request:  { conversation_id: string, key_ids: [1..50 distinct key ids],
//	            after_seq?: integer >= 0 (default 0) }
//	Response: { links: [{seq, key_id, prev_key_id, sealed}], more?: true, next_seq?: integer }
package main

import (
	"encoding/base64"
	"encoding/json"
	"strconv"

	oh "anchat/serverless/oramahost"
)

const (
	// The keys of one walk back: a group's removals, a page at a time.
	maxKeyIDs = 50
	// The links one answer holds.
	maxLinks = 400
	// An archive key id: 32 bytes, 44 characters of standard base64.
	keyIDBytes, keyIDChars = 32, 44
)

type request struct {
	ConversationID string   `json:"conversation_id"`
	KeyIDs         []string `json:"key_ids"`
	// Where the caller's last page ended; absent or null for the first page.
	AfterSeq json.RawMessage `json:"after_seq"`
}

type linkRow struct {
	Seq       int64  `json:"seq"`
	KeyID     string `json:"key_id"`
	PrevKeyID string `json:"prev_key_id"`
	Sealed    string `json:"sealed"`
}

// readSQL: the links of one conversation sealed under the keys asked for and filed
// after the caller's place, in the order filed, one past the bound so the answer
// knows whether it was cut. Args: the conversation, the key ids as a JSON array,
// the caller's place, the bound plus one.
const readSQL = `SELECT seq, key_id, prev_key_id, sealed
  FROM archive_key_links
 WHERE conversation_id = ?
   AND key_id IN (SELECT value FROM json_each(?))
   AND seq > ?
 ORDER BY seq
 LIMIT ?`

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
	ids, ok := distinctKeyIDs(req.KeyIDs)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "key_ids_required", false,
			map[string]interface{}{"max": maxKeyIDs})
		return
	}
	after, ok := placeOf(req.AfterSeq)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "after_seq_malformed", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNotAParticipant, false, nil)
		return
	}

	list, err := json.Marshal(ids)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not encode the key ids", false)
		return
	}
	var rows []linkRow
	if !oh.DBQueryInto(readSQL, []interface{}{req.ConversationID, string(list), after, maxLinks + 1}, &rows) {
		oh.AckError("STORAGE_ERROR", "could not read the links", true)
		return
	}
	if rows == nil {
		rows = []linkRow{}
	}
	answer := map[string]interface{}{"links": rows}
	if len(rows) > maxLinks {
		answer["links"] = rows[:maxLinks]
		answer["more"] = true
		answer["next_seq"] = rows[maxLinks-1].Seq
	}
	oh.AckOk(answer)
}

// distinctKeyIDs is the key ids once each, in the order asked; false for none,
// too many, or one that is not a key id.
func distinctKeyIDs(in []string) ([]string, bool) {
	if len(in) == 0 || len(in) > maxKeyIDs {
		return nil, false
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, id := range in {
		if !isKeyID(id) {
			return nil, false
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, true
}

// placeOf reads `after_seq`: 0 when absent or null, else a whole number, zero or
// more, written in digits alone. Anything else is not a place.
func placeOf(raw json.RawMessage) (int64, bool) {
	text := string(raw)
	if text == "" || text == "null" {
		return 0, true
	}
	for _, c := range text {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(text, 10, 64)
	return n, err == nil
}

// isKeyID: exactly 44 characters of canonical standard base64 decoding to 32
// bytes. Strict, so no two strings name the same key.
func isKeyID(s string) bool {
	if len(s) != keyIDChars {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(s)
	return err == nil && len(raw) == keyIDBytes
}
