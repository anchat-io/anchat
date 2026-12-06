package main

// A GROUP THE CALLER ONLY ASKED TO JOIN.
//
// The conversations read admits the caller's PENDING rows, so an invitation
// shows on a new device — and a join request with it. A request is no
// membership (the rule: a requester learns nothing of the group), yet
// the page served it the group's whole row: the avatar's key, its settings,
// its member list and read positions. The row still comes, so a restored
// device shows its own open request, but cut to what discovery shows anyone
// (discovery-search-groups' columns); the participants read serves it the
// caller's own row alone, and no message was ever served to a PENDING row.

// callerRequestsColumn is 1 on a conversation row whose caller's row is a join
// request (oh.JoinRequestRowSQL); taken off before the row is served.
const callerRequestsColumn = "backfill_caller_requests"

// discoveryColumns are the columns of a public group anyone may read
// (discovery-search-groups, discovery-find-by-slug): what a requester is served.
var discoveryColumns = map[string]bool{
	"conversation_id": true, "conversation_type": true, "name": true, "description": true,
	"public_description": true, "avatar_url": true, "public_avatar_cid": true, "is_public": true,
	"crypto_model": true, "screenshot_block_enabled": true, "join_allowed_tiers": true,
	"slug": true, "status": true, "created_by": true, "created_at": true, "updated_at": true,
	"last_message_at": true,
	// Not a column: the tip the page reports, NULL for a request (read as 0).
	topicTipColumn: true,
}

// servedToRequester takes the flag off a conversation row and, where it is
// set, every column discovery does not show.
func servedToRequester(row map[string]interface{}) {
	flag := row[callerRequestsColumn]
	delete(row, callerRequestsColumn)
	// Only a flag read as 0 serves the whole row: one that came back as
	// anything else is cut, never taken for "a member".
	if n, ok := flag.(float64); ok && n == 0 {
		return
	}
	for k := range row {
		if !discoveryColumns[k] {
			delete(row, k)
		}
	}
}
