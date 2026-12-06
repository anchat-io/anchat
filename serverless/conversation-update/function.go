// conversation-update — handler for `conversation.update`.
//
// Sparse update of conversation metadata (name, description, avatar_url,
// slug, join_allowed_tiers, screenshot_block_enabled, settings).
// Caller must be an OWNER or ADMIN of the group (join_allowed_tiers: the OWNER
// only). A group alone is edited here: a room by room.update, a direct
// conversation by nobody.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string                 `json:"conversation_id"`
	Nonce          string                 `json:"nonce"` // for idempotency on retried updates
	Changes        map[string]interface{} `json:"changes"`
	UpdatedAt      string                 `json:"updated_at"`
	// How far the deciding device had read the conversation's topic when the
	// user decided: a pointer, because 0 is an answer and
	// absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

// Whitelist of columns the client may patch.
//
// `crypto_model` IS ABSENT FROM THIS MAP ON PURPOSE (migration 0050), and the
// absence is load-bearing rather than an oversight to be tidied up later.
//
// It records which bargain a conversation was created under — forward secrecy,
// or a permanent archive every member can read. Allowing it to be patched would
// mean a private group could be turned into an archived one and its entire past
// handed to whoever joined next, without a single person who spoke in it having
// agreed to that. The same reasoning is why history is not read off `is_public`,
// which IS patchable and sits three lines below.
//
// The update ignores a key outside this list silently, so absence alone
// would make an attempt to change the model look like it succeeded. It is
// refused by name below instead. Do not add it here.
var columns = []string{
	"name",
	"description",
	"avatar_url",
	"avatar_encryption_key",
	"public_avatar_cid",
	"public_description",
	"slug",
	"join_allowed_tiers",
	"screenshot_block_enabled",
	"member_list_hidden",
	"background_id",
	"settings",
}

// refusedByName: columns that are never patched, each with the reason the
// caller hears. A refused request is refused whole (see crypto_model below).
var refusedByName = []struct{ column, reason string }{
	{"is_public", "group_type_is_fixed"},
	{"status", "status_is_not_updated_here"},
	{"max_participants", "max_participants_is_not_updated_here"},
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || len(req.Changes) == 0 {
		oh.AckError("VALIDATION_FAILED", "conversation_id and changes required", false)
		return
	}
	if req.UpdatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "updated_at required", false)
		return
	}
	// REFUSED BY NAME, NOT MERELY LEFT OUT OF THE ALLOWLIST.
	//
	// The update skips a column it does not allow and carries on, so a patch
	// of {name, crypto_model} would change the name, discard the model and
	// answer OK — "your change applied" and "half of it was thrown away" as the
	// same reply. For a column whose whole purpose is that it never changes, the
	// caller has to hear that it never changes.
	if _, ok := req.Changes["crypto_model"]; ok {
		oh.AckError("VALIDATION_FAILED",
			"crypto_model is fixed when a conversation is created and cannot be changed", false)
		return
	}

	for _, r := range refusedByName {
		if _, ok := req.Changes[r.column]; ok {
			oh.AckReason("VALIDATION_FAILED", r.reason, false, nil)
			return
		}
	}
	// Every value typed and bounded before anything reads it: a group's row is served to every member and carried in each of its
	// events, and a flag is a boolean or 0/1 — "01" or "1.0" passed the tier
	// gate below as false and was stored by SQLite as 1. In the allowlist's
	// order, so the same request is refused for the same field every time.
	for _, col := range columns {
		v, ok := req.Changes[col]
		if !ok {
			continue
		}
		if problem := oh.GroupFieldProblem(col, v); problem != "" {
			oh.AckErrorWithDetails("VALIDATION_FAILED", problem, false,
				map[string]interface{}{"reason": oh.FieldProblemReason(problem), "field": col})
			return
		}
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// The nonce is the request's own part of its key: without one every edit
	// of this conversation by this caller shares a key, and the next is
	// answered as the first.
	if req.Nonce == "" {
		oh.AckError("VALIDATION_FAILED", "nonce required", false)
		return
	}

	// Right after auth, before the existence, admin and tier gates: an edit this caller made and sends again is
	// answered as it was — never refused because the caller is no admin any
	// more, or the tier lapsed since, and never written again over an edit
	// made since.
	w, done := oh.BeginWrite("conversation.update", caller,
		oh.RequestKey(req.ConversationID, "update", req.Nonce), req)
	if done {
		return
	}

	// Who may join is a group's alone: refused for anything else below, rather
	// than written ungated to a conversation nothing reads it on.
	_, joinTiersChange := req.Changes["join_allowed_tiers"]

	// Convo exists + caller is admin/participant. A read that failed is said,
	// never taken for "no such conversation".
	var rows []struct {
		Type            string `json:"conversation_type"`
		CreatedBy       string `json:"created_by"`
		IsPublic        int    `json:"is_public"`
		JoinTiers       string `json:"join_allowed_tiers"`
		AvatarURL       string `json:"avatar_url"`
		PublicAvatarCID string `json:"public_avatar_cid"`
		Slug            string `json:"slug"`
	}
	if !oh.DBQueryInto(
		`SELECT conversation_type, COALESCE(created_by, '') AS created_by, COALESCE(is_public, 0) AS is_public,
		        COALESCE(join_allowed_tiers, '') AS join_allowed_tiers,
		        COALESCE(avatar_url, '') AS avatar_url, COALESCE(public_avatar_cid, '') AS public_avatar_cid,
		        COALESCE(slug, '') AS slug
		 FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the conversation", true)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	conv := rows[0]
	home := "conversation/" + req.ConversationID
	if joinTiersChange && conv.Type != "GROUP" {
		oh.AckError("VALIDATION_FAILED", "join_allowed_tiers applies to groups only", false)
		return
	}
	// A room (CHANNEL) is edited by room.update, never here: no client
	// sends conversation.update for a room's conversation id — the group screen
	// and the chat both write to the GROUP's id — and a room is governed by its
	// group, so a right to edit it would be the group admin's alone. Left to the
	// participant gate below, any member of the room, a demoted admin included,
	// could change its name, status, slug or settings. Final, whoever asks.
	if conv.Type == "CHANNEL" {
		oh.AckReason("VALIDATION_FAILED", "room_edited_by_room_update", false, nil)
		return
	}
	// Only a group is edited here: a row of any other type
	// carries none of a group's settings to set. (A DM was the case this named
	// until DMs left the server.) Final, whoever asks.
	if conv.Type != "GROUP" {
		oh.AckReason("VALIDATION_FAILED", "only_a_group_is_edited", false, nil)
		return
	}
	if !oh.IsAdmin(req.ConversationID, caller) {
		refusedWithGroup(home, req.ConversationID, caller, "AUTH_FORBIDDEN", "only OWNER or ADMIN can update", "not_an_admin")
		return
	}
	// Who may join is the OWNER's. Ownership authority is
	// `conversations.created_by`, as conversation-delete and
	// conversation-transfer-owner read it.
	if joinTiersChange && conv.CreatedBy != caller {
		refusedWithGroup(home, req.ConversationID, caller, "AUTH_FORBIDDEN",
			"only the group's OWNER can change who may join", "join_list_is_the_owners")
		return
	}

	// What the tier gates below judged on that this very edit can change: the
	// join list, when the gate let it through only for being the one there
	// now; and, for a FREE admin, that the group is private. Each becomes the
	// commit's guard (judgedJoinTiers, judgedPrivate): read once before
	// anything changes, so an edit judged on one state is never written over
	// another.
	judgedJoinTiers, judgedPrivate := 0, 0

	// Server-authoritative tier gates for GROUP edits (mirror client
	// canManageGroup + premium feature gates). Enforced so a modified client
	// can't bypass the UI lock.
	actorTier, err := oh.ResolveTier(caller)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	// Premium-only group feature: screenshot protection.
	if oh.FlagValue(req.Changes["screenshot_block_enabled"]) == 1 && !oh.RequiresPaidTier(actorTier) {
		refusedWithGroup(home, req.ConversationID, caller, "TIER_GATE",
			"screenshot protection requires Premium or VIP", "screenshot_protection_needs_paid")
		return
	}
	// Picking a group chat background is Premium/VIP. The gate is
	// on SETTING only — every member renders whatever is stored regardless of
	// their own tier, and clearing back to the default stays open so a
	// downgraded admin is never stuck with a background they cannot remove.
	if bg, ok := req.Changes["background_id"]; ok {
		if str, _ := bg.(string); str != "" && str != "default" && !oh.RequiresPaidTier(actorTier) {
			refusedWithGroup(home, req.ConversationID, caller, "TIER_GATE",
				"chat backgrounds require Premium or VIP", "background_needs_paid")
			return
		}
	}
	// Who may ask to join: VIP-only is a VIP's to set. Judged on
	// a CHANGE only — a Premium owner of a group a VIP
	// made VIP-only (ownership handed over) still edits it and may open it to
	// Premium+; they cannot make it VIP-only again. An admin never sets the
	// join list at all (above: join_list_is_the_owners). A
	// list let through only because it is the one there now is written only
	// while it still is (the guard): another admin's change in between is
	// not overwritten with a list this one may not set.
	if raw, ok := req.Changes["join_allowed_tiers"]; ok {
		next, isStr := raw.(string)
		if !isStr {
			oh.AckError("VALIDATION_FAILED", "join_allowed_tiers must be a string", false)
			return
		}
		if !oh.CanSetJoinAllowedTiers(actorTier, next) {
			if !oh.SameJoinTiers(conv.JoinTiers, next) {
				refusedWithGroup(home, req.ConversationID, caller, "TIER_GATE",
					"VIP-only groups require VIP", "vip_only_needs_vip")
				return
			}
			judgedJoinTiers = 1
		}
	}
	// FREE may only manage groups that fit the FREE limits (a small private
	// group). is_public or >5 members = over-limit → read-only for FREE. (5
	// mirrors the gates.ts const.) "Owns at most one private group" is no longer
	// the server's to count: private groups left it (migration 0212), and
	// the rule lives with the members' phones.
	if actorTier == "FREE" {
		over := conv.IsPublic == 1
		// #5: count occupied seats (ACCEPTED, not-left) — NOT PENDING
		// invitees. The old CountActiveMembers counted PENDING rows, so a
		// public→private downgrade was wrongly blocked for a FREE group that
		// only had pending invitations (≤5 real members).
		if !over && oh.CountAcceptedMembers(req.ConversationID) > 5 {
			over = true
		}
		if over {
			refusedWithGroup(home, req.ConversationID, caller, "TIER_GATE",
				"Free tier can't manage groups beyond the Free limits", "free_limits")
			return
		}
		judgedPrivate = 1
	}

	// Slug change validation + reserved enforcement (the server is the real
	// gate). Validate type AND format on the exact value that will be written,
	// so a non-string or non-canonical/reserved slug can't be smuggled into the
	// UPDATE. A reserved slug (held by the operator) is taken only with a grant
	// the operator gave the caller's account, consumed in the commit (oramahost/reservednames.go); the group's own
	// slug sent again is not taken anew, and is not judged.
	var claim *oh.NameClaim
	if rawSlug, ok := req.Changes["slug"]; ok {
		s, isStr := rawSlug.(string)
		if !isStr {
			oh.AckError("VALIDATION_FAILED", "slug must be a string", false)
			return
		}
		if s != "" {
			if !oh.IsValidSlug(s) {
				refusedWithGroup(home, req.ConversationID, caller, "VALIDATION_FAILED", "invalid slug", "invalid_slug")
				return
			}
			// Collision. A taken slug is a permanent answer the user can act on,
			// so it is named CONFLICT `slug_taken` here. One taken between this
			// read and the commit fails the commit on the unique index (0025),
			// and the row's Taken below answers it the same, nothing written:
			// the client names the refusal by this reason. A
			// read that failed is said, never taken for "free".
			var slugTaken []struct {
				ID string `json:"conversation_id"`
			}
			if !oh.DBQueryInto(
				`SELECT conversation_id FROM conversations WHERE slug = ? LIMIT 1`,
				[]interface{}{s}, &slugTaken,
			) {
				oh.AckError("STORAGE_ERROR", "could not read whether the slug is taken", true)
				return
			}
			if len(slugTaken) > 0 && slugTaken[0].ID != req.ConversationID {
				refusedWithGroup(home, req.ConversationID, caller, "CONFLICT", "slug_taken", "slug_taken")
				return
			}
			// Then its reservation, for a slug the group does not hold already.
			if s != conv.Slug {
				c := oh.NameClaim{Name: s, Key: s, Kind: oh.NameKindSlug, UserID: caller}
				reservation, ok := oh.NameReservation(c)
				if !ok {
					oh.AckError("STORAGE_ERROR", "could not read whether the slug is reserved", true)
					return
				}
				if reservation == oh.NameReserved {
					refusedWithGroup(home, req.ConversationID, caller, "AUTH_FORBIDDEN", "this slug is reserved", "slug_reserved")
					return
				}
				claim = &c
			}
		}
	}

	// The columns the request names, in one statement whatever they are.
	update := oh.SparseSet(columns, req.Changes)
	if len(update.Changed) == 0 {
		oh.AckError("VALIDATION_FAILED", "no allowed fields in changes", false)
		return
	}

	// TAKEN ONLY FROM A DEVICE THAT KNEW THE LAST CHANGE OF EACH FIELD IT SETS
	// (oramahost/decisions.go). Per field: two admins renaming
	// and re-describing a group at once both land, and a rename queued on a
	// phone that never saw another admin's (or its own account's other device's)
	// later rename is refused `stale_write` — the group keeps the later name on
	// every device. Two admins are two deciders, as two devices of one are.
	d, ok := oh.Decide(caller, home, "conversation", "", update.Names, req.BaseSeq)
	if !ok {
		return
	}

	// ONE commit: the edit, the seq it is announced at (last_seq),
	// its event on the conversation topic and a copy to every participant's
	// feed, each the conversation row as the commit wrote it — every column,
	// not just the ones in this edit, through the expression of the builder
	// every conversation event uses (ConversationJSON), so the columns a
	// member is told cannot drift between emitters. It used
	// to be read back after the commit, and carried whatever another edit had
	// written by then at this one's seq; a retry that found only its marker
	// announced it again at a seq read after its own commit, one another
	// commit on the topic may have moved.
	//
	// GUARDED on what the tier gates judged (judgedJoinTiers, judgedPrivate);
	// the guard always holds otherwise (a conversation row is never removed).
	// Refused, the edit is what a run of it now would answer — TIER_GATE: the
	// state it was judged on moved to one this caller's tier may not edit.
	// Recorded, so every later send of it meets the same answer. The decision's
	// staleness joins it (judged), and keeps its own name (stale_write); a
	// gate's moved state is told first.
	// A NEW AVATAR FILE IS MEASURED AND CHARGED: the
	// stored object under the avatar cap, sealed (a public avatar is the same
	// file under the same cap), its size charged to this admin in the claim's
	// commit (ClaimGroupAvatarOps). Measured before the commit, never in it:
	// larger than any avatar, or never uploaded here, is refused for good with
	// the group handed back; not yet visible on this node, or a host failure,
	// is retried. A file the group shows already was measured when it was set.
	shown := map[string]bool{oh.AvatarCID(conv.AvatarURL): true, oh.AvatarCID(conv.PublicAvatarCID): true}
	measured := map[string]int64{}
	for _, col := range []string{"avatar_url", "public_avatar_cid"} {
		v, _ := req.Changes[col].(string)
		cid := oh.AvatarCID(v)
		if cid == "" || shown[cid] {
			continue
		}
		if _, done := measured[cid]; done {
			continue
		}
		size, refusal := oh.MeasureStoredAtMost(cid, oh.AvatarMaxSealedBytes())
		if refusal != nil {
			if refusal.Retryable {
				refusal.Ack("avatar")
			} else {
				refusedWithGroup(home, req.ConversationID, caller, refusal.Code, refusal.Reason, refusal.Reason)
			}
			return
		}
		measured[cid] = size
	}

	applied := w.Applied()
	args := append([]interface{}{}, update.Args...)
	args = append(args, req.UpdatedAt, home, req.ConversationID)
	args = append(args, applied.Args...)
	ids := map[string]string{"conversation_id": req.ConversationID}
	feeds := oh.ParticipantFeeds(req.ConversationID)
	// Every current participant's feed (summaries lists, idle clients),
	// pending invitees among them — their invitation shows the group as it is
	// — never a join request still pending, whose requester was never
	// admitted (ParticipantFeeds).
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "conversation.updated", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `a.topic`,
		JSON:  oh.ConversationJSON("c"),
		From:  `FROM conversations c JOIN (` + feeds.SQL + `) a WHERE c.conversation_id = ?`,
		Args:  append(append([]interface{}{}, feeds.Args...), req.ConversationID),
	})
	// The superseded group-avatar files are reclaimed — an unpin on
	// the storage network, which no commit can hold, so it is a job the commit
	// OWES (OweUnpinSuperseded): written only where the edit applies, so a
	// refused or failed edit unpins nothing; left owed by a run that stops
	// after the commit, never forgotten. One job for the group however many of
	// its avatars changed: it releases, when it runs, every file the group
	// claimed and no longer shows, and none another group still shows.
	owner := oh.AvatarOwnerOfConversation(req.ConversationID)
	for _, c := range []struct{ col, old string }{{"avatar_url", conv.AvatarURL}, {"public_avatar_cid", conv.PublicAvatarCID}} {
		raw, ok := req.Changes[c.col]
		if !ok {
			continue
		}
		newValue, _ := raw.(string)
		if unpin := w.OweUnpinSuperseded(c.old, newValue, owner); len(unpin) > 0 {
			owe = append(owe, unpin...)
			break
		}
	}
	change := []oh.DBOp{oh.Exec(
		`UPDATE conversations SET `+update.Set+`, updated_at = ?, last_seq = `+oh.SeqRefSQL()+`
		 WHERE conversation_id = ? AND `+applied.SQL,
		args...,
	)}
	// The new slug's reservation, judged again in the commit, and a grant for
	// it consumed there (oh.NameClaimOps): held, or its grant revoked or spent,
	// since the read above fails the commit at nameClaimAt.
	nameClaimAt := -1
	if claim != nil {
		nameClaimAt = len(change)
		change = append(change, oh.NameClaimOps(*claim, applied)...)
	}
	// A new avatar file is this conversation's, claimed in this commit: a file another owner holds as its avatar, or a message as its
	// attachment, fails the commit — naming it here would keep that file
	// pinned after its owner deleted or replaced it. The group's avatar and
	// its public avatar may be one file: claimed once.
	// A new one is charged to this admin, and its quota held in the commit
	// (quotaAt: the statements that fail when it would be exceeded).
	claimed := map[string]bool{}
	quotaAt := map[int]bool{}
	for _, col := range []string{"avatar_url", "public_avatar_cid"} {
		v, _ := req.Changes[col].(string)
		cid := oh.AvatarCID(v)
		if cid == "" || claimed[cid] {
			continue
		}
		claimed[cid] = true
		size, isNew := measured[cid]
		if !isNew {
			change = append(change, oh.ClaimAvatarOps(cid, oh.AvatarOwnerOfConversation(req.ConversationID), w.Applied())...)
			continue
		}
		ops, at := oh.ClaimGroupAvatarOps(cid, req.ConversationID, caller, size,
			oh.StorageQuotaBytes(actorTier), oh.NowMillis(), w.Applied())
		if at >= 0 {
			quotaAt[len(change)+at] = true
		}
		change = append(change, ops...)
	}
	judged := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?
		         AND (? = 0 OR COALESCE(join_allowed_tiers, '') = ?)
		         AND (? = 0 OR COALESCE(is_public, 0) = 0))`,
		Args: []interface{}{req.ConversationID, judgedJoinTiers, conv.JoinTiers, judgedPrivate},
	}
	// And the caller still an owner or admin of the group as the commit starts: the read above names the refusal; a demotion landing
	// after it edits nothing, refused by name with the group as the server
	// holds it — the device laid the edit over its row before sending.
	w.Commit(oh.Write{
		Home:   home,
		Guard:  d.Within(oh.AndCond(oh.AdminStands(req.ConversationID, caller), judged)),
		Change: append(change, d.Record(w)),
		// The row's own statement breaks one key, the slug's unique index
		// (0025): another group took it since the read above. The name claim's
		// first statement (nameClaimAt) breaks held_names' when the slug is
		// reserved and not granted. Every other statement after the row's is an
		// avatar file's (ClaimAvatarOps) but the last, the
		// decision's upsert, which breaks no key: a new file's quota statement
		// (quotaAt) is the charged storage past the tier's quota, the rest the
		// file being another owner's.
		Taken: func(at int) bool {
			if at == 0 {
				refusedWithGroup(home, req.ConversationID, caller, "CONFLICT", "slug_taken", "slug_taken")
				return true
			}
			if at == nameClaimAt {
				refusedWithGroup(home, req.ConversationID, caller, "AUTH_FORBIDDEN", "this slug is reserved", oh.ReasonNameReserved)
				return true
			}
			if quotaAt[at] {
				refusedWithGroup(home, req.ConversationID, caller, "TIER_GATE",
					"storage quota exceeded for your tier", oh.UploadQuotaFull)
				return true
			}
			refusedWithGroup(home, req.ConversationID, caller, "CONFLICT", "avatar_not_owned", "avatar_not_owned")
			return true
		},
		Event: w.EventFrom(home, "conversation.updated", oh.ConversationJSON("c"),
			`FROM conversations c WHERE c.conversation_id = ?`, []interface{}{req.ConversationID},
			ids, oh.StampServerSeq),
		Owe: owe,
	}, oh.Done(map[string]interface{}{"conversation_id": req.ConversationID}),
		oh.AdminRefusalAs(req.ConversationID, caller, notAnAdmin(home, req.ConversationID, caller),
			d.RefusalOrRestoring(judged, groupChanged(home, req.ConversationID), staleRestore(home, req.ConversationID))))
}

// notAnAdmin is the commit's refusal when the caller is no owner or admin of
// the group any more (AUTH_FORBIDDEN not_an_admin), carrying the group back as
// refusedWithGroup does — to a caller still in it (a join request is not), and
// nothing to one who is not.
func notAnAdmin(home, conversationID, caller string) oh.Answer {
	return oh.RefusedFrom(`json_object('result', NULL, 'error', json_object(
		'code', 'AUTH_FORBIDDEN', 'message', 'not_an_admin', 'retryable', json('false'),
		'details', json_object('reason', 'not_an_admin', 'topic', ?,
		  'server_seq', COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0),
		  'restore', CASE WHEN EXISTS (SELECT 1 FROM conversation_participants p
		                                WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at IS NULL
		                                  AND NOT `+oh.JoinRequestRowSQL("p")+`)
		             THEN json_object('type', 'conversation.updated',
		               'data', json((SELECT `+groupRestoreJSON(`c`)+` FROM conversations c WHERE c.conversation_id = ?)))
		             END)))`,
		home, home, conversationID, caller, home, conversationID)
}

// A refusal of this edit sends the group back as the server holds it. The edit was written to the device's own row before the
// server saw it, and a refused edit is never sent again: nothing else brings
// the row back, so the value the device laid over it would stay for good (a
// taken slug showing as the group's link). Shaped as a stale refusal's restore
// — details.topic, details.server_seq, details.restore{type, data} — and
// applied by the device the same way, under the same compare, so the two
// cannot drift. Sent only to a caller still in the group — an accepted member
// or a pending invitee: a caller who is not is told no, and is given nothing of
// it. A join request is not "in the group": any edit a requester
// sent used to hand it the whole row, the avatar's key and the settings among
// it, without its ever being admitted.
//
// `server_seq` is the topic's tip as this refusal reads it, exactly as
// staleRestore stamps it (the row read reflects every event at or below it).
type groupRestore struct {
	// The group as JSON text: the host answers a TEXT column as a string.
	Data      string `json:"data"`
	ServerSeq int64  `json:"server_seq"`
}

// refusedWithGroup answers `code` for `reason`, for good, and carries the group
// back when the caller is still in it. A read that failed is said, retryable:
// the refusal is not turned into one without its restore.
func refusedWithGroup(home, conversationID, caller, code, message, reason string) {
	var rows []groupRestore
	if !oh.DBQueryInto(
		`SELECT `+groupRestoreJSON(`c`)+` AS data,
		        COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0) AS server_seq
		 FROM conversations c
		 WHERE c.conversation_id = ?
		   AND EXISTS (SELECT 1 FROM conversation_participants p
		                WHERE p.conversation_id = c.conversation_id AND p.user_id = ? AND p.left_at IS NULL
		                  AND NOT `+oh.JoinRequestRowSQL("p")+`)`,
		[]interface{}{home, home, conversationID, caller}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the group for its refusal", true)
		return
	}
	details := map[string]interface{}{"reason": reason}
	if len(rows) == 1 {
		details["topic"] = home
		details["server_seq"] = rows[0].ServerSeq
		details["restore"] = map[string]interface{}{"type": "conversation.updated", "data": json.RawMessage(rows[0].Data)}
	}
	oh.AckErrorWithDetails(code, message, false, details)
}

// groupRestoreJSON is the group as `c` holds it, every column, at the topic's tip.
func groupRestoreJSON(c string) string {
	return `json_set(` + oh.ConversationJSON(c) + `, '$.server_seq',
		         COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0))`
}

// groupChanged is the commit's refusal when the state its tier gates judged
// moved (TIER_GATE group_changed), carrying the group like refusedWithGroup.
func groupChanged(home, conversationID string) oh.Answer {
	return oh.RefusedFrom(`json_object('result', NULL, 'error', json_object(
		'code', 'TIER_GATE', 'message', 'group_changed', 'retryable', json('false'),
		'details', json_object('reason', 'group_changed', 'topic', ?,
		  'server_seq', COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0),
		  'restore', json_object('type', 'conversation.updated',
		    'data', json((SELECT `+groupRestoreJSON(`c`)+` FROM conversations c WHERE c.conversation_id = ?))))))`,
		home, home, home, conversationID)
}

// staleRestore is the group as the server holds it, sent back with a stale
// edit's refusal as the `conversation.updated` its apply reads. The newer edit's event cannot be counted on to
// bring the device back: a phone whose edit is still in flight applies that
// event and lays its own pending value back over it, at the event's seq, so
// when the refusal arrives the row already stands at that seq showing a value
// the server never took — and every later delivery of the same event is the
// same seq again.
//
// Its `server_seq` is the conversation topic's tip as this refusal reads it,
// not the refusal's own server_seq (the last other decision on the fields this
// edit set): the row read here reflects every event at or below the tip, and a
// device may already have applied, with its value laid over it, a later edit
// of ANOTHER field — at a seq above that decision, which a restore stamped
// with the decision would lose to. The same stamp a room's snapshot carries
// (MirrorIntoRooms). A refused commit allocates no seq, so the tip is the
// last one written.
func staleRestore(home, conversationID string) oh.Restore {
	return oh.Restore{
		Type: "conversation.updated",
		JSON: `json_set(` + oh.ConversationJSON("c") + `, '$.server_seq',
		         COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0))`,
		From: `FROM conversations c WHERE c.conversation_id = ?`,
		Args: []interface{}{home, conversationID},
	}
}
