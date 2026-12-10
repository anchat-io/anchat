// system-notice-admin — AnChat's own notices to one account or many. `system_notices` and
// `system_notice_recipients` (migration 0312), the copies built by
// oramahost/systemnotices.go.
//
// internal: true — an admin caller only (`pnpm notice:<env>`,
// scripts/system-notice.mjs, under the namespace's admin key), the gate the gift
// codes and the trial offer have. No client and no account can publish a notice,
// so a card the app draws as "From AnChat" came through here.
//
// Actions, one per call:
//
//	count     {audience}                 — how many accounts it reaches now; nothing written
//	publish   {notice_id, title, body, target?, expires_at, audience} — idempotent by notice_id
//	          (target: plans:PREMIUM, plans:VIP, update:<build> or group:<slug> <label>,
//	          oh.SystemNoticeActionProblem)
//	list      {}                         — the notices, newest first, with their delivery counts
//	withdraw  {notice_id}                — no longer shown on any device that holds it
//
// audience is {"kind":"user","username":…}, {"kind":"tier","tier":"FREE"|"PREMIUM"|"VIP"},
// {"kind":"trial"} (an account whose trial grants now) or {"kind":"everyone"}.
// Only finished, live accounts are chosen (is_active = 1, not deleted). The
// choice is made here, at the moment of publishing, and a notice reaches no
// account that joins the tier later.
//
// A publish is IDEMPOTENT BY ITS ID: the admin script draws the id once and
// prints it before it sends, so a run whose answer was lost is sent again with
// `--id`. A held id with the same notice (title, body, button, audience) is
// answered as that notice, `published_now: false`, and its owed wakes are
// drained again; nothing is chosen or written twice. A held id with another
// notice is CONFLICT notice_exists, never an overwrite. The expiry is the held
// one's (a retry computes its own from its own clock).
//
// A publish is ONE commit, bounded: at most maxRecipients accounts. A larger
// audience is refused by name (VALIDATION_FAILED audience_too_large, with its
// size and the bound) before anything is written; `count` answers the bound
// beside the size.
//
// What the server learns is what it held already: who it chose. Nothing a
// device does with a notice (opened, closed) is reported back.
//
// LOGGING: steps and counts only, never an account or a username.
package main

import (
	"encoding/json"
	"strconv"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type audience struct {
	Kind     string `json:"kind"`
	Username string `json:"username"`
	Tier     string `json:"tier"`
}

type request struct {
	Action    string    `json:"action"`
	NoticeID  string    `json:"notice_id"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	Target    string    `json:"target"`
	ExpiresAt int64     `json:"expires_at"`
	Audience  *audience `json:"audience"`
}

// liveAccountsSQL: every finished account that was not deleted, in a fixed order.
const liveAccountsSQL = `SELECT user_id FROM users
	WHERE is_active = 1 AND deleted_at IS NULL ORDER BY user_id`

// byUsernameSQL: the finished, live account a username's directory tag names.
const byUsernameSQL = `SELECT user_id FROM users
	WHERE username_tag = ? AND is_active = 1 AND deleted_at IS NULL`

// inTrialSQL: the finished, live accounts with a trial line that grants now.
const inTrialSQL = `SELECT DISTINCT u.user_id FROM users u
	JOIN subscriptions s ON s.user_id = u.user_id
	WHERE u.is_active = 1 AND u.deleted_at IS NULL
	  AND s.source = 'TRIAL' AND ` + oh.SubscriptionGrantsSQL + `
	ORDER BY u.user_id`

// tierChunk: the accounts one tier read judges (oh.ResolveTiersStrict, the one
// rule every tier reader uses).
const tierChunk = 500

// maxRecipients bounds the accounts one publish chooses. A publish is one
// commit: the recipient rows, an owed copy and an event per account, set-based.
// The largest such fan-out a commit is proven to carry is a public group's
// message to its members (oh.PublicGroupMaxMembers, owed.go: 1026 copies in its
// commit), so a notice's is held to the same.
const maxRecipients = oh.PublicGroupMaxMembers

// listLimit: the most notices `list` answers, newest first.
const listLimit = 200

const noticeColumns = `notice_id, title, body, action, audience, recipient_count, created_at, expires_at, withdrawn_at`

type noticeRow struct {
	NoticeID       string  `json:"notice_id"`
	Title          string  `json:"title"`
	Body           string  `json:"body"`
	Action         *string `json:"action"`
	Audience       string  `json:"audience"`
	RecipientCount int     `json:"recipient_count"`
	CreatedAt      int64   `json:"created_at"`
	ExpiresAt      int64   `json:"expires_at"`
	WithdrawnAt    *int64  `json:"withdrawn_at"`
}

type idRow struct {
	UserID string `json:"user_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "count":
		count(req)
	case "publish":
		publish(req)
	case "list":
		list()
	case "withdraw":
		withdraw(req)
	default:
		oh.AckError("VALIDATION_FAILED", "action is count, publish, list or withdraw", false)
	}
}

// audienceLabel is what `list` shows of the choice. A username is never kept:
// the label of a notice to one account is "user".
func audienceLabel(a *audience) (string, bool) {
	if a == nil {
		return "", false
	}
	switch a.Kind {
	case "user":
		return "user", a.Username != "" && a.Tier == ""
	case "tier":
		ok := (a.Tier == "FREE" || a.Tier == "PREMIUM" || a.Tier == "VIP") && a.Username == ""
		return "tier:" + a.Tier, ok
	case "trial", "everyone":
		return a.Kind, a.Username == "" && a.Tier == ""
	}
	return "", false
}

// recipients is the accounts `a` chooses now, distinct, in a fixed order. ok is
// false when it has answered the call (a refusal or a failed read).
func recipients(a *audience) (ids []string, ok bool) {
	switch a.Kind {
	case "user":
		norm, err := oh.NormalizeUsername(a.Username)
		if err != nil {
			oh.AckError("VALIDATION_FAILED", "username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
			return nil, false
		}
		pepper, ok := oh.AckPepperOrFail("system-notice-admin")
		if !ok {
			return nil, false
		}
		tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
		if err != nil {
			oh.AckError("SERVER_ERROR", "could not tag the username", false)
			return nil, false
		}
		return readIDs(byUsernameSQL, tag)
	case "trial":
		return readIDs(inTrialSQL)
	case "everyone":
		return readIDs(liveAccountsSQL)
	case "tier":
		all, ok := readIDs(liveAccountsSQL)
		if !ok {
			return nil, false
		}
		for start := 0; start < len(all); start += tierChunk {
			end := start + tierChunk
			if end > len(all) {
				end = len(all)
			}
			tiers, err := oh.ResolveTiersStrict(all[start:end])
			if err != nil {
				oh.AckDBError("system-notice-admin: step:tiers_read", err)
				return nil, false
			}
			for _, id := range all[start:end] {
				if tiers[id] == a.Tier {
					ids = append(ids, id)
				}
			}
		}
		return ids, true
	}
	oh.AckError("VALIDATION_FAILED", "audience.kind is user, tier, trial or everyone", false)
	return nil, false
}

func readIDs(sql string, args ...interface{}) ([]string, bool) {
	var rows []idRow
	if err := oh.DBQueryV2(sql, args, &rows); err != nil {
		oh.AckDBError("system-notice-admin: step:audience_read", err)
		return nil, false
	}
	ids := make([]string, 0, len(rows))
	seen := make(map[string]bool, len(rows))
	for _, r := range rows {
		if r.UserID != "" && !seen[r.UserID] {
			seen[r.UserID] = true
			ids = append(ids, r.UserID)
		}
	}
	return ids, true
}

func count(req request) {
	if _, ok := audienceLabel(req.Audience); !ok {
		oh.AckError("VALIDATION_FAILED", "audience is {kind: user, username}, {kind: tier, tier}, {kind: trial} or {kind: everyone}", false)
		return
	}
	ids, ok := recipients(req.Audience)
	if !ok {
		return
	}
	oh.AckOk(map[string]interface{}{"recipients": len(ids), "max_recipients": maxRecipients})
}

// sameNotice: a held notice is the one a publish asks for (a retry of it).
func sameNotice(held noticeRow, n oh.SystemNotice) bool {
	action := ""
	if held.Action != nil {
		action = *held.Action
	}
	return held.Title == n.Title && held.Body == n.Body && action == n.Action && held.Audience == n.Audience
}

// noticeHeldUnder reads the notice an id names, if any; ok is false when it has
// answered the call (a failed read).
func noticeHeldUnder(id string) (row *noticeRow, ok bool) {
	var rows []noticeRow
	if err := oh.DBQueryV2(`SELECT `+noticeColumns+` FROM system_notices WHERE notice_id = ?`, []interface{}{id}, &rows); err != nil {
		oh.AckDBError("system-notice-admin: step:held_read", err)
		return nil, false
	}
	if len(rows) == 0 {
		return nil, true
	}
	return &rows[0], true
}

// answerHeld answers a publish whose id is held: the same notice is the retry's
// answer (its wakes drained again), another is CONFLICT.
func answerHeld(held noticeRow, n oh.SystemNotice) {
	if !sameNotice(held, n) {
		oh.AckReason("CONFLICT", "notice_exists", false, nil)
		return
	}
	wakesPending := false
	if err := oh.SendSystemNoticeWakes(oh.SystemNoticeChangeKey(oh.SystemNoticePublished, n.ID)); err != nil {
		oh.LogError("system-notice-admin: wakes left to the sweep: " + err.Error())
		wakesPending = true
	}
	oh.LogInfo("system-notice-admin: publish retried, already published")
	oh.AckOk(map[string]interface{}{"notice": noticeJSON(held), "published_now": false, "wakes_pending": wakesPending})
}

func publish(req request) {
	label, ok := audienceLabel(req.Audience)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "audience is {kind: user, username}, {kind: tier, tier}, {kind: trial} or {kind: everyone}", false)
		return
	}
	n := oh.SystemNotice{
		ID: req.NoticeID, Title: req.Title, Body: req.Body, Action: req.Target,
		Audience: label, CreatedAt: oh.NowMillis(), ExpiresAt: req.ExpiresAt,
	}
	if p := oh.SystemNoticeProblem(n); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	// A retry of a publish whose answer was lost: answered from what is held.
	held, ok := noticeHeldUnder(n.ID)
	if !ok {
		return
	}
	if held != nil {
		answerHeld(*held, n)
		return
	}
	ids, ok := recipients(req.Audience)
	if !ok {
		return
	}
	// Nobody chosen is said, never published to no one: a username that names
	// no live account and a tier nobody holds are both this answer.
	if len(ids) == 0 {
		oh.AckReason("NOT_FOUND", "no_recipients", false, nil)
		return
	}
	if len(ids) > maxRecipients {
		oh.AckReason("VALIDATION_FAILED", "audience_too_large", false,
			map[string]interface{}{"recipients": len(ids), "max_recipients": maxRecipients})
		return
	}
	idsJSON, err := json.Marshal(ids)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not encode the recipients", false)
		return
	}
	if _, err := oh.DBTransaction(oh.SystemNoticePublishOps(n, string(idsJSON))); err != nil {
		if oh.ConstraintFailedAt(err, 0) {
			// Another run of this id committed between the read and this
			// commit: judged as a retry, from what it wrote.
			if held, ok := noticeHeldUnder(n.ID); ok && held != nil {
				answerHeld(*held, n)
			} else if ok {
				oh.AckReason("CONFLICT", "notice_exists", false, nil)
			}
			return
		}
		oh.AckDBError("system-notice-admin: step:publish_commit", err)
		return
	}
	oh.LogInfo("system-notice-admin: published to " + strconv.Itoa(len(ids)) + " account(s), " + label)
	wakesPending := false
	if err := oh.SendSystemNoticeWakes(oh.SystemNoticeChangeKey(oh.SystemNoticePublished, n.ID)); err != nil {
		// Committed: every copy is in the events log, and fanout-sweep sends
		// the wakes left owed. Said, never a failure of the publish.
		oh.LogError("system-notice-admin: wakes left to the sweep: " + err.Error())
		wakesPending = true
	}
	row, ok := readNotice(n.ID)
	if !ok {
		return
	}
	oh.AckOk(map[string]interface{}{"notice": noticeJSON(row), "published_now": true, "wakes_pending": wakesPending})
}

func withdraw(req request) {
	if !oh.IsNoticeID(req.NoticeID) {
		oh.AckError("VALIDATION_FAILED", "notice_id is a UUID in lower case", false)
		return
	}
	before, ok := readNotice(req.NoticeID)
	if !ok {
		return
	}
	if before.WithdrawnAt != nil {
		oh.AckOk(map[string]interface{}{"notice": noticeJSON(before), "withdrawn_now": false})
		return
	}
	at := oh.NowMillis()
	if _, err := oh.DBTransaction(oh.SystemNoticeWithdrawOps(req.NoticeID, at)); err != nil {
		oh.AckDBError("system-notice-admin: step:withdraw_commit", err)
		return
	}
	if err := oh.SendSystemNoticeWakes(oh.SystemNoticeChangeKey(oh.SystemNoticeWithdrawn, req.NoticeID)); err != nil {
		oh.LogError("system-notice-admin: wakes left to the sweep: " + err.Error())
	}
	after, ok := readNotice(req.NoticeID)
	if !ok {
		return
	}
	// Two facts apart: withdrawn by this call, and withdrawn before it (a
	// withdrawal that raced this one) — the answer says which.
	now := after.WithdrawnAt != nil && *after.WithdrawnAt == at
	oh.AckOk(map[string]interface{}{"notice": noticeJSON(after), "withdrawn_now": now})
}

func list() {
	var rows []noticeRow
	if err := oh.DBQueryV2(`SELECT `+noticeColumns+` FROM system_notices ORDER BY created_at DESC, notice_id LIMIT ?`,
		[]interface{}{listLimit}, &rows); err != nil {
		oh.AckDBError("system-notice-admin: step:list", err)
		return
	}
	out := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		out = append(out, noticeJSON(r))
	}
	oh.AckOk(map[string]interface{}{"notices": out, "now": oh.NowMillis()})
}

// readNotice answers NOT_FOUND (or the failed read) itself when ok is false.
func readNotice(id string) (noticeRow, bool) {
	var rows []noticeRow
	if err := oh.DBQueryV2(`SELECT `+noticeColumns+` FROM system_notices WHERE notice_id = ?`, []interface{}{id}, &rows); err != nil {
		oh.AckDBError("system-notice-admin: step:read", err)
		return noticeRow{}, false
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "no such notice", false)
		return noticeRow{}, false
	}
	return rows[0], true
}

func noticeJSON(r noticeRow) map[string]interface{} {
	return map[string]interface{}{
		"notice_id": r.NoticeID, "title": r.Title, "body": r.Body, "target": r.Action,
		"audience": r.Audience, "recipient_count": r.RecipientCount,
		"created_at": r.CreatedAt, "expires_at": r.ExpiresAt, "withdrawn_at": r.WithdrawnAt,
	}
}
