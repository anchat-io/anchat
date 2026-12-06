// archivekey-wants — handler for `archivekey.wants`. What a holder reads.
//
// Every open want in one group: which key, and which device is missing it. A
// member that holds any of those keys wraps it for that device and uploads it
// through `archivekey.distribute`, which deletes the want it answered.
//
// ANY MEMBER MAY READ THIS, AND SEVERAL MAY ANSWER THE SAME WANT.
//
// That redundancy is the reliability. The v1 design had exactly one device
// responsible for handing out keys, and when it was offline — or died partway
// through a fan-out of thousands — members were left holding messages nothing
// could open, with nothing anywhere saying why. Here the first answer wins the
// insert and the rest cost a wasted wrap, which is the right trade in the
// direction that matters.
//
// WHAT THE SERVER LEARNS, STATED PLAINLY: which devices are missing which key
// ids in a group whose membership it already knows. A key id is the hash of a
// key it does not have, so it names nothing; what it does reveal is that a
// device is reading back through history it has not read before. That is a
// reading-pattern signal and it is the honest cost of on-demand delivery —
// recorded here rather than left for someone to discover.
//
// A GROUP'S WANTS INCLUDE ITS ROOMS', AND THAT IS NOT A CONVENIENCE.
//
// A room is a conversation of its own, so its wants are filed under its own id
// — and the signal that says "somebody is waiting" is published to that room's
// topic, which only a device with THAT room open is subscribed to. A member
// sitting in the group, or nowhere, never hears it. So a newcomer's room key
// was requested, the request was recorded, and no holder ever looked: a room
// that stayed shut until somebody happened to open that exact room on a device
// that had the key.
//
// A room has no membership of its own — it keeps the group's — so the holder
// answering for the group is by construction the right party to answer for its
// rooms. Returning them together costs one query and removes the need for a
// per-room signal, which is what would have turned one newcomer into a publish
// per room.
//
// Each row therefore names its OWN conversation: the answerer holds a
// different key per conversation, and a want answered against the wrong one
// would seal a key that cannot open what it was asked for.
//
//	Request:  { conversation_id: string, limit?: int }
//	Response: { wants: [{conversation_id, key_id, requester_device_id, requester_user_id, created_at}] }
package main

import oh "anchat/serverless/oramahost"

const (
	defaultLimit = 100
	maxLimit     = 500
)

// wantHorizonMs: archivekey-want drops wants older than this in the commit
// that records new ones; a conversation nobody asks in again keeps them, so the
// read does not serve them either. The same 7 days.
const wantHorizonMs = int64(7 * 24 * 60 * 60 * 1000)

// wantsHead…wantsTail serve the open wants of the conversations named, ONE
// ACCOUNT'S TURN AT A TIME. Served oldest first across the
// board, a member who filed a few hundred wants for keys that do not exist —
// which nothing answers, so nothing deletes — held the head of the list for
// ever and every real want behind it went unread. Each requesting ACCOUNT's
// oldest want comes first, then each one's second, and so on; within a turn,
// oldest first. Turns were per device, which let one account of five devices
// take five turns: by account, an account's own wants, on all its devices,
// delay only itself.
//
// THE BOUND: a requester's oldest open want is on the page whenever fewer than
// `limit` (default 100, at most 500) other member accounts hold an open want
// older than it. To push a newcomer's want off the page takes `limit` accounts
// admitted to the group, each holding a want, each want gone after 7 days.
//
// Served only:
//   - inside the horizon;
//   - for a requester still an accepted, current participant of the want's
//     conversation (a member who left is handed no key, and its wants stop
//     taking anyone's turn: a departure deletes nothing, the read passes them);
//   - from a device its account has not removed (as archivekey-wants-pending
//     reads them): a removed device is handed nothing;
//   - while no share answers it unacked: its recipient closes
//     it with the ack, or asks again, and no other holder wraps the same key
//     meanwhile — a share whose sender still stands (oh.ShareHidesWantSQL): one
//     from a removed device, a member who left or an account that vanished is
//     one its recipient can never judge and never ack, and it hid the want from
//     every holder for good.
//
// Args: the conversation ids (between wantsHead and wantsTail), the oldest
// created_at served, the limit.
const wantsHead = `SELECT conversation_id, key_id, requester_device_id, requester_user_id, created_at
	   FROM (SELECT w.conversation_id, w.key_id, w.requester_device_id, w.requester_user_id, w.created_at,
	                ROW_NUMBER() OVER (PARTITION BY w.requester_user_id
	                                   ORDER BY w.created_at ASC, w.conversation_id, w.key_id,
	                                            w.requester_device_id) AS turn
	           FROM archive_key_wants w
	          WHERE w.conversation_id IN (`

var wantsTail = `)
	            AND w.created_at >= ?
	            AND EXISTS (SELECT 1 FROM conversation_participants p
	                         WHERE p.conversation_id = w.conversation_id
	                           AND p.user_id = w.requester_user_id
	                           AND p.left_at IS NULL
	                           AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED'))
	            AND NOT EXISTS (SELECT 1 FROM revoked_devices rd
	                             WHERE rd.user_id = w.requester_user_id
	                               AND rd.device_id = w.requester_device_id)
	            AND NOT ` + oh.ShareHidesWantSQL + `)
	  ORDER BY turn ASC, created_at ASC
	  LIMIT ?`

type request struct {
	ConversationID string `json:"conversation_id"`
	Limit          int    `json:"limit,omitempty"`
}

type wantRow struct {
	ConversationID    string `json:"conversation_id"`
	KeyID             string `json:"key_id"`
	RequesterDeviceID string `json:"requester_device_id"`
	RequesterUserID   string `json:"requester_user_id"`
	CreatedAt         int64  `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id required", false)
		return
	}
	limit := req.Limit
	if limit <= 0 {
		limit = defaultLimit
	}
	if limit > maxLimit {
		limit = maxLimit
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// Not a participant, by name: a device that still holds
	// this conversation as its own reads the reason and converges, never the
	// words. A membership that could not be read is not "not a member".
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "not a participant of this conversation", false,
			map[string]interface{}{"reason": oh.ReasonNotAParticipant})
		return
	}

	// The conversation asked for, plus every room of it. `group_rooms` is keyed
	// on the PARENT, so asking from inside a room returns that room alone —
	// correct, and the reason a member who opens a room still serves it.
	ids := []interface{}{req.ConversationID}
	placeholders := "?"
	var rooms []struct {
		ConversationID string `json:"conversation_id"`
	}
	if oh.DBQueryInto(
		`SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?`,
		[]interface{}{req.ConversationID}, &rooms,
	) {
		for _, r := range rooms {
			if r.ConversationID == "" || r.ConversationID == req.ConversationID {
				continue
			}
			ids = append(ids, r.ConversationID)
			placeholders += ",?"
		}
	}

	// One device's turn at a time, oldest first within it (wantsHead).
	args := append(append([]interface{}{}, ids...), oh.NowMillis()-wantHorizonMs, limit)
	var rows []wantRow
	if !oh.DBQueryInto(wantsHead+placeholders+wantsTail, args, &rows) {
		oh.AckError("STORAGE_ERROR", "want query failed", true)
		return
	}

	if rows == nil {
		rows = []wantRow{}
	}
	oh.AckOk(map[string]interface{}{"wants": rows})
}
