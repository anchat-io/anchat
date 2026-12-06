// user-settings-update — handler for `user-settings.update`. Sparse update
// of user_settings.* columns owned by the caller.
//
// Each setting is its own value (oramahost/decisions.go): a
// change is taken only from a device that knew the last decision on every
// setting it names. A theme picked on a phone that was offline while another
// device picked one is refused `stale_write`; a theme picked there while the
// other device changed notifications is a different setting, and both stand.
// The refused device converges from the settings topic, whose event is the
// whole row.
//
// THE SERVER'S FLAGS LIVE HERE. Ghost Trail
// and the screenshot block left the public profile: the server enforces them
// (presence suppression, `device-mail-send`) and reads them from this row, and
// the owner's devices learn them from this topic. They also travel to the people
// who must honour them, inside the encrypted profile (`profile.publish`),
// written by the same user act as a second outbox row. The tier gates that
// guarded them on `user-profile.update` are here, unchanged: turning one on
// needs Premium or VIP, turning it off is always allowed.
//
// CALLS OFF IS NOT HERE: it is the account's sealed
// record `calls-off` and the flag `rings_off` on its mailboxes
// (`mailbox.rings-off`). A request naming `calls_disabled_global` is refused by
// name (`field_not_writable`); the column stays, unwritten, for the 1:1 call path
// that still reads it (migration 0247).
//
// THE PAIR CODE IS NOT HELD IN THE CLEAR. `invite_code` is accepted from the
// owner's device and stored as its keyed tag (`invite_code_tag`,
// oramahost/usertag.go), `null` clearing it; it is never in the event, and the
// request record digests the tag, not the code. The DEVICE generates the code; a
// code another account already holds is a named, final `CONFLICT` /
// `invite_code_taken`, and it generates another.
package main

import (
	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// settingsAt is the settings UPDATE's place in the change: the statement that
// can break a key, the pair code's tag (the unique index on `invite_code_tag`).
const settingsAt = 1

type request struct {
	UserID    string                 `json:"user_id"`
	Nonce     string                 `json:"nonce"`
	Changes   map[string]interface{} `json:"changes"`
	UpdatedAt string                 `json:"updated_at"`
	// How far the deciding device had read the settings topic when the user
	// decided: a pointer, because 0 is an answer and absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

var columns = []string{
	"notifications_enabled",
	"invite_only_enabled",
	// The tag of the pair code, never the code (see above). Not in the event.
	"invite_code_tag",
	// The flags the server enforces; see the package doc.
	"ghost_trail_enabled",
	"screenshot_block_enabled",
	"touch_reveal_enabled",
	"voice_mask_enabled",
	"message_preview",
	"typing_indicators_enabled",
	"privacy_level",
	"allow_group_invites",
	"theme",
	"dm_background_id",
	// Private — this topic reaches only the owner's own devices.
	"wallet_cloak_enabled",
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || len(req.Changes) == 0 {
		oh.AckError("VALIDATION_FAILED", "user_id and changes required", false)
		return
	}
	if req.UpdatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "updated_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Every value is parsed against its column before anything else: a flag is on or off and nothing else, a choice is one of its values.
	// The parsed value is what the tier gate judges and what the row keeps.
	if !normalizeChanges(req.Changes) {
		return
	}
	// A change of the retired receipts switch alone changes nothing: answered
	// done, with no commit, so an older build's second outbox row is not left
	// failing.
	if len(req.Changes) == 0 {
		oh.AckOk(map[string]interface{}{})
		return
	}

	// The pair code is not a plain column: it is tagged (and the tag, not the
	// code, is what the record digests). Everything else is the columns of this
	// table.
	changes, digested, ok := withInviteTag(req)
	if !ok {
		return
	}
	update := oh.SparseSet(columns, changes)
	if len(update.Changed) == 0 {
		oh.AckError("VALIDATION_FAILED", "no allowed fields in changes", false)
		return
	}

	// Right after auth, before the tier gate: a change that landed
	// and is sent again is answered as it was — never written again over a
	// later toggle (the UPDATE is unconditional, so a retry of an old "on"
	// turned a newer "off" back on), and never refused because the
	// subscription that allowed it has lapsed since. The request key is the
	// outbox row's nonce; BeginWrite refuses a change without one (an empty nonce was accepted, and every change sent without
	// one shared a single record, the second answered as the first).
	w, done := oh.BeginWrite("user-settings.update", caller, req.Nonce, digested)
	if done {
		return
	}
	// A write that sets a pair code is charged like a rotation:
	// it can answer `invite_code_taken` too. Clearing one (null) reveals nothing.
	if tag, sets := changes["invite_code_tag"].(string); sets && tag != "" &&
		!oh.AckPairCodeBudgetSpent(caller, "user-settings-update") {
		return
	}

	// Server-authoritative tier gate (mirror client gates.ts). The premium
	// privacy toggles are Premium/VIP-only; FREE may not ENABLE them. Disabling
	// (value 0) is always allowed. Enforced here so a modified client can't
	// bypass the UI lock. The tier is read strictly: a read that
	// failed is said, retryable — never a final TIER_GATE for a paying account.
	if enablesPremiumToggle(req.Changes) {
		tier, ok := oh.ResolveTierStrict(req.UserID)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the account's tier", true)
			return
		}
		if !oh.RequiresPaidTier(tier) {
			oh.AckError("TIER_GATE", "this privacy feature requires Premium or VIP", false)
			return
		}
	}

	change := []oh.DBOp{}
	applied := w.Applied()
	change = append(change,
		oh.Exec(`INSERT INTO user_settings (user_id) SELECT ? WHERE `+applied.SQL+` ON CONFLICT(user_id) DO NOTHING`,
			append([]interface{}{req.UserID}, applied.Args...)...),
		oh.Exec(
			`UPDATE user_settings SET `+update.Set+`, updated_at = ? WHERE user_id = ? AND `+applied.SQL,
			append(append(update.Args, req.UpdatedAt, req.UserID), applied.Args...)...,
		),
	)
	// Invite Only touches no directory record. A name stops finding
	// the account at this commit because directory-find skips the username
	// record of an account whose flag is on, and finds it again the moment the
	// flag is off. The records are written only by the account's devices
	// (DirectoryPublisher, directory-publish orders them): a delete here, of a
	// toggle made on another device or while the primary was away, left the
	// publisher believing its record published, and the name unfindable for good.

	// One commit: the row first, with every default, then the columns the
	// request names, its event and its record. The event carries the whole
	// settings row as this commit leaves it — built by the database inside
	// the commit, never read back after it — its server_seq stamped
	// there.
	home := "user/" + req.UserID + "/settings"
	// One value per setting the request names, in the columns' order. The pair
	// code keeps the name it was always decided under.
	d, ok := oh.Decide(caller, home, "settings", "", decisionNames(update.Names), req.BaseSeq)
	if !ok {
		return
	}
	change = append(change, d.Record(w))
	w.Commit(oh.Write{
		Home:   home,
		Guard:  d.Guard(),
		Change: change,
		Event: w.EventFrom(home, "user-settings.updated", settingsJSON("s"),
			`FROM user_settings s WHERE s.user_id = ?`, []interface{}{req.UserID},
			map[string]string{"user_id": req.UserID}, oh.StampServerSeq),
		// The statement of this change that can break a key: the pair code's tag
		// (another account holds the code: a named, final CONFLICT — the device
		// generates another and sends again).
		Taken: func(at int) bool {
			if _, codes := changes["invite_code_tag"]; codes && at == settingsAt {
				oh.AckReason("CONFLICT", oh.ReasonInviteCodeTaken, false, nil)
				return true
			}
			return false
		},
	}, oh.Done(nil), d.Refusal())
}

// withInviteTag returns the changes as the table takes them — `invite_code`
// (the code, or null) replaced by `invite_code_tag` — and the request as the
// record digests it (the same, with the tag where the code was, so a dump of the
// request records holds no pair code to test candidates against). It has
// answered when ok is false.
func withInviteTag(req request) (changes map[string]interface{}, digested request, ok bool) {
	raw, has := req.Changes["invite_code"]
	if !has {
		return req.Changes, req, true
	}
	changes = make(map[string]interface{}, len(req.Changes))
	for k, v := range req.Changes {
		if k != "invite_code" {
			changes[k] = v
		}
	}
	switch v := raw.(type) {
	case nil:
		changes["invite_code_tag"] = nil
	case string:
		normal, shaped := oh.NormalizePairCode(v)
		if !shaped {
			oh.AckReason("VALIDATION_FAILED", "invite_code_invalid", false, nil)
			return nil, req, false
		}
		pepper, okPepper := oh.AckPepperOrFail("user-settings-update")
		if !okPepper {
			return nil, req, false
		}
		tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormCode, normal)
		if err != nil {
			oh.AckError("SERVER_ERROR", "could not tag the pair code", false)
			return nil, req, false
		}
		changes["invite_code_tag"] = tag
	default:
		oh.AckReason("VALIDATION_FAILED", "invite_code_invalid", false, nil)
		return nil, req, false
	}
	digested = req
	digested.Changes = changes
	return changes, digested, true
}

// decisionNames are the fields a write decides: the columns it names, the pair
// code under the name it has always been decided as.
func decisionNames(names []string) []string {
	out := make([]string, 0, len(names))
	for _, n := range names {
		if n == "invite_code_tag" {
			n = "invite_code"
		}
		out = append(out, n)
	}
	return out
}

// premiumToggleFields — privacy toggles that require Premium/VIP to ENABLE.
// (Keep in sync with client canUse* gates.) Calls off was never here: blocking
// calls is open to every tier, and it left this op.
var premiumToggleFields = []string{
	"invite_only_enabled",
	"ghost_trail_enabled",
	"screenshot_block_enabled",
	"touch_reveal_enabled",
	"voice_mask_enabled",
	"wallet_cloak_enabled",
}

// enablesPremiumToggle — true if Changes turns ON any premium-only privacy
// flag. The changes are normalized first (normalizeChanges): a flag is 1 or 0.
func enablesPremiumToggle(changes map[string]interface{}) bool {
	for _, f := range premiumToggleFields {
		if v, ok := changes[f]; ok && v == int64(1) {
			return true
		}
	}
	return false
}

// retiredReceiptsColumn is the switch read receipts used to have of their own.
const retiredReceiptsColumn = "read_receipts_enabled"

// The kinds of value a column takes.
type columnKind int

const (
	// flagColumn: on or off (oh.StrictFlag), stored 1 or 0.
	flagColumn columnKind = iota
	// themeColumn: one of themes.
	themeColumn
	// backgroundColumn: a background's id (isBackgroundID), or null for the
	// app's default.
	backgroundColumn
)

// columnKinds is every column a request may name, by kind. A column of the
// table no device writes is not here, and a request naming it is refused by
// name: `privacy_level` has no list of values anywhere, so nothing it is sent
// can be judged.
var columnKinds = map[string]columnKind{
	"notifications_enabled":     flagColumn,
	"invite_only_enabled":       flagColumn,
	"ghost_trail_enabled":       flagColumn,
	"screenshot_block_enabled":  flagColumn,
	"touch_reveal_enabled":      flagColumn,
	"voice_mask_enabled":        flagColumn,
	"message_preview":           flagColumn,
	"typing_indicators_enabled": flagColumn,
	"allow_group_invites":       flagColumn,
	"wallet_cloak_enabled":      flagColumn,
	"theme":                     themeColumn,
	"dm_background_id":          backgroundColumn,
}

// themes: the column's default and the three a device picks.
var themes = map[string]bool{"AUTO": true, "SYSTEM": true, "LIGHT": true, "DARK": true}

// isBackgroundID: a catalogue id (src/features/chats/backgrounds/catalog.ts)
// — `^[a-z0-9][a-z0-9_-]{0,63}$`: 1 to 64 characters, lowercase letters, digits,
// `_` and `-`, not starting with `_` or `-`.
//
// A loop, not a package-level regexp.MustCompile: with
// `regexp.MustCompile("^[a-z0-9][a-z0-9_-]{0,63}$")` at package level the built
// wasm died at its first encoding/json decode ("wasm error: unreachable" in
// sync.Map.LoadOrStore, a nil write in the runtime's hashmapSet), so every
// settings change failed with every Go test green.
//
// THE REGEXP ITSELF IS NOT THE FAULT. Other package-level regexps run fine
// (oramahost/spaces.go uuidRe, identity.go uuidV4Re), and this pattern with
// {0,62} or {0,64} in place of {0,63} runs fine too: only that one repetition
// count died. The same source built with TinyGo's `-gc=leaking` runs; with
// `-gc=precise` (0.40.1's wasi default) or `-gc=conservative` it dies. So it
// is a TinyGo 0.40.1 garbage-collector fault that depends on how the start-up
// heap happens to lie, and this regexp's size moved it. NOT established: which
// object the collector loses. Dropping the package-level allocation removes
// what set it off here and nothing more: another function whose start-up heap
// lies the same way can die the same way, and only a run of the built wasm
// (scripts/wasm-db-harness, wazero) shows it. `TestSettingsUpdate_backgroundIDShape`
// holds the rule.
func isBackgroundID(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		lowerOrDigit := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if !lowerOrDigit && (i == 0 || (c != '_' && c != '-')) {
			return false
		}
	}
	return true
}

// normalizeChanges parses every value against its column, in place, and has
// answered VALIDATION_FAILED, naming the column, when one does not parse. A key
// that is no column of this table is left as it is: the update skips it, as it
// always has. The pair code (`invite_code`) is withInviteTag's.
func normalizeChanges(changes map[string]interface{}) bool {
	for name, v := range changes {
		// READ RECEIPTS ARE GHOST TRAIL. There is no switch of their own: the
		// one tap wrote this column beside `ghost_trail_enabled` as a second
		// transaction and a second outbox row, a kill between the two left
		// Ghost Trail on with receipts published, and nothing ever coupled them
		// again. Every reader now asks Ghost Trail (oramahost/ghosttrail.go).
		// An older build still sends the column: judged as the flag it was,
		// then dropped, never written. The event serves its derived value
		// (settingsJSON) until no supported build reads it.
		if name == retiredReceiptsColumn {
			if _, ok := oh.StrictFlag(v); !ok {
				oh.AckReason("VALIDATION_FAILED", "invalid_value", false, map[string]interface{}{"field": name})
				return false
			}
			delete(changes, name)
			continue
		}
		// privacy_level has no list of values; calls off is the account record
		// and `mailbox.rings-off`. Both refused by name.
		if name == "privacy_level" || name == "calls_disabled_global" {
			oh.AckReason("VALIDATION_FAILED", "field_not_writable", false, map[string]interface{}{"field": name})
			return false
		}
		kind, known := columnKinds[name]
		if !known {
			continue
		}
		parsed, ok := parseColumn(kind, v)
		if !ok {
			oh.AckReason("VALIDATION_FAILED", "invalid_value", false, map[string]interface{}{"field": name})
			return false
		}
		changes[name] = parsed
	}
	return true
}

// parseColumn is `v` as a column of `kind` keeps it.
func parseColumn(kind columnKind, v interface{}) (interface{}, bool) {
	switch kind {
	case flagColumn:
		return oh.StrictFlag(v)
	case themeColumn:
		s, ok := v.(string)
		return s, ok && themes[s]
	case backgroundColumn:
		if v == nil {
			return nil, true
		}
		s, ok := v.(string)
		return s, ok && isBackgroundID(s)
	}
	return nil, false
}
