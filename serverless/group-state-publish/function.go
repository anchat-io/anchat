// group-state-publish — handler for `group-state.publish`.
//
// Appends one member-signed link to a group's state chain.
//
// THE SERVER CLAIMS THE POSITION, AND REFUSES WHAT NO MEMBER WOULD ACCEPT.
//
// A position in the chain is claimed once. `PRIMARY KEY (conversation_id, seq)`
// does it: two members racing to record the same membership change do not
// produce two histories — one insert wins and the loser reads what landed and
// builds on it. Without that, the gateway could hold two links at the same
// position and serve one to Alice and the other to Bob, which is the
// equivocation the whole section exists to make impossible.
//
// And because a claimed position is kept for good, whoever claims it decides
// what every later link extends. A member with a modified client who claims it
// with a link no member accepts leaves a chain nobody can sign past. So before
// the insert, the gateway runs the checks a member runs when reading the link
// (oramahost/groupstateguard.go) and refuses what a member would
// refuse.
//
// That is NOT the authorization the signed chain relies on. The gateway is untrusted by
// construction: a check it performs proves nothing to the member who
// depends on the guarantee, and every member still re-verifies every link
// against an account key they confirmed — no device may skip that
// because "the gateway checked it". The guard only stops one member from
// breaking the group for the others.
//
// `link_blob` is read, never decomposed into columns. Membership queryable in
// columns here would be a social graph on an untrusted node; the guard
// reads the JSON it already stores, and stores nothing new.
package main

import (
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	Seq            int64  `json:"seq"`
	LinkBlob       string `json:"link_blob"`
	AuthorSig      string `json:"author_sig"`
	CreatedAt      string `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.Seq < 0 || req.LinkBlob == "" || req.AuthorSig == "" {
		oh.AckError("VALIDATION_FAILED",
			"conversation_id, seq, link_blob and author_sig are required", false)
		return
	}
	// THE GENESIS RIDES IN THE CREATION, NEVER HERE. A group's first link names
	// its creator alone, as the owner, and is written by
	// conversation.create-group in the commit that makes the group. A second
	// writer of seq 0 would let any member of a group whose chain is empty —
	// a device that lost its copy, a group the server holds no chain for —
	// crown itself with a genesis of its own.
	// MUTATION: seq 0 accepted — a member writes a genesis naming itself the owner.
	if req.Seq == 0 {
		oh.AckError("VALIDATION_FAILED", "a genesis is written only with the group's creation", false)
		return
	}
	if req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "created_at is required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// Right after auth, before the membership check and the guard:
	// the outbox sends a link again until it is acknowledged, and a link this
	// caller already landed at this position is answered as done — never
	// refused because the caller has left the group since, never a CONFLICT
	// with itself. Only the caller's own link answers here, so nothing about
	// the chain is told to anyone who did not write it.
	if landed, ok := landedHere(req, caller); !ok {
		oh.AckError("STORAGE_ERROR", "could not read the link at this position", true)
		return
	} else if landed {
		oh.AckOk(map[string]interface{}{"seq": req.Seq, "deduped": true})
		return
	}
	// The write's record, keyed on the position AND the link (its signature):
	// a send of this link that committed is answered from it, and a
	// link refused there is no claim on the position — another link the caller
	// signs for it later is its own request, judged on the state it meets, never `request_key_reused` for the record's lifetime.
	w, done := oh.BeginWrite("group-state.publish", caller, oh.RequestKey(req.ConversationID,
		strconv.FormatInt(req.Seq, 10), req.AuthorSig), req)
	if done {
		return
	}
	// Only a participant may extend the chain. This is NOT the authorization
	// the signed chain relies on — that is the signature, checked by every member against
	// an account key they verified. It is the ordinary access control that keeps
	// a stranger from filling another group's chain with unverifiable links that
	// every member would then have to fetch and reject.
	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "caller is not a participant of this conversation", false)
		return
	}
	// A link no member would accept never claims the position. A link that lost
	// a race passes here — the link before it is the same — and meets the
	// conflict below, which is the answer the client signs again on.
	change, proceed := oh.GuardGroupStateLinkChange(oh.GroupStateCandidate{
		ConversationID: req.ConversationID,
		CallerUserID:   caller,
		Seq:            req.Seq,
		LinkBlob:       req.LinkBlob,
		AuthorSig:      req.AuthorSig,
		CreatedAt:      req.CreatedAt,
	})
	if !proceed {
		return
	}

	// ONE COMMIT: the link, its record, and the announcement owed to the
	// group's own accepted members. The announcement used to go
	// to every CONTACT of the publisher (ContactFeedTopicsForUser) after the
	// commit: a private group's id, that the publisher is in it, and when its
	// membership moved reached every DM peer, every member of the publisher's
	// other groups and every pending requester — two contacts announcing the
	// same group at the same seq were shown to be co-members. The
	// members are the ones who pull the chain, and the publisher is one of them
	// (the guard), so its own devices hear it too. Selected in the commit, as it
	// leaves the group, and owed in it: a crash after the commit loses none.
	//
	// The guard is the membership, read as the commit starts: a member removed
	// since the read above claims no position. A position another link took
	// since the guard's read fails the insert (no conflict clause) and the
	// commit with it — answered below as it always was.
	//
	// And the change the link records is the group's: it drops
	// only someone gone, and only an owner or admin adds, and only someone
	// present (oh.MembershipChangeStands). A plain member's link dropping the
	// others used to be stored, and the keys a send mints went to it alone.
	link := oh.GroupStateLink{Seq: req.Seq, LinkBlob: req.LinkBlob, AuthorSig: req.AuthorSig, CreatedAt: req.CreatedAt}
	applied := w.Applied()
	member := oh.MemberStands(req.ConversationID, caller)
	w.Commit(oh.Write{
		Guard:  oh.AndCond(member, oh.MembershipChangeStands(req.ConversationID, caller, change)),
		Change: []oh.DBOp{oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, link, applied.SQL, applied.Args...)},
		Owe:    w.OweGroupStateChange("", req.ConversationID, req.Seq),
		Taken: func(int) bool {
			// The position is taken. By this very link — a run of the same
			// request that raced this one past the replay check — it
			// is done, and announced by the run that wrote it.
			landed, ok := landedHere(req, caller)
			if !ok {
				oh.AckError("STORAGE_ERROR", "could not read the link at this position", true)
				return true
			}
			if landed {
				oh.AckOk(map[string]interface{}{"seq": req.Seq, "deduped": true})
				return true
			}
			// Someone claimed this position first. A lost race, not corruption:
			// the caller re-reads the chain and rebuilds its change on the new head.
			oh.AckError("CONFLICT", "a link already exists at this position", false)
			return true
		},
	}, oh.Done(map[string]interface{}{"seq": req.Seq}), oh.MemberWriteRefusal(req.ConversationID, caller,
		oh.Refused(oh.ChainLinkRefused, oh.LinkRefusedChangeNotAgreed)))
}

// landedHere reports whether the link stored at the request's position is this
// request's own — the same blob, the same signature, written by this caller.
// ok=false when the read failed: "could not tell" is never "not there".
func landedHere(req request, caller string) (landed bool, ok bool) {
	var rows []struct {
		LinkBlob     string `json:"link_blob"`
		AuthorSig    string `json:"author_sig"`
		AuthorUserID string `json:"author_user_id"`
	}
	if !oh.DBQueryInto(
		`SELECT link_blob, author_sig, author_user_id FROM group_state_links
		 WHERE conversation_id = ? AND seq = ? LIMIT 1`,
		[]interface{}{req.ConversationID, req.Seq}, &rows,
	) {
		return false, false
	}
	if len(rows) == 0 {
		return false, true
	}
	r := rows[0]
	return r.LinkBlob == req.LinkBlob && r.AuthorSig == req.AuthorSig && r.AuthorUserID == caller, true
}
