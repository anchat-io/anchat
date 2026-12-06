// group-state-fetch — handler for `group-state.fetch`.
//
// Serves a group's member-signed state chain, in order from genesis.
//
// THE WHOLE CHAIN, NOT THE HEAD.
//
// A head alone is a value the caller has no way to check: verifying it means
// verifying that each link is a signed extension of the one before, back to
// genesis. Serving only the head would leave every member trusting the gateway
// for the history — which is the trust the signed chain exists to remove.
//
// IN PAGES. Every link is a full snapshot of the membership, so a public group
// grown one admission at a time passes a socket frame (256 KiB) within a few
// dozen links: answered whole, every fetch of it would fail for good. So a
// caller asks for the links after the position it holds (`after_seq`) and
// follows `more`; each answer holds links up to `pageBudgetBytes`, counted with
// what the answer adds around them, and at least one link — a single link of
// the largest group (about 139 KB at 1,024 members) is served alone if it ever
// passes the budget, never split. The membership the chain is measured against
// rides on the LAST page, read with it. `head_seq` names the server's head, so a
// caller holding a chain the server does not (a genesis still on its way) is
// told so. A request with no `after_seq` (a build before pages) is answered
// whole only when that fits one page, and otherwise refused by name
// (`CHAIN_PAGED`), never with an answer past the frame.
//
// PARTICIPANTS ONLY. The chain names every member of the group, so it is the
// membership list; serving it to non-members would hand out the social graph to anyone who asks.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	// The last position the caller holds; -1 for none. Absent: a build before
	// pages, answered whole or refused.
	AfterSeq *int64 `json:"after_seq"`
}

type linkRow struct {
	Seq          int64  `json:"seq"`
	LinkBlob     string `json:"link_blob"`
	AuthorUserID string `json:"author_user_id"`
	AuthorSig    string `json:"author_sig"`
	CreatedAt    string `json:"created_at"`
}

const (
	// Well under the 256 KiB frame, with the answer's own wrapping counted in.
	pageBudgetBytes = 192 * 1024
	// What an answer adds around one link's fields: its keys, quotes and seq.
	linkOverheadBytes = 160
	// ChainPaged answers a request without `after_seq` whose chain passes a page.
	ChainPaged = "CHAIN_PAGED"
)

// linkSize is one link's stored fields, in bytes.
type linkSize struct {
	Seq   int64 `json:"seq"`
	Bytes int64 `json:"bytes"`
}

// planPage is how many of `sizes` (in order) one answer carries, and whether it
// is the last: all of them fit beside the membership. Always at least one link
// when any remain, so every page moves the caller on.
func planPage(sizes []linkSize, membersBytes, budget int64) (count int, last bool) {
	var total int64
	for count < len(sizes) {
		cost := sizes[count].Bytes + linkOverheadBytes
		if count > 0 && total+cost > budget {
			break
		}
		total += cost
		count++
	}
	return count, count == len(sizes) && total+membersBytes <= budget
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id is required", false)
		return
	}
	if req.AfterSeq != nil && *req.AfterSeq < -1 {
		oh.AckError("VALIDATION_FAILED", "after_seq is -1 or a position", false)
		return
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
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "caller is not a participant of this conversation", false,
			map[string]interface{}{"reason": oh.ReasonNotAParticipant})
		return
	}

	after := int64(-1)
	if req.AfterSeq != nil {
		after = *req.AfterSeq
	}
	var sizes []linkSize
	var heads []struct {
		HeadSeq int64 `json:"head_seq"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		// The blob rides as a JSON string inside the answer: each of its quotes
		// is escaped there, one byte more apiece.
		oh.Query(`SELECT seq, length(link_blob) + (length(link_blob) - length(replace(link_blob, '"', '')))
		        + length(author_sig) + length(author_user_id) + length(created_at) AS bytes
		   FROM group_state_links
		  WHERE conversation_id = ? AND seq > ?
		  ORDER BY seq ASC`, req.ConversationID, after),
		oh.Query(`SELECT COALESCE(MAX(seq), -1) AS head_seq FROM group_state_links WHERE conversation_id = ?`,
			req.ConversationID),
	}, []interface{}{&sizes, &heads}); err != nil || len(heads) != 1 {
		oh.AckError("STORAGE_ERROR", "group state lookup failed", true)
		return
	}

	current, ok := readMembers(req.ConversationID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "group membership lookup failed", true)
		return
	}
	membersJSON, err := json.Marshal(current)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not encode the membership", false)
		return
	}
	count, last := planPage(sizes, int64(len(membersJSON)), pageBudgetBytes)
	// MUTATION: a build before pages answered whole whatever the size — an
	// answer past the frame, and every fetch of a large group fails for good.
	if req.AfterSeq == nil && !last {
		oh.AckErrorWithDetails(ChainPaged, "the chain is served in pages: ask with after_seq", false,
			map[string]interface{}{"reason": "chain_paged"})
		return
	}

	links := make([]map[string]interface{}, 0, count)
	if count > 0 {
		var rows []linkRow
		if !oh.DBQueryInto(
			`SELECT seq, link_blob, author_user_id, author_sig, created_at
			   FROM group_state_links
			  WHERE conversation_id = ? AND seq > ? AND seq <= ?
			  ORDER BY seq ASC`,
			[]interface{}{req.ConversationID, after, sizes[count-1].Seq},
			&rows,
		) {
			oh.AckError("STORAGE_ERROR", "group state lookup failed", true)
			return
		}
		for _, r := range rows {
			links = append(links, map[string]interface{}{
				"seq":            r.Seq,
				"link_blob":      r.LinkBlob,
				"author_user_id": r.AuthorUserID,
				"author_sig":     r.AuthorSig,
				"created_at":     r.CreatedAt,
			})
		}
	}

	// An empty chain is a real answer, not an error: a group whose genesis has
	// not landed yet holds none.
	answer := map[string]interface{}{"links": links, "head_seq": heads[0].HeadSeq, "more": !last}
	if last {
		answer["members"] = current
	}
	oh.AckOk(answer)
}

// readMembers is the membership the chain is measured against. ok=false when
// it could not be read.
func readMembers(conversationID, caller string) ([]map[string]interface{}, bool) {
	// THE MEMBERSHIP THE CHAIN IS MEASURED AGAINST, read with it. A member
	// closing a departure someone else left unsigned (the client's
	// drainGroupDepartures) signs out only who the server says is gone NOW — its
	// own copy of the membership can lag the chain it just fetched, and a member
	// who left and was re-added would be signed out of a group they are in.
	// Every current row, with what it is: a member who left and was re-invited
	// is listed by the re-invite's link while still PENDING, and is not gone —
	// but a PENDING join REQUEST is the requester's own act, and must not keep a
	// leaver in the chain (`invited` tells the two apart: invited_by and
	// requested_by are mutually exclusive, participant-add / join-request-create).
	var members []struct {
		UserID     string  `json:"user_id"`
		Role       *string `json:"role"`
		Acceptance *string `json:"acceptance_status"`
		Invited    int     `json:"invited"`
	}
	//
	// Another person's join request only to an accepted, current owner or admin
	// of the group (a pending request is admins-only
	// data, as conversation.participants-snapshot serves it) — decided in the
	// read, on the state it reads. A member's departure closing is unchanged by
	// it: a request never keeps a leaver in the chain, listed or not.
	if !oh.DBQueryInto(
		`SELECT p.user_id, p.role, p.acceptance_status,
		        CASE WHEN p.invited_by IS NOT NULL THEN 1 ELSE 0 END AS invited
		   FROM conversation_participants p
		  WHERE p.conversation_id = ? AND p.left_at IS NULL
		    AND (p.acceptance_status IS NULL OR p.acceptance_status != 'DECLINED')
		    AND (`+oh.NotOthersJoinRequestSQL("p")+`
		         OR EXISTS (SELECT 1 FROM conversation_participants me
		                    WHERE me.conversation_id = p.conversation_id AND me.user_id = ?
		                      AND me.left_at IS NULL AND me.role IN ('OWNER', 'ADMIN')
		                      AND `+oh.AcceptedMemberAsMeSQL+`))`,
		[]interface{}{conversationID, caller, caller},
		&members,
	) {
		return nil, false
	}
	current := make([]map[string]interface{}, 0, len(members))
	for _, m := range members {
		role, acceptance := "", "ACCEPTED"
		if m.Role != nil {
			role = *m.Role
		}
		if m.Acceptance != nil {
			acceptance = *m.Acceptance
		}
		current = append(current, map[string]interface{}{
			"user_id": m.UserID, "role": role, "acceptance_status": acceptance,
			"invited": m.Invited == 1,
		})
	}

	return current, true
}
