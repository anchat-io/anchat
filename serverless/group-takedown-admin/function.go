// group-takedown-admin — the operator takes down a PUBLIC group. The rule: the operator may delete a public group whole
// and hold its name; never a user, never a private group, never a DM.
//
// internal: true — an admin caller only (`pnpm takedown`, scripts/group-takedown.mjs,
// under the namespace's admin key), the gate the notices and the gift codes
// have. No client and no account reaches it.
//
// Actions, one per call:
//
//	find     {slug} | {name}                       — public, live groups; nothing written
//	takedown {takedown_id, conversation_id, reason} — idempotent by takedown_id
//	list     {}                                    — past takedowns, newest first
//
// FIND names a group, never a person: its id, name, slug, public description,
// how many members it has and when it was made. No member, owner, creator or
// account id: the operator needs nothing more to act, and a report is not a
// reason to learn who is in a group. A slug is canonicalised and matched
// exactly; a name exactly, case-insensitively (ASCII), at most findLimit groups.
//
// A TAKEDOWN is the owner's delete made by the operator, in ONE commit: the
// same writes (oh.ConversationDeleteOps: every member left, the rooms, the
// blocks, the bans, the exceptions), the same `conversation.deleted` to every
// member's feed with `user_id` the owner — every phone, today's build
// included, applies the shape it knows — and `removed_by: "anchat"`, the same
// avatar release and request ends. Beside them: a notice from AnChat to every
// accepted member and the owner (the notice id IS the takedown id), the group's
// slug held (`held_names`, reason 'takedown') so nobody takes its name next,
// and a row in `group_takedowns`. Guarded on the group still public, live and a
// group as the commit starts: a group made private, or deleted, since it was
// read is refused by name and nothing is written. The reason is stored for the
// operator and never shown to a member. `reserved-name-admin release` gives a
// held slug back; the group itself is gone for good.
//
// A takedown sent again under its id is answered as made (the operator write's
// record, oh.BeginOperatorWrite); the same id with another group or reason is
// CONFLICT request_key_reused.
//
// LOGGING: steps and counts only, never an account, a group's name or a slug.
package main

import (
	"strconv"
	"strings"
	"unicode/utf8"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Action         string `json:"action"`
	Slug           string `json:"slug"`
	Name           string `json:"name"`
	TakedownID     string `json:"takedown_id"`
	ConversationID string `json:"conversation_id"`
	Reason         string `json:"reason"`
}

// takedownRequest is what tells one takedown from another under its id.
type takedownRequest struct {
	TakedownID     string `json:"takedown_id"`
	ConversationID string `json:"conversation_id"`
	Reason         string `json:"reason"`
}

// reasons is the fixed set a takedown is made for.
var reasons = map[string]bool{"terms": true, "illegal": true, "spam": true, "impersonation": true, "other": true}

const (
	// findLimit: the most groups a name finds.
	findLimit = 20
	// listLimit: the most takedowns `list` answers.
	listLimit = 100
	// nameMax: the longest name `find` takes, in characters.
	nameMax = 200
	// noticeNameMax: the most characters of a group's name the notice quotes.
	noticeNameMax = 120
	// noticeLifetimeMs: the notice is shown 30 days.
	noticeLifetimeMs = int64(30) * 24 * 60 * 60 * 1000
)

// The notice every accepted member and the owner gets: fixed words, the group's
// name the only part not ours. No button.
const (
	noticeTitle      = "A group was removed"
	noticeBodyFormat = "AnChat removed the public group “%s” because it broke the Terms of Use."
	noticeBodyNoName = "AnChat removed a public group you were in because it broke the Terms of Use."
)

// publicLiveSQL: the group `c` is a public group nobody deleted.
const publicLiveSQL = `c.conversation_type = 'GROUP' AND COALESCE(c.is_public, 0) = 1 AND c.deleted_at IS NULL`

// memberCountSQL: the group `c`'s current, accepted members — the owner among
// them; never a pending invitee or a join request.
const memberCountSQL = `(SELECT COUNT(*) FROM conversation_participants p
	WHERE p.conversation_id = c.conversation_id AND p.left_at IS NULL
	  AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED')`

const findColumns = `c.conversation_id, c.name, c.slug, c.public_description, ` + memberCountSQL + ` AS member_count, c.created_at`

const findBySlugSQL = `SELECT ` + findColumns + ` FROM conversations c
	WHERE c.slug = ? AND ` + publicLiveSQL

const findByNameSQL = `SELECT ` + findColumns + ` FROM conversations c
	WHERE lower(c.name) = lower(?) AND ` + publicLiveSQL + `
	ORDER BY c.created_at, c.conversation_id LIMIT ?`

const groupReadSQL = `SELECT c.conversation_type, COALESCE(c.created_by, '') AS created_by,
	COALESCE(c.is_public, 0) AS is_public, (c.deleted_at IS NOT NULL) AS deleted,
	COALESCE(c.name, '') AS name, c.slug, ` + memberCountSQL + ` AS member_count
	FROM conversations c WHERE c.conversation_id = ?`

// recipientsSQL: who is told — the accepted members and the owner. Args: the
// group, twice.
const recipientsSQL = `SELECT user_id FROM conversation_participants
	WHERE conversation_id = ? AND left_at IS NULL AND COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	UNION SELECT created_by AS user_id FROM conversations WHERE conversation_id = ? AND created_by IS NOT NULL`

// stillPublicSQL: the takedown's guard, read once as its commit starts.
const stillPublicSQL = `EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id = ? AND ` + publicLiveSQL + `)`

const listSQL = `SELECT takedown_id, slug, reason, member_count, created_at FROM group_takedowns
	ORDER BY created_at DESC, takedown_id LIMIT ?`

type foundRow struct {
	ConversationID    string  `json:"conversation_id"`
	Name              string  `json:"name"`
	Slug              *string `json:"slug"`
	PublicDescription *string `json:"public_description"`
	MemberCount       int     `json:"member_count"`
	CreatedAt         string  `json:"created_at"`
}

type groupRow struct {
	Type        string  `json:"conversation_type"`
	CreatedBy   string  `json:"created_by"`
	IsPublic    int     `json:"is_public"`
	Deleted     int     `json:"deleted"`
	Name        string  `json:"name"`
	Slug        *string `json:"slug"`
	MemberCount int     `json:"member_count"`
}

type takedownRow struct {
	TakedownID  string  `json:"takedown_id"`
	Slug        *string `json:"slug"`
	Reason      string  `json:"reason"`
	MemberCount int     `json:"member_count"`
	CreatedAt   int64   `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "find":
		find(req)
	case "takedown":
		takedown(req)
	case "list":
		list()
	default:
		oh.AckError("VALIDATION_FAILED", "action is find, takedown or list", false)
	}
}

func find(req request) {
	slug := strings.ToLower(strings.TrimSpace(req.Slug))
	name := strings.TrimSpace(req.Name)
	if (slug == "") == (name == "") {
		oh.AckError("VALIDATION_FAILED", "find takes a slug or a name, one of them", false)
		return
	}
	var rows []foundRow
	if slug != "" {
		if !oh.IsValidSlug(slug) {
			oh.AckError("VALIDATION_FAILED", "slug is 3-30 lower-case letters, digits and single hyphens", false)
			return
		}
		if err := oh.DBQueryV2(findBySlugSQL, []interface{}{slug}, &rows); err != nil {
			oh.AckDBError("group-takedown-admin: step:find", err)
			return
		}
	} else {
		if !utf8.ValidString(name) || utf8.RuneCountInString(name) > nameMax {
			oh.AckError("VALIDATION_FAILED", "name is at most "+strconv.Itoa(nameMax)+" characters of text", false)
			return
		}
		if err := oh.DBQueryV2(findByNameSQL, []interface{}{name, findLimit}, &rows); err != nil {
			oh.AckDBError("group-takedown-admin: step:find", err)
			return
		}
	}
	if rows == nil {
		rows = []foundRow{}
	}
	oh.LogInfo("group-takedown-admin: find answered " + strconv.Itoa(len(rows)) + " group(s)")
	oh.AckOk(map[string]interface{}{"groups": rows})
}

// noticeBody is the notice's text for a group named `name`: its control
// characters taken out (no name may make its own group impossible to take down,
// SystemNoticeProblem refusing it), cut to noticeNameMax characters.
func noticeBody(name string) string {
	clean := strings.TrimSpace(oh.WithoutControl(name))
	if clean == "" {
		return noticeBodyNoName
	}
	if utf8.RuneCountInString(clean) > noticeNameMax {
		clean = strings.TrimSpace(string([]rune(clean)[:noticeNameMax])) + "…"
	}
	return strings.Replace(noticeBodyFormat, "%s", clean, 1)
}

func takedown(req request) {
	if !oh.IsNoticeID(req.TakedownID) || !oh.IsUUIDv4(req.TakedownID) {
		oh.AckError("VALIDATION_FAILED", "takedown_id is a UUIDv4 in lower case", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id is required", false)
		return
	}
	if !reasons[req.Reason] {
		oh.AckError("VALIDATION_FAILED", "reason is terms, illegal, spam, impersonation or other", false)
		return
	}

	// First, before every gate: a takedown made and sent again is answered as
	// it was — never NOT_FOUND because the group it deleted is gone.
	w, done := oh.BeginOperatorWrite("group.takedown", req.TakedownID,
		takedownRequest{TakedownID: req.TakedownID, ConversationID: req.ConversationID, Reason: req.Reason})
	if done {
		return
	}

	var rows []groupRow
	if err := oh.DBQueryV2(groupReadSQL, []interface{}{req.ConversationID}, &rows); err != nil {
		oh.AckDBError("group-takedown-admin: step:group_read", err)
		return
	}
	// Two facts apart from "no such group": a group made private (never the
	// operator's to take down) and one deleted already.
	if len(rows) == 0 || rows[0].Type != "GROUP" {
		oh.AckReason("NOT_FOUND", "no_such_group", false, nil)
		return
	}
	g := rows[0]
	if g.Deleted == 1 {
		oh.AckReason("NOT_FOUND", "already_deleted", false, nil)
		return
	}
	if g.IsPublic != 1 {
		oh.AckReason("NOT_FOUND", "not_public", false, nil)
		return
	}
	if g.CreatedBy == "" {
		oh.AckError("SERVER_ERROR", "the group has no owner on record", false)
		return
	}

	// Everyone the owner's delete tells, read before the commit that empties
	// the audience; the owner's feed is in it.
	audience, ok := oh.GroupAudienceFor(req.ConversationID, g.CreatedBy)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the group's members", true)
		return
	}

	now := oh.NowMillis()
	notice := oh.SystemNotice{
		ID: req.TakedownID, Title: noticeTitle, Body: noticeBody(g.Name),
		Audience: "takedown", CreatedAt: now, ExpiresAt: now + noticeLifetimeMs,
	}
	if p := oh.SystemNoticeProblem(notice); p != "" {
		// Our own words and a name stripped of what the check refuses: a
		// problem here is this code's.
		oh.LogError("group-takedown-admin: the notice is malformed: " + p)
		oh.AckError("SERVER_ERROR", "the takedown's notice could not be built", false)
		return
	}

	applied := w.Applied()
	home := audience.ConvTopic
	deletedAt := oh.NowIso()
	data := map[string]interface{}{
		"conversation_id":  req.ConversationID,
		"user_id":          g.CreatedBy,
		"deleted_at":       deletedAt,
		"removed_by":       "anchat",
		"server_timestamp": now,
	}
	ids := map[string]string{"conversation_id": req.ConversationID, "user_id": g.CreatedBy}

	// In this order, all before the delete, which leaves every member and
	// clears the slug: the notice's recipients (the accepted members as the
	// commit finds them), the takedown's row and the held slug (each read from
	// the group's row as it stands).
	change := oh.SystemNoticePublishWhereOps(notice,
		oh.Cond{SQL: recipientsSQL, Args: []interface{}{req.ConversationID, req.ConversationID}}, w.Key(), applied)
	change = append(change,
		oh.Exec(`INSERT INTO group_takedowns (takedown_id, conversation_id, slug, reason, member_count, created_at)
			SELECT ?, c.conversation_id, c.slug, ?, `+memberCountSQL+`, ?
			FROM conversations c WHERE c.conversation_id = ? AND `+applied.SQL,
			append([]interface{}{req.TakedownID, req.Reason, now, req.ConversationID}, applied.Args...)...),
		oh.Exec(`INSERT INTO held_names (name, reason, note, created_at)
			SELECT c.slug, 'takedown', ?, ?
			FROM conversations c WHERE c.conversation_id = ? AND c.slug IS NOT NULL AND `+applied.SQL+`
			ON CONFLICT (name) DO NOTHING`,
			append([]interface{}{req.TakedownID, now, req.ConversationID}, applied.Args...)...),
	)
	change = append(change, oh.ConversationDeleteOps(req.ConversationID, deletedAt, applied)...)

	owe := w.OweTo(home, audience.FeedCopy("conversation.deleted", data, ids, false), audience.FeedTopics)
	owe = append(owe, w.OweRelease(oh.AvatarOwnerOfConversation(req.ConversationID))...)
	owe = append(owe, w.OweRequestEndsOfDelete(req.ConversationID, deletedAt)...)

	var slug interface{}
	if g.Slug != nil {
		slug = *g.Slug
	}
	if w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.Cond{SQL: stillPublicSQL, Args: []interface{}{req.ConversationID}},
		Change: change,
		Event:  w.Event(home, "conversation.deleted", data, ids, 0),
		Owe:    owe,
	}, oh.Done(map[string]interface{}{
		"takedown_id":     req.TakedownID,
		"conversation_id": req.ConversationID,
		"slug":            slug,
		"member_count":    g.MemberCount,
		"deleted_at":      deletedAt,
	}), oh.RefusedFrom(`CASE WHEN EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND deleted_at IS NOT NULL)
		THEN `+oh.RefusalSQL("NOT_FOUND", "already_deleted")+`
		ELSE `+oh.RefusalSQL("NOT_FOUND", "not_public")+` END`, req.ConversationID)) {
		oh.LogInfo("group-takedown-admin: taken down; " + strconv.Itoa(g.MemberCount) + " member(s), " +
			strconv.Itoa(len(audience.FeedTopics)) + " feed(s) told")
	}
}

func list() {
	var rows []takedownRow
	if err := oh.DBQueryV2(listSQL, []interface{}{listLimit}, &rows); err != nil {
		oh.AckDBError("group-takedown-admin: step:list", err)
		return
	}
	if rows == nil {
		rows = []takedownRow{}
	}
	oh.AckOk(map[string]interface{}{"takedowns": rows})
}
