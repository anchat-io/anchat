// group-cards-fetch — handler for `group-cards.fetch`. Serves the sealed card keys
// of members of ONE public group to a member of it. Read-only.
//
// Each row is a member's card key sealed under the group's archive key and signed
// by that member's account (group-card-publish). The server can open none of them;
// the caller opens a row with the archive key it was handed when it was admitted,
// and verifies the signature itself. So the gate here is the membership, twice:
//
//   - THE CALLER is a current, accepted member of the conversation. Anyone else is
//     refused by name, and a membership that could not be read is "could not
//     tell", retryable — never "not a member".
//   - THE ROWS SERVED are those of current, accepted members whose card may stand
//     in the group — not hidden there, or shown by a message or a reaction of
//     their own that stands — judged by the statement itself on every read. A row stops existing
//     in the commit that ends its member's place or visibility (the table's
//     triggers); the read asks again all the same, so what it serves never rests
//     on a deletion having happened.
//
// ONE ANSWER FOR EVERY ABSENCE. An id with no row is simply not in the answer:
// "not a member", "hidden here" and "has not published" are the same bytes. A
// per-id status would tell a member which of the three it is — and for a hidden
// member, that it exists.
//
// The caller may ask for its own id: a device reads its account's row before it
// writes it.
//
//	Request:  { conversation_id: string, user_ids: [1..100 distinct ids] }
//	Response: { cards: [{user_id, archive_key_id, profile_epoch, sealed}] }
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

// A public group holds up to 1024 members: eleven calls read them all.
const maxIDs = 100

type request struct {
	ConversationID string   `json:"conversation_id"`
	UserIDs        []string `json:"user_ids"`
}

type cardRow struct {
	UserID       string `json:"user_id"`
	ArchiveKeyID string `json:"archive_key_id"`
	ProfileEpoch int64  `json:"profile_epoch"`
	Sealed       string `json:"sealed"`
}

// readSQL: the rows of the ids asked for, in one conversation, each joined to its
// member's own participant row — served only while that member is current,
// accepted and its card may stand there (Ghost Trail off, its exception for this
// group, or a message or reaction of its own that stands there: the one
// definition every server site shares, oramahost/ghosttrail.go).
// Args: the conversation, the ids as a JSON array.
var readSQL = `SELECT k.user_id, k.archive_key_id, k.profile_epoch, k.sealed
  FROM group_card_keys k
  JOIN conversation_participants p
    ON p.conversation_id = k.conversation_id AND p.user_id = k.user_id
 WHERE k.conversation_id = ?
   AND k.user_id IN (SELECT value FROM json_each(?))
   AND p.left_at IS NULL
   AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
   AND ` + oh.CardMayStandSQL("k.user_id", "k.conversation_id") + `
 ORDER BY k.user_id`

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
	ids, ok := distinctIDs(req.UserIDs)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "user_ids_required", false,
			map[string]interface{}{"max": maxIDs})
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
		oh.AckError("SERVER_ERROR", "could not encode the ids", false)
		return
	}
	var rows []cardRow
	if !oh.DBQueryInto(readSQL, []interface{}{req.ConversationID, string(list)}, &rows) {
		oh.AckError("STORAGE_ERROR", "could not read the cards", true)
		return
	}
	if rows == nil {
		rows = []cardRow{}
	}
	oh.AckOk(map[string]interface{}{"cards": rows})
}

// distinctIDs is the ids once each, in the order asked; false for none, too
// many, or an empty id.
func distinctIDs(in []string) ([]string, bool) {
	if len(in) == 0 || len(in) > maxIDs {
		return nil, false
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, id := range in {
		if id == "" {
			return nil, false
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, true
}
