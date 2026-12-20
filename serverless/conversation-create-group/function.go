// conversation-create-group — handler for `conversation.create-group`.
//
// Creates a GROUP conversation with the caller as OWNER and its genesis naming
// the creator alone. The members chosen at creation are not
// part of it: the client queues them as the group's first admission
// (`participant.add`, the create's child in its outbox), which participant-add
// decides as every later admission. Public groups also get a slug allocated.
package main

import (
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID    string `json:"conversation_id"`
	CreatorID         string `json:"creator_id"`
	Name              string `json:"name"`
	Description       string `json:"description,omitempty"`
	AvatarURL         string `json:"avatar_url,omitempty"`
	PublicAvatarCID   string `json:"public_avatar_cid,omitempty"` // public-discovery mirror of avatar CID
	PublicDescription string `json:"public_description,omitempty"`
	IsPublic          int    `json:"is_public"` // 0 | 1
	Slug              string `json:"slug,omitempty"`
	JoinAllowedTiers  string `json:"join_allowed_tiers,omitempty"` // "" OPEN | "PREMIUM" | "VIP" | CSV
	MaxParticipant    int    `json:"max_participants,omitempty"`
	// Refused when present: a group is created with nobody but its
	// creator. Read only to refuse it, so a client still sending members is told
	// so rather than having them silently dropped.
	MemberIDs []string `json:"member_ids,omitempty"`
	CreatedAt string   `json:"created_at"`
	// Genesis: the group's first member-signed state link, created with
	// the group rather than after it. Checked as every later link is
	// (oramahost/groupstateguard.go), and stored as it came.
	GenesisLinkBlob  string `json:"genesis_link_blob"`
	GenesisAuthorSig string `json:"genesis_author_sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.CreatorID == "" || req.Name == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, creator_id, name required", false)
		return
	}
	// Every field the group is born with, bounded: its row is
	// served to every member and carried in every event of it.
	for _, f := range []struct{ column, value string }{
		{"name", req.Name}, {"description", req.Description}, {"public_description", req.PublicDescription},
		{"avatar_url", req.AvatarURL}, {"public_avatar_cid", req.PublicAvatarCID},
		{"join_allowed_tiers", req.JoinAllowedTiers},
	} {
		if problem := oh.TextProblem(f.column, f.value); problem != "" {
			oh.AckReason("VALIDATION_FAILED", oh.ReasonFieldTooLong, false, map[string]interface{}{"field": f.column})
			return
		}
	}
	// A group is public or not: 0 or 1, nothing a later reader of `= 1` and
	// `= 0` would read as neither.
	if req.IsPublic != 0 && req.IsPublic != 1 {
		oh.AckError("VALIDATION_FAILED", "is_public must be 0 or 1", false)
		return
	}
	// A PRIVATE GROUP IS NOT THE SERVER'S (migration 0212). Its members,
	// roles, bans, name and chain live on the members' phones, signed by them,
	// and its messages travel as sealed deposits through doors: this function
	// makes the one kind of group the server holds, the public one (an archive),
	// and refuses the other by name, for good. Before any gate and before the
	// write's record, so nothing of the request is read, charged or kept; the
	// schema's own trigger raises the same name under any statement that would
	// make one (tests/specs/no-private-membership.test.ts).
	if req.IsPublic == 0 {
		oh.AckError(oh.PrivateGroupNotOnServer,
			"a private group is made on the members' phones, not on the server", false)
		return
	}
	// Every public group holds the same number, the one
	// its seats are held to (oh.GroupHasRoom): a request may name it, or
	// nothing, never another — a number the row kept and nothing held to would
	// be a limit the group only seemed to have.
	if req.MaxParticipant != 0 && req.MaxParticipant != oh.PublicGroupMaxMembers {
		oh.AckError("VALIDATION_FAILED", "max_participants is fixed: a public group holds up to "+strconv.Itoa(oh.PublicGroupMaxMembers)+" members", false)
		return
	}
	if req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "created_at required", false)
		return
	}
	// THE GROUP IS BORN WITH ITS CREATOR ALONE. Initial members used
	// to be invited here, named in the genesis, so ONE invitee who had blocked
	// the creator refused the whole creation (a signed membership is
	// all or nothing, and the refusal names nobody). The create-time picker then
	// had to ask the server whom it may offer, and offline it offered nobody.
	// Now the members chosen with the group are its first admission, a
	// participant.add queued behind this create: refused, it leaves the group
	// standing. A request that still names members is a client this server does
	// not speak with, refused here before anything is read.
	if len(req.MemberIDs) > 0 {
		oh.AckError("VALIDATION_FAILED",
			"member_ids is not accepted: members are invited by participant.add", false)
		return
	}
	// REQUIRED, and the create fails without it.
	//
	// A group with no state chain can never be given one: the membership path
	// extends a head, and there is no head to extend. It would be born
	// permanently unattestable — every sender key bound to it refused by every
	// recipient — while looking, to the server and to its own members' group
	// list, like an ordinary group. Accepting the create and letting a second
	// call add the chain is what this replaces: the two had no order between
	// them, and the publish arriving first was refused as "not a participant"
	// of a conversation that did not exist yet.
	if req.GenesisLinkBlob == "" || req.GenesisAuthorSig == "" {
		oh.AckError("VALIDATION_FAILED",
			"genesis_link_blob and genesis_author_sig are required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.CreatorID {
		oh.AckError("AUTH_FORBIDDEN", "creator_id must match caller", false)
		return
	}

	// Right after auth, before every gate:
	// a creation this caller made and sends again is answered as it was —
	// never refused because the group it created now exists, or because it is
	// the FREE tier's one private group and the quota it used is full. The key
	// is the id the client chose for the group.
	w, done := oh.BeginWrite("conversation.create-group", caller, req.ConversationID, req)
	if done {
		return
	}

	// Server-authoritative tier gate (mirror client gates.ts). Public groups are
	// paid-only. Enforced here so a modified client can't bypass the UI lock.
	// Not retryable. (The Free tier's one private group is no longer a server
	// count: private groups left it, and the rule lives with the members.)
	creatorTier, err := oh.ResolveTier(req.CreatorID)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	if !oh.CanCreatePublicGroup(creatorTier) {
		oh.AckError("TIER_GATE", "public groups require Premium or VIP", false)
		return
	}
	// Who may ask to join: never a list that leaves out the creator's own tier,
	// so VIP-only is a VIP's to set.
	if !oh.CanSetJoinAllowedTiers(creatorTier, req.JoinAllowedTiers) {
		oh.AckError("TIER_GATE", "VIP-only groups require VIP", false)
		return
	}
	// THE GROUP'S AVATAR FILES ARE MEASURED: each
	// stored object under the avatar cap, sealed (the public avatar is the same
	// file under the same cap), before the commit that claims and charges it.
	// Larger than any avatar, or never uploaded here, is refused for good; not
	// yet visible on this node, or a host failure, is retried. One measurement
	// when both avatars are one file.
	var avatarCIDs []string
	avatarSizes := map[string]int64{}
	for _, v := range []string{req.AvatarURL, req.PublicAvatarCID} {
		cid := oh.AvatarCID(v)
		if cid == "" {
			continue
		}
		if _, done := avatarSizes[cid]; done {
			continue
		}
		size, refusal := oh.MeasureStoredAtMost(cid, oh.AvatarMaxSealedBytes())
		if refusal != nil {
			refusal.Ack("avatar")
			return
		}
		avatarSizes[cid] = size
		avatarCIDs = append(avatarCIDs, cid)
	}

	// The genesis no member would accept is refused, and the group with it: a
	// group born with an unverifiable genesis can never be given a chain
	// (oramahost/groupstateguard.go). An honest client never
	// builds one.
	if !oh.GuardGroupStateLink(oh.GroupStateCandidate{
		ConversationID: req.ConversationID,
		CallerUserID:   caller,
		Seq:            0,
		LinkBlob:       req.GenesisLinkBlob,
		AuthorSig:      req.GenesisAuthorSig,
		CreatedAt:      req.CreatedAt,
	}) {
		return
	}

	// Slug validation + reserved-slug enforcement — the SERVER is the source of
	// truth (never trust the client's format/reserved checks). Validate the
	// EXACT value that gets persisted, on EVERY slug (public OR private), so a
	// private group can't store a smuggled/reserved slug that a later is_public
	// flip would publish. A reserved slug (held by the operator) is taken only
	// with a grant the operator gave the caller's account, consumed in the
	// commit below (oramahost/reservednames.go). A read that failed is said, never "free".
	var claim oh.NameClaim
	if req.Slug != "" {
		if !oh.IsValidSlug(req.Slug) {
			oh.AckError("VALIDATION_FAILED", "invalid slug", false)
			return
		}
		claim = oh.NameClaim{Name: req.Slug, Key: req.Slug, Kind: oh.NameKindSlug, UserID: caller}
		reservation, ok := oh.NameReservation(claim)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read whether the slug is reserved", true)
			return
		}
		if reservation == oh.NameReserved {
			oh.AckError("AUTH_FORBIDDEN", "this slug is reserved", false)
			return
		}
	}
	maxP := oh.PublicGroupMaxMembers

	// The cryptographic bargain, fixed here and never again (migration 0050): an
	// archive its members can all read, including what was said before they
	// joined — the only model the server holds. It is named in the
	// insert, because the column's default is the model the schema's trigger
	// refuses.

	// THE GROUP IS BORN IN ONE COMMIT, at the seq that announces it: the conversation, its slug, its owner, its genesis,
	// conversation.created on its topic, the copy owed to the creator's feed and
	// the record — the topic's seq allocated first and recorded on the owner's
	// row. Separate writes left a group half-made by a failure between them — an
	// owner with no row — and copies announced after the commit were
	// lost to a run that stopped there.
	//
	// The conversation id is the client's, and inserted plainly, as is
	// everything keyed on it: an id another row holds — someone's DM, another
	// account's group — fails the commit and is refused CONFLICT taken. Inserted
	// DO NOTHING, the owner row that followed made the caller OWNER of someone
	// else's group, and a DM's id let its creator add members to that DM.
	//
	// The slug is claimed by a statement of its own, so the one constraint it
	// can break — the unique index on live slugs — is told apart from the id's:
	// a slug another live group holds is refused as the gate always refused it,
	// "slug already taken", and nothing of the group is written. The index is
	// the gate: a read before the commit could only race it.
	applied := w.Applied()
	home := "conversation/" + req.ConversationID
	ids := map[string]string{"conversation_id": req.ConversationID}
	change := []oh.DBOp{
		oh.Exec(
			`INSERT INTO conversations
			   (conversation_id, conversation_type, name, description, avatar_url,
			    public_avatar_cid, public_description, created_by, max_participants, created_at, updated_at,
			    encryption_version, status, is_public, join_allowed_tiers, crypto_model, last_seq)
			 SELECT ?, 'GROUP', ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 'ACTIVE', ?, ?, 'archive', 0
			 WHERE `+applied.SQL,
			append([]interface{}{req.ConversationID, req.Name, nullIfEmpty(req.Description),
				nullIfEmpty(req.AvatarURL), nullIfEmpty(req.PublicAvatarCID),
				nullIfEmpty(req.PublicDescription),
				req.CreatorID, maxP,
				req.CreatedAt, req.CreatedAt, req.IsPublic,
				req.JoinAllowedTiers}, applied.Args...)...,
		),
		// Change[slugClaim]: see Taken below.
		oh.Exec(`UPDATE conversations SET slug = ? WHERE conversation_id = ? AND `+applied.SQL,
			append([]interface{}{nullIfEmpty(req.Slug), req.ConversationID}, applied.Args...)...),
		// A missing owner row means the creator can't see or manage their own group.
		oh.Exec(
			`INSERT INTO conversation_participants
			   (participant_id, conversation_id, user_id, role,
			    acceptance_status, joined_at, server_seq)
			 SELECT ?, ?, ?, 'OWNER', 'ACCEPTED', ?, `+oh.SeqRefSQL()+`
			 WHERE `+applied.SQL,
			append([]interface{}{req.ConversationID + ":" + req.CreatorID,
				req.ConversationID, req.CreatorID, req.CreatedAt, home}, applied.Args...)...,
		),
		// GENESIS — after the owner row, because a participant is what the
		// chain's first link names. It names the creator alone: the
		// first admission extends it, as every later one does.
		//
		// Checked above as every member would check it — which is
		// not trust: the gateway is untrusted by construction, and every
		// member re-verifies against an account key they confirmed.
		oh.Exec(
			`INSERT INTO group_state_links
			   (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
			 SELECT ?, 0, ?, ?, ?, ? WHERE `+applied.SQL,
			append([]interface{}{req.ConversationID, req.GenesisLinkBlob, req.CreatorID,
				req.GenesisAuthorSig, req.CreatedAt}, applied.Args...)...,
		),
	}
	// HOW MANY PUBLIC GROUPS THE CREATOR OWNS, held in the commit: this statement
	// fails on the new row's own key when the creator's live public groups, the new
	// one counted, exceed its plan's limit. No read before the commit decides it, so
	// two creations racing for the last place cannot both land.
	// MUTATION: the statement dropped — a paid account creates without end.
	ownedLimitAt := len(change)
	change = append(change, oh.Exec(
		`INSERT INTO conversations (conversation_id, conversation_type, crypto_model, created_at, updated_at)
		 SELECT conversation_id, conversation_type, crypto_model, created_at, updated_at FROM conversations
		  WHERE conversation_id = ? AND `+applied.SQL+`
		    AND `+oh.LivePublicGroupsOwnedSQL+` > ?`,
		append(append([]interface{}{req.ConversationID}, applied.Args...),
			req.CreatorID, oh.PublicGroupsOwnedLimit(creatorTier))...,
	))
	// The slug's reservation, judged again in the commit, and a grant for it
	// consumed there (oh.NameClaimOps): a slug held, or its grant revoked or
	// spent, since the read above fails the commit at nameClaimAt.
	nameClaimAt := -1
	if req.Slug != "" {
		nameClaimAt = len(change)
		change = append(change, oh.NameClaimOps(claim, applied)...)
	}
	// The group's avatar files are the group's, claimed in its creation's
	// commit as in every later edit (conversation-update): unclaimed,
	// another account could claim a file it saw through discovery, deny the
	// group its own avatar and keep it pinned after the group replaced it. One
	// claim when both avatars are one file.
	// Each is charged to the creator at its measured size, the group photos'
	// bound held in the commit (boundAt: the statements that fail past it).
	avatarFrom := len(change)
	boundAt := map[int]bool{}
	for _, cid := range avatarCIDs {
		ops, at := oh.ClaimGroupAvatarOps(cid, req.ConversationID, caller, avatarSizes[cid], w.Applied())
		boundAt[len(change)+at] = true
		change = append(change, ops...)
	}

	// conversation.created carries the group as the commit wrote it: the row —
	// crypto_model with it, so the creator's own device, the only one whose row
	// predates the answer, learns what its group is — and its one participant.
	// The creator's feed is owed the same (a live-only wake reached
	// only a device online), carrying the conversation topic's seq as
	// server_seq so the row's LWW is one axis whichever topic delivered it.
	// Invitees are told by their admission (participant-add), with its push.
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "conversation.created", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || fp.user_id || '/feed'`,
		JSON:  oh.ConversationSnapshotJSON("c"),
		From: `FROM conversations c
		       JOIN conversation_participants fp ON fp.conversation_id = c.conversation_id AND fp.left_at IS NULL
		       WHERE c.conversation_id = ?`,
		Args: []interface{}{req.ConversationID},
	})

	// How fast an account creates groups: charged last, just before the creation's
	// commit — a creation answered from its record, or refused by a check above
	// (a retryable one included: the avatar not visible yet), costs nothing.
	// MUTATION: no budget — a create-and-delete loop without end.
	if !oh.AckGroupCreateBudgetSpent(caller) {
		return
	}

	w.Commit(oh.Write{
		Home:   home,
		Change: change,
		Event: w.EventFrom(home, "conversation.created", oh.ConversationSnapshotJSON("c"),
			`FROM conversations c WHERE c.conversation_id = ?`, []interface{}{req.ConversationID}, ids, oh.StampServerSeq),
		Owe: owe,
		Taken: func(at int) bool {
			if at == ownedLimitAt {
				oh.AckErrorWithDetails("CONFLICT", oh.GroupLimitMessage, false,
					map[string]interface{}{"reason": oh.ReasonGroupLimit,
						"limit": oh.PublicGroupsOwnedLimit(creatorTier)})
				return true
			}
			if boundAt[at] {
				oh.AckErrorWithDetails("CONFLICT", oh.GroupPhotoLimitMessage, false,
					map[string]interface{}{"reason": oh.ReasonGroupPhotoLimit})
				return true
			}
			if at == nameClaimAt {
				oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNameReserved, false, nil)
				return true
			}
			if at >= avatarFrom && len(avatarCIDs) > 0 {
				oh.AckReason("CONFLICT", "avatar_not_owned", false, nil)
				return true
			}
			if at != slugClaim {
				return false
			}
			oh.AckError("CONFLICT", "slug already taken", false)
			return true
		},
	}, oh.Done(map[string]interface{}{
		"conversation_id":  req.ConversationID,
		"server_timestamp": oh.NowMillis(),
	}), oh.Unguarded())
}

// slugClaim is the change's statement that claims the slug: a constraint it
// breaks is the slug's, never the conversation id's.
const slugClaim = 1

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}
