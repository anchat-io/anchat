// reserved-name-admin — the names a namespace reserves, and the one-time grants
// that let one account take a held name (`held_names`,
// `reserved_name_grants`, migration 0323).
//
// internal: true — an admin caller only (`pnpm reserved-names`,
// scripts/reserved-names.mjs, under the namespace's admin key). No client and
// no account reaches it.
//
// NO RESERVED NAME IS WRITTEN IN THE CODE: the held
// names are the namespace's alone, and a new namespace reserves nothing until
// its operator loads its list from a file kept outside the repo (`hold-many`).
//
// Actions, one per call:
//
//	hold            {name, note?}                     — nobody may take it (a slug or a username)
//	hold-many       {names, note?}                    — the same for a list; counts only
//	release         {name}                            — a held name free again (a takedown's included)
//	hold-pattern    {pattern, note?}                  — nobody may take a name CONTAINING it
//	hold-patterns   {patterns, note?}                 — the same for a list; counts only
//	release-pattern {pattern}                         — the pattern gone
//	grant           {name, kind, to_username, hours}  — one account may take it once, for at most 72 h
//	revoke          {name, kind}                      — the grant gone
//	grant-all       {to_username}                     — one account may take ANY reserved name, until revoked
//	revoke-all      {to_username}                     — that standing grant gone
//	list            {}                                — holds, patterns, live grants, standing grants
//
// A PATTERN is 3-20 lower-case letters and digits; a name is reserved when its
// canonical form with every `_` and `-` taken out contains one. A STANDING
// grant (`grant-all`) covers every held and pattern-matching name, never a
// takedown's held slug, and is never consumed.
//
// A NAME IS CANONICAL for its kind or refused: a username as the normaliser
// leaves it (lower case, `_`), a slug as IsValidSlug takes it (lower case, `-`,
// 3-30). A hold has no kind (one namespace for both: the claims share one
// list), so it takes a name canonical for either.
//
// A HOLD TAKES NOTHING FROM AN EXISTING HOLDER: it answers whether a live group
// holds the name now (a slug) and whether an account does (a username, by its
// directory tag), and leaves them be.
//
// A GRANT IS TO AN ACCOUNT, found by its CURRENT username's directory tag (a
// finished, live account); the answer names no account. The account signs up
// with any free name, is granted the held one, and takes it with a rename or on
// its group. A username grant stores the name's directory tag, never the name.
// `list` shows a grant by its slug, or by the first characters of its tag, and
// a standing grant's account by the first characters of its username's tag:
// never a username or an account id.
//
// LOGGING: steps and counts only, never a name, a username or an account.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Action     string   `json:"action"`
	Name       string   `json:"name"`
	Names      []string `json:"names"`
	Note       string   `json:"note"`
	Kind       string   `json:"kind"`
	ToUsername string   `json:"to_username"`
	Hours      int      `json:"hours"`
	Pattern    string   `json:"pattern"`
	Patterns   []string `json:"patterns"`
}

const (
	// noteMax: the longest note a hold keeps, in characters.
	noteMax = 200
	// holdManyMax: the most names one hold-many takes (the script sends a
	// longer list in parts).
	holdManyMax = 500
	// listLimit: the most holds `list` answers.
	listLimit = 500
	// tagShown: how much of a username grant's tag `list` shows.
	tagShown = 12
	hourMs   = int64(60 * 60 * 1000)
)

const (
	heldSQL         = `SELECT reason, note, created_at FROM held_names WHERE name = ?`
	groupHoldsSQL   = `SELECT EXISTS (SELECT 1 FROM conversations WHERE slug = ?) AS holds`
	accountHoldsSQL = `SELECT EXISTS (SELECT 1 FROM users WHERE username_tag = ?) AS holds`
	grantHeldSQL    = `SELECT expires_at FROM reserved_name_grants WHERE name_key = ? AND kind = ? AND expires_at > ?`
	listHoldsSQL    = `SELECT name, reason, note, created_at FROM held_names ORDER BY created_at DESC, name LIMIT ?`
	listGrantsSQL   = `SELECT name_key, kind, expires_at, created_at FROM reserved_name_grants
		WHERE expires_at > ? ORDER BY expires_at, kind, name_key`
	listPatternsSQL = `SELECT pattern, note, created_at FROM held_patterns ORDER BY pattern`
	// listStandingSQL: the standing grants, each account by its username's tag
	// (shown by its first characters only).
	listStandingSQL = `SELECT COALESCE(u.username_tag, '') AS username_tag, o.created_at
		FROM reserved_name_operators o LEFT JOIN users u ON u.user_id = o.user_id
		ORDER BY o.created_at, username_tag`
	heldPatternSQL     = `SELECT EXISTS (SELECT 1 FROM held_patterns WHERE pattern = ?) AS holds`
	heldPatternsSQL    = `SELECT COUNT(*) AS n FROM held_patterns WHERE pattern IN (SELECT value FROM json_each(?))`
	standingHeldSQL    = `SELECT EXISTS (SELECT 1 FROM reserved_name_operators WHERE user_id = ?) AS holds`
	// accountByTagSQL: the finished, live account a username's tag names.
	accountByTagSQL = `SELECT user_id FROM users WHERE username_tag = ? AND is_active = 1 AND deleted_at IS NULL`
	// heldManySQL: how many of a list are held already.
	heldManySQL = `SELECT COUNT(*) AS n FROM held_names WHERE name IN (SELECT value FROM json_each(?))`
	// groupsHoldingSQL / accountsHoldingSQL: how many of a list a live group or
	// an account holds now (the accounts by tag).
	groupsHoldingSQL   = `SELECT COUNT(*) AS n FROM conversations WHERE slug IN (SELECT value FROM json_each(?))`
	accountsHoldingSQL = `SELECT COUNT(*) AS n FROM users WHERE username_tag IN (SELECT value FROM json_each(?))`
)

type holdRow struct {
	Name      string  `json:"name"`
	Reason    string  `json:"reason"`
	Note      *string `json:"note"`
	CreatedAt int64   `json:"created_at"`
}

type grantRow struct {
	NameKey   string `json:"name_key"`
	Kind      string `json:"kind"`
	ExpiresAt int64  `json:"expires_at"`
	CreatedAt int64  `json:"created_at"`
}

type patternRow struct {
	Pattern   string  `json:"pattern"`
	Note      *string `json:"note"`
	CreatedAt int64   `json:"created_at"`
}

type standingRow struct {
	UsernameTag string `json:"username_tag"`
	CreatedAt   int64  `json:"created_at"`
}

type countRow struct {
	N int `json:"n"`
}

type holdsRow struct {
	Holds int `json:"holds"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "hold":
		hold(req)
	case "hold-many":
		holdMany(req)
	case "hold-pattern":
		holdPattern(req)
	case "hold-patterns":
		holdPatterns(req)
	case "release-pattern":
		releasePattern(req)
	case "grant-all":
		grantAll(req)
	case "revoke-all":
		revokeAll(req)
	case "release":
		release(req)
	case "grant":
		grant(req)
	case "revoke":
		revoke(req)
	case "list":
		list()
	default:
		oh.AckError("VALIDATION_FAILED", "action is hold, hold-many, release, hold-pattern, hold-patterns, release-pattern, grant, revoke, grant-all, revoke-all or list", false)
	}
}

// heldRow reads the hold on `name`, if any; ok=false when it has answered the
// call (a failed read).
func heldRow(name string) (row *holdRow, ok bool) {
	var rows []holdRow
	if err := oh.DBQueryV2(heldSQL, []interface{}{name}, &rows); err != nil {
		oh.AckDBError("reserved-name-admin: step:held_read", err)
		return nil, false
	}
	if len(rows) == 0 {
		return nil, true
	}
	return &rows[0], true
}

// holds reads one EXISTS; ok=false when it has answered the call.
func holds(sql, arg string) (bool, bool) {
	var rows []holdsRow
	if err := oh.DBQueryV2(sql, []interface{}{arg}, &rows); err != nil || len(rows) != 1 {
		if err == nil {
			oh.AckError("STORAGE_ERROR", "the read answered no row", true)
		} else {
			oh.AckDBError("reserved-name-admin: step:holder_read", err)
		}
		return false, false
	}
	return rows[0].Holds == 1, true
}

// usernameTag is the directory tag of the normalised username `name`;
// ok=false when it has answered the call (the pepper missing, or a tag that
// could not be made).
func usernameTag(name string) (string, bool) {
	pepper, ok := oh.AckPepperOrFail("reserved-name-admin")
	if !ok {
		return "", false
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, name)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the username", false)
		return "", false
	}
	return tag, true
}

// noteProblem: a note is optional, one line of text, at most noteMax characters.
func noteProblem(note string) string {
	if !utf8.ValidString(note) || utf8.RuneCountInString(note) > noteMax {
		return "note is at most " + strconv.Itoa(noteMax) + " characters of text"
	}
	for _, r := range note {
		if unicode.IsControl(r) {
			return "note is one line of text"
		}
	}
	return ""
}

func hold(req request) {
	asUsername := oh.IsCanonicalName(req.Name, oh.NameKindUsername)
	asSlug := oh.IsCanonicalName(req.Name, oh.NameKindSlug)
	if !asUsername && !asSlug {
		oh.AckError("VALIDATION_FAILED", "name is a canonical username (lower case, letters, digits, _) or slug (lower case, letters, digits, single -, 3-30)", false)
		return
	}
	note := strings.TrimSpace(req.Note)
	if p := noteProblem(note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	// Who holds it now is said, and nothing is taken from them.
	answer := map[string]interface{}{"name": req.Name}
	if asSlug {
		h, ok := holds(groupHoldsSQL, req.Name)
		if !ok {
			return
		}
		answer["group_holds"] = h
	}
	if asUsername {
		tag, ok := usernameTag(req.Name)
		if !ok {
			return
		}
		h, ok := holds(accountHoldsSQL, tag)
		if !ok {
			return
		}
		answer["account_holds"] = h
	}
	held, ok := heldRow(req.Name)
	if !ok {
		return
	}
	if held != nil {
		answer["held_now"] = false
		answer["reason"] = held.Reason
		oh.AckOk(answer)
		return
	}
	var noteArg interface{}
	if note != "" {
		noteArg = note
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO held_names (name, reason, note, created_at) VALUES (?, 'operator', ?, ?)`,
		req.Name, noteArg, oh.NowMillis())}); err != nil {
		if oh.ConstraintFailedAt(err, 0) {
			// Held by another run since the read: what stands is answered.
			if held, ok := heldRow(req.Name); ok && held != nil {
				answer["held_now"] = false
				answer["reason"] = held.Reason
				oh.AckOk(answer)
			} else if ok {
				oh.AckError("STORAGE_ERROR", "the hold failed and no hold reads back", true)
			}
			return
		}
		oh.AckDBError("reserved-name-admin: step:hold_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a name held")
	answer["held_now"] = true
	answer["reason"] = "operator"
	oh.AckOk(answer)
}

func release(req request) {
	if req.Name == "" {
		oh.AckError("VALIDATION_FAILED", "name is required", false)
		return
	}
	held, ok := heldRow(req.Name)
	if !ok {
		return
	}
	if held == nil {
		oh.AckOk(map[string]interface{}{"name": req.Name, "released_now": false})
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(`DELETE FROM held_names WHERE name = ?`, req.Name)}); err != nil {
		oh.AckDBError("reserved-name-admin: step:release_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a name released (" + held.Reason + ")")
	oh.AckOk(map[string]interface{}{"name": req.Name, "released_now": true, "reason": held.Reason})
}

// grantKey is the grant's name_key for `req`; ok=false when it has answered.
func grantKey(req request) (string, bool) {
	if req.Kind != oh.NameKindUsername && req.Kind != oh.NameKindSlug {
		oh.AckError("VALIDATION_FAILED", "kind is username or slug", false)
		return "", false
	}
	if !oh.IsCanonicalName(req.Name, req.Kind) {
		if req.Kind == oh.NameKindUsername {
			oh.AckError("VALIDATION_FAILED", "name is not a canonical username (lower case, letters, digits, _)", false)
		} else {
			oh.AckError("VALIDATION_FAILED", "name is not a canonical slug (lower case, letters, digits, single -, 3-30)", false)
		}
		return "", false
	}
	if req.Kind == oh.NameKindUsername {
		return usernameTag(req.Name)
	}
	return req.Name, true
}

// shownKey is how `list` and the answers show a grant's key: a slug as it is,
// a username's tag by its first characters.
func shownKey(kind, key string) string {
	if kind == oh.NameKindUsername {
		if len(key) > tagShown {
			key = key[:tagShown]
		}
		return "tag:" + key + "…"
	}
	return key
}

// grantee is the finished, live account whose current username is `username`;
// ok=false when it has answered the call (none, by name, or a failed read).
func grantee(username string) (string, bool) {
	norm, err := oh.NormalizeUsername(strings.TrimSpace(username))
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "to_username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
		return "", false
	}
	tag, ok := usernameTag(norm)
	if !ok {
		return "", false
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(accountByTagSQL, []interface{}{tag}, &rows); err != nil {
		oh.AckDBError("reserved-name-admin: step:grantee_read", err)
		return "", false
	}
	if len(rows) == 0 || rows[0].UserID == "" {
		oh.AckReason("NOT_FOUND", "no_such_account", false, nil)
		return "", false
	}
	return rows[0].UserID, true
}

func grant(req request) {
	if p := oh.GrantHoursProblem(req.Hours); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	key, ok := grantKey(req)
	if !ok {
		return
	}
	userID, ok := grantee(req.ToUsername)
	if !ok {
		return
	}
	held, ok := heldRow(req.Name)
	if !ok {
		return
	}
	now := oh.NowMillis()
	expires := now + int64(req.Hours)*hourMs
	// An expired grant under the key is gone first; a live one is another's to
	// revoke before this is given.
	if _, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM reserved_name_grants WHERE name_key = ? AND kind = ? AND expires_at <= ?`, key, req.Kind, now),
		oh.Exec(`INSERT INTO reserved_name_grants (name_key, kind, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
			key, req.Kind, userID, expires, now),
	}); err != nil {
		if oh.ConstraintFailedAt(err, 1) {
			oh.AckReason("CONFLICT", "grant_exists", false, nil)
			return
		}
		oh.AckDBError("reserved-name-admin: step:grant_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a " + req.Kind + " granted for " + strconv.Itoa(req.Hours) + " hour(s)")
	oh.AckOk(map[string]interface{}{
		"kind": req.Kind, "name": shownKey(req.Kind, key), "expires_at": expires,
		// A grant of a name nobody holds is a grant of a free name: said.
		"held": held != nil,
	})
}

func revoke(req request) {
	key, ok := grantKey(req)
	if !ok {
		return
	}
	var rows []struct {
		ExpiresAt int64 `json:"expires_at"`
	}
	if err := oh.DBQueryV2(grantHeldSQL, []interface{}{key, req.Kind, oh.NowMillis()}, &rows); err != nil {
		oh.AckDBError("reserved-name-admin: step:grant_read", err)
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM reserved_name_grants WHERE name_key = ? AND kind = ?`, key, req.Kind),
	}); err != nil {
		oh.AckDBError("reserved-name-admin: step:revoke_commit", err)
		return
	}
	if len(rows) > 0 {
		oh.LogInfo("reserved-name-admin: a " + req.Kind + " grant revoked")
	}
	oh.AckOk(map[string]interface{}{"kind": req.Kind, "name": shownKey(req.Kind, key), "revoked_now": len(rows) > 0})
}

func list() {
	var holdsList []holdRow
	if err := oh.DBQueryV2(listHoldsSQL, []interface{}{listLimit}, &holdsList); err != nil {
		oh.AckDBError("reserved-name-admin: step:list_holds", err)
		return
	}
	now := oh.NowMillis()
	var grants []grantRow
	if err := oh.DBQueryV2(listGrantsSQL, []interface{}{now}, &grants); err != nil {
		oh.AckDBError("reserved-name-admin: step:list_grants", err)
		return
	}
	var patterns []patternRow
	if err := oh.DBQueryV2(listPatternsSQL, nil, &patterns); err != nil {
		oh.AckDBError("reserved-name-admin: step:list_patterns", err)
		return
	}
	var standing []standingRow
	if err := oh.DBQueryV2(listStandingSQL, nil, &standing); err != nil {
		oh.AckDBError("reserved-name-admin: step:list_standing", err)
		return
	}
	if holdsList == nil {
		holdsList = []holdRow{}
	}
	if patterns == nil {
		patterns = []patternRow{}
	}
	out := make([]map[string]interface{}, 0, len(grants))
	for _, g := range grants {
		out = append(out, map[string]interface{}{
			"kind": g.Kind, "name": shownKey(g.Kind, g.NameKey),
			"expires_at": g.ExpiresAt, "created_at": g.CreatedAt,
		})
	}
	accounts := make([]map[string]interface{}, 0, len(standing))
	for _, a := range standing {
		accounts = append(accounts, map[string]interface{}{
			"account": shownKey(oh.NameKindUsername, a.UsernameTag), "created_at": a.CreatedAt,
		})
	}
	oh.AckOk(map[string]interface{}{"holds": holdsList, "patterns": patterns, "grants": out, "standing": accounts, "now": now})
}

// count reads one COUNT; ok=false when it has answered the call.
func count(sql string, arg string) (int, bool) {
	var rows []countRow
	if err := oh.DBQueryV2(sql, []interface{}{arg}, &rows); err != nil || len(rows) != 1 {
		if err == nil {
			oh.AckError("STORAGE_ERROR", "the read answered no row", true)
		} else {
			oh.AckDBError("reserved-name-admin: step:count", err)
		}
		return 0, false
	}
	return rows[0].N, true
}

// holdMany holds a list in one commit, each name judged as `hold` judges it,
// and answers counts only: held now, held already, refused (not canonical for
// either kind, or twice in the list), and how many a live group or an account
// holds now (left to them).
func holdMany(req request) {
	if len(req.Names) == 0 || len(req.Names) > holdManyMax {
		oh.AckError("VALIDATION_FAILED", "names is a list of 1 to "+strconv.Itoa(holdManyMax)+" names", false)
		return
	}
	note := strings.TrimSpace(req.Note)
	if p := noteProblem(note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	seen := map[string]bool{}
	var names, slugs, tags []string
	refused := 0
	var pepper []byte
	for _, name := range req.Names {
		asUsername := oh.IsCanonicalName(name, oh.NameKindUsername)
		asSlug := oh.IsCanonicalName(name, oh.NameKindSlug)
		if (!asUsername && !asSlug) || seen[name] {
			refused++
			continue
		}
		seen[name] = true
		names = append(names, name)
		if asSlug {
			slugs = append(slugs, name)
		}
		if asUsername {
			if pepper == nil {
				p, ok := oh.AckPepperOrFail("reserved-name-admin")
				if !ok {
					return
				}
				pepper = p
			}
			tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, name)
			if err != nil {
				oh.AckError("SERVER_ERROR", "could not tag a username", false)
				return
			}
			tags = append(tags, tag)
		}
	}
	answer := map[string]interface{}{"held_now": 0, "held_already": 0, "refused": refused, "group_holds": 0, "account_holds": 0}
	if len(names) == 0 {
		oh.AckOk(answer)
		return
	}
	namesJSON, _ := json.Marshal(names)
	slugsJSON, _ := json.Marshal(append([]string{}, slugs...))
	tagsJSON, _ := json.Marshal(append([]string{}, tags...))
	already, ok := count(heldManySQL, string(namesJSON))
	if !ok {
		return
	}
	groups, ok := count(groupsHoldingSQL, string(slugsJSON))
	if !ok {
		return
	}
	accounts, ok := count(accountsHoldingSQL, string(tagsJSON))
	if !ok {
		return
	}
	var noteArg interface{}
	if note != "" {
		noteArg = note
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO held_names (name, reason, note, created_at)
		 SELECT value, 'operator', ?, ? FROM json_each(?) WHERE 1
		 ON CONFLICT (name) DO NOTHING`,
		noteArg, oh.NowMillis(), string(namesJSON))}); err != nil {
		oh.AckDBError("reserved-name-admin: step:hold_many_commit", err)
		return
	}
	answer["held_already"] = already
	answer["held_now"] = len(names) - already
	answer["group_holds"] = groups
	answer["account_holds"] = accounts
	oh.LogInfo("reserved-name-admin: " + strconv.Itoa(len(names)-already) + " name(s) held, " +
		strconv.Itoa(already) + " held already, " + strconv.Itoa(refused) + " refused")
	oh.AckOk(answer)
}

// optionalNote is the note as stored: NULL for none.
func optionalNote(note string) interface{} {
	if note == "" {
		return nil
	}
	return note
}

func holdPattern(req request) {
	if !oh.IsPattern(req.Pattern) {
		oh.AckError("VALIDATION_FAILED", "pattern is 3-20 lower-case letters and digits", false)
		return
	}
	note := strings.TrimSpace(req.Note)
	if p := noteProblem(note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	held, ok := holds(heldPatternSQL, req.Pattern)
	if !ok {
		return
	}
	if held {
		oh.AckOk(map[string]interface{}{"pattern": req.Pattern, "held_now": false})
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO held_patterns (pattern, note, created_at) VALUES (?, ?, ?) ON CONFLICT (pattern) DO NOTHING`,
		req.Pattern, optionalNote(note), oh.NowMillis())}); err != nil {
		oh.AckDBError("reserved-name-admin: step:hold_pattern_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a pattern held")
	oh.AckOk(map[string]interface{}{"pattern": req.Pattern, "held_now": true})
}

// holdPatterns holds a list of patterns in one commit; counts only.
func holdPatterns(req request) {
	if len(req.Patterns) == 0 || len(req.Patterns) > holdManyMax {
		oh.AckError("VALIDATION_FAILED", "patterns is a list of 1 to "+strconv.Itoa(holdManyMax)+" patterns", false)
		return
	}
	note := strings.TrimSpace(req.Note)
	if p := noteProblem(note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	seen := map[string]bool{}
	var patterns []string
	refused := 0
	for _, p := range req.Patterns {
		if !oh.IsPattern(p) || seen[p] {
			refused++
			continue
		}
		seen[p] = true
		patterns = append(patterns, p)
	}
	answer := map[string]interface{}{"held_now": 0, "held_already": 0, "refused": refused}
	if len(patterns) == 0 {
		oh.AckOk(answer)
		return
	}
	list, _ := json.Marshal(patterns)
	already, ok := count(heldPatternsSQL, string(list))
	if !ok {
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO held_patterns (pattern, note, created_at)
		 SELECT value, ?, ? FROM json_each(?) WHERE 1
		 ON CONFLICT (pattern) DO NOTHING`,
		optionalNote(note), oh.NowMillis(), string(list))}); err != nil {
		oh.AckDBError("reserved-name-admin: step:hold_patterns_commit", err)
		return
	}
	answer["held_already"] = already
	answer["held_now"] = len(patterns) - already
	oh.LogInfo("reserved-name-admin: " + strconv.Itoa(len(patterns)-already) + " pattern(s) held, " +
		strconv.Itoa(already) + " held already, " + strconv.Itoa(refused) + " refused")
	oh.AckOk(answer)
}

func releasePattern(req request) {
	if !oh.IsPattern(req.Pattern) {
		oh.AckError("VALIDATION_FAILED", "pattern is 3-20 lower-case letters and digits", false)
		return
	}
	held, ok := holds(heldPatternSQL, req.Pattern)
	if !ok {
		return
	}
	if !held {
		oh.AckOk(map[string]interface{}{"pattern": req.Pattern, "released_now": false})
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(`DELETE FROM held_patterns WHERE pattern = ?`, req.Pattern)}); err != nil {
		oh.AckDBError("reserved-name-admin: step:release_pattern_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a pattern released")
	oh.AckOk(map[string]interface{}{"pattern": req.Pattern, "released_now": true})
}

// grantAll gives the account `to_username` names a STANDING grant of every
// reserved name but a takedown's slug, until revoked. The answer names no account.
func grantAll(req request) {
	userID, ok := grantee(req.ToUsername)
	if !ok {
		return
	}
	held, ok := holds(standingHeldSQL, userID)
	if !ok {
		return
	}
	if held {
		oh.AckOk(map[string]interface{}{"granted_now": false})
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO reserved_name_operators (user_id, created_at) VALUES (?, ?) ON CONFLICT (user_id) DO NOTHING`,
		userID, oh.NowMillis())}); err != nil {
		oh.AckDBError("reserved-name-admin: step:grant_all_commit", err)
		return
	}
	oh.LogInfo("reserved-name-admin: a standing grant given")
	oh.AckOk(map[string]interface{}{"granted_now": true})
}

func revokeAll(req request) {
	userID, ok := grantee(req.ToUsername)
	if !ok {
		return
	}
	held, ok := holds(standingHeldSQL, userID)
	if !ok {
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(`DELETE FROM reserved_name_operators WHERE user_id = ?`, userID)}); err != nil {
		oh.AckDBError("reserved-name-admin: step:revoke_all_commit", err)
		return
	}
	if held {
		oh.LogInfo("reserved-name-admin: a standing grant revoked")
	}
	oh.AckOk(map[string]interface{}{"revoked_now": held})
}
