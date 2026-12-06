// archivekey-wants-pending — handler for `archivekey.wants-pending`. The
// conversations where a want is waiting that THIS member can answer.
//
// # WHY IT EXISTS
//
// A want is a fact posted to the group, and "whichever holder comes online
// first answers it". The signal that tells a holder
// is ephemeral: a holder that is offline when it goes out never hears it, and
// on coming online had no way to learn a want was waiting. Seen on a
// phone: a newcomer's want for a room's key sat on the server while the
// only holder was closed; opening the holder answered nothing until the
// newcomer happened to ask again. Key requests must outlive the moment they
// are made. Here the wants already persist
// (`archive_key_wants`); what was missing is the holder asking for them.
//
// WHICH WANTS ARE "THIS MEMBER'S TO ANSWER"
//
// Wants in conversations the caller is an accepted, current member of, from a
// device other than the caller's own, where the caller is certain to hold the
// key: it has written there (whoever wrote with a key holds it), or the want is
// its own account's (a device of the same account holds what the account
// minted). Answering stays gated on the client's verified chain — this only
// says where to look, never what to seal.
//
// Conversation ids only, newest want first, bounded: the caller then reconciles
// each one through the path that already answers wants (`archivekey.wants`).
//
//	Request:  { device_id }
//	Response: { conversation_ids: [string] }
package main

import oh "anchat/serverless/oramahost"

// Conversations per call. A device answers these as it comes online; a member
// of more groups with waiting wants than this answers the rest next time.
const maxConversations = 50

type request struct {
	DeviceID string `json:"device_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "device_id required", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// The device must be this account's, and not one it removed: a removed
	// device answers nothing (`archivekey-distribute` refuses it too).
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}

	conversations, ok := pendingFor(caller, req.DeviceID)
	if !ok {
		// "Could not read" is not "nothing waiting": the device asks again on
		// its next connect.
		oh.AckError("STORAGE_ERROR", "could not read the waiting wants", true)
		return
	}
	oh.AckOk(map[string]interface{}{"conversation_ids": conversations})
}

// wantHorizonMs is archivekey-wants' horizon: a want older than this is never served.
const wantHorizonMs = int64(7 * 24 * 60 * 60 * 1000)

// pendingSQL reads the conversations with a want the caller can answer, newest want first.
// Args: the caller, its device, the oldest created_at served, the caller twice, the limit.
var pendingSQL = `SELECT w.conversation_id AS conversation_id
		   FROM archive_key_wants w
		   JOIN conversation_participants p
		     ON p.conversation_id = w.conversation_id
		    AND p.user_id = ?
		    AND p.left_at IS NULL
		    AND (p.acceptance_status IS NULL OR p.acceptance_status = 'ACCEPTED')
		  WHERE w.requester_device_id != ?
		    -- Inside the 7-day horizon archivekey.wants serves: an older
		    -- want is pruned by the next archivekey.want and never served, so naming
		    -- its conversation here would send the device to ask for nothing.
		    AND w.created_at >= ?
		    -- Only wants that can still be answered: from a current member, on
		    -- a device its account has not removed. One left behind by someone
		    -- gone would come back on every connect and be refused every time.
		    AND EXISTS (SELECT 1 FROM conversation_participants rp
		                 WHERE rp.conversation_id = w.conversation_id
		                   AND rp.user_id = w.requester_user_id
		                   AND rp.left_at IS NULL
		                   AND (rp.acceptance_status IS NULL OR rp.acceptance_status = 'ACCEPTED'))
		    AND NOT EXISTS (SELECT 1 FROM revoked_devices rd
		                     WHERE rd.user_id = w.requester_user_id
		                       AND rd.device_id = w.requester_device_id)
		    -- Not one a share of a sender who still stands already answers: its
		    -- device closes it with the ack, or asks again.
		    AND NOT ` + oh.ShareHidesWantSQL + `
		    AND (w.requester_user_id = ?
		         OR EXISTS (SELECT 1 FROM messages m
		                     WHERE m.conversation_id = w.conversation_id
		                       AND m.sender_id = ?))
		  GROUP BY w.conversation_id
		  ORDER BY MAX(w.created_at) DESC
		  LIMIT ?`

// The conversations with a want the caller can answer, newest want first.
// ok=false when that could not be read.
func pendingFor(caller, deviceID string) ([]string, bool) {
	var rows []struct {
		ConversationID string `json:"conversation_id"`
	}
	if !oh.DBQueryInto(
		pendingSQL,
		[]interface{}{caller, deviceID, oh.NowMillis() - wantHorizonMs, caller, caller, maxConversations},
		&rows,
	) {
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.ConversationID)
	}
	return out, true
}
