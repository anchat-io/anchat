// join-request-admins — handler for `join-request.admins`. A join REQUESTER's
// re-read of the group's CURRENT admins while its request is pending.
//
// `join-request.create` answers the admins at the moment of the request. An admin
// promoted afterwards sends the requester a `profile.want`; the requester answers
// only after asking the server who the admins are NOW, so it never shows itself to
// an account the group does not name. It may read only its own pending request:
// anything else — no request, one already answered or withdrawn, a group that
// does not exist, a direct chat — is the same final `AUTH_FORBIDDEN` /
// `no_pending_request`, so the call is no way to learn about a group.
//
//	Request:  { conversation_id }
//	Response: { admin_user_ids }   // OWNER and ADMIN accounts, ordered, at most 50
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
}

// pendingSQL: the caller's own row in this group is a PENDING request it made
// (the same predicate KeyAccess gives a requester its reach by). No DM row can
// match (a DM has no server row), so the conversation's type is not
// read.
const pendingSQL = `SELECT 1 AS c FROM conversation_participants p
 WHERE p.conversation_id = ? AND p.user_id = ?
   AND p.acceptance_status = 'PENDING' AND p.requested_by = p.user_id
   AND p.left_at IS NULL
 LIMIT 1`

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
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	var pending []struct {
		C int `json:"c"`
	}
	if !oh.DBQueryInto(pendingSQL, []interface{}{req.ConversationID, caller}, &pending) {
		oh.AckError("STORAGE_ERROR", "could not read the request", true)
		return
	}
	if len(pending) == 0 {
		oh.AckReason("AUTH_FORBIDDEN", "no_pending_request", false, nil)
		return
	}
	admins, ok := oh.JoinRequestAdmins(req.ConversationID)
	if !ok {
		return
	}
	oh.AckOk(map[string]interface{}{"admin_user_ids": admins})
}
