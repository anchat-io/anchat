package oramahost

// SYSTEM NOTICES: ANCHAT TELLS ONE ACCOUNT OR MANY (migration 0312).
//
// Only the admin-only `system-notice-admin` (internal: true, run under the
// namespace's admin key by `pnpm notice:<env>`) publishes or withdraws one; no
// client op reaches these tables. The audience is chosen on the server at the
// moment of publishing, and each account it chose gets its OWN copy, an event
// on its own topic (`user/<id>/account`, which every device of the account
// syncs) appended in the publish's commit, set-based (owed.go): there is no
// topic whose subscribers are the audience, and a device that was
// offline for days pulls the copy from its cursor. Past the events log's 7 days
// the snapshot states the account's notices (sync-backfill, SystemNoticesOfSQL).
//
// A copy is the WHOLE notice, the same shape on both events and in the
// snapshot (SystemNoticeColumns / systemNoticeJSON): the device's writer is
// order-free because a notice's text never changes and a withdrawal is final.
// It carries no audience: a device is never told why it was chosen.

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// SystemNoticePublished is the copy of a new notice on a recipient's account topic.
	SystemNoticePublished = "system_notice.published"
	// SystemNoticeWithdrawn is the copy of a withdrawal, to the same accounts.
	SystemNoticeWithdrawn = "system_notice.withdrawn"

	// The parts of a notice's copies on one topic: a write that withdraws one notice and
	// publishes another to the same account (a suspension's lift) owes
	// that account's topic two copies under ONE change key, and with one part ("") the second
	// broke fanout_owed's key and the lift could never commit. The withdrawal sorts first.
	SystemNoticeWithdrawnPart = "notice-1-withdrawn"
	SystemNoticePublishedPart = "notice-2-published"

	// SystemNoticeTitleMax / SystemNoticeBodyMax are in characters (runes): a
	// notice is a short message from AnChat, drawn whole on a phone's card.
	SystemNoticeTitleMax = 80
	SystemNoticeBodyMax  = 600

	// SystemNoticeMaxLifetimeMs bounds a notice's life: its recipient rows are
	// held until it expires, so a notice that never ends would be held for ever.
	SystemNoticeMaxLifetimeMs = int64(90) * 24 * 60 * 60 * 1000
)

// SystemNoticeActions are the fixed places in the app a notice's button may
// open; SystemNoticeActionProblem also takes a public group (`group:<slug>
// <label>`) and a new build (`update:<build>`). A notice never carries a link out of the app: a button in a message
// from AnChat that opened a web page would be the phishing vector these rules
// keep out. The device holds the same rules (src/features/notices/systemNotices.ts)
// and draws no button for anything else.
var SystemNoticeActions = map[string]bool{
	"plans:PREMIUM": true,
	"plans:VIP":     true,
}

const (
	// SystemNoticeGroupPrefix opens a public group in the app by its slug — the
	// same in-app route a group link opens (preview and join, or the chat for a
	// member), never the link itself: the action names a slug, not an address.
	SystemNoticeGroupPrefix = "group:"
	// SystemNoticeLabelMax is a group button's text in characters (runes): it is
	// drawn on one button on a phone, where the fixed places' labels are the app's.
	SystemNoticeLabelMax = 32
	// SystemNoticeUpdatePrefix announces a new build: `update:<build>`, the
	// build a positive integer (1-9 digits, no leading zero). The device draws
	// its update button, to the build's OWN store page or a fixed release page
	// it holds in its code, and only while it is older than <build>: the action
	// names a number, never an address.
	SystemNoticeUpdatePrefix = "update:"
)

// isUpdateBuild: a positive integer of 1-9 digits, no sign, no leading zero.
func isUpdateBuild(s string) bool {
	if len(s) == 0 || len(s) > 9 || s[0] == '0' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// SystemNoticeActionProblem says what is wrong with a notice's action ("" when
// nothing is): none, one of SystemNoticeActions, `update:<build>` (isUpdateBuild),
// or `group:<slug> <label>` —
// a public group's slug (IsValidSlug), ONE space, then the button's text: 1-32
// characters of plain text, no control or invisible format (Cf) character, no
// space but U+0020 and none at either end, no character that draws nothing, at
// least one letter or digit.
// The admin script (scripts/system-notice-lib.cjs) and the device check the
// same rules, held equal by one case table
// (testdata/system_notice_actions.json); this one is the authority.
func SystemNoticeActionProblem(action string) string {
	const want = "action is none, plans:PREMIUM, plans:VIP, update:<build> or group:<slug> <label>: a place in the app, never a link"
	if action == "" || SystemNoticeActions[action] {
		return ""
	}
	if build, ok := strings.CutPrefix(action, SystemNoticeUpdatePrefix); ok {
		if !isUpdateBuild(build) {
			return "an update action is update:<build>, the build a positive integer (1-9 digits, no leading zero)"
		}
		return ""
	}
	rest, ok := strings.CutPrefix(action, SystemNoticeGroupPrefix)
	if !ok {
		return want
	}
	slug, label, ok := strings.Cut(rest, " ")
	if !ok || !IsValidSlug(slug) {
		return "a group action is group:<slug> <label>, the slug a public group's (3-30: a-z, 0-9, single -)"
	}
	return systemNoticeLabelProblem(label)
}

// systemNoticeBlankRunes are letters and symbols that draw nothing (the Hangul
// fillers, the blank Braille pattern): a button of them reads as blank, or
// pads its words with invisible width, on a card marked "From AnChat".
var systemNoticeBlankRunes = map[rune]bool{
	0x115F: true, 0x1160: true, 0x3164: true, 0xFFA0: true, 0x2800: true,
}

func systemNoticeLabelProblem(label string) string {
	if !utf8.ValidString(label) {
		return "a group action's label is not valid UTF-8"
	}
	n := utf8.RuneCountInString(label)
	if n == 0 || n > SystemNoticeLabelMax {
		return fmt.Sprintf("a group action's label is 1-%d characters", SystemNoticeLabelMax)
	}
	for _, r := range label {
		if unicode.IsControl(r) {
			return "a group action's label holds a control character"
		}
		// The button sits on a card marked "From AnChat", so its text must read as
		// what it is: an invisible format character (Cf: a bidi override or
		// isolate, a zero-width space or joiner) could reorder or hide its words.
		if unicode.Is(unicode.Cf, r) {
			return "a group action's label holds an invisible format character"
		}
		// For the same reason the one space a label holds is U+0020: another
		// separator (a line or paragraph separator, a no-break or wide space)
		// breaks or stretches the button's words where the operator saw none.
		if r != ' ' && unicode.Is(unicode.Z, r) {
			return "a group action's label holds a space other than U+0020"
		}
		if systemNoticeBlankRunes[r] {
			return "a group action's label holds a character that draws nothing"
		}
	}
	// And it says something: a label of only punctuation or symbols is no words.
	if !strings.ContainsFunc(label, func(r rune) bool { return unicode.In(r, unicode.L, unicode.N) }) {
		return "a group action's label holds a letter or a digit"
	}
	// Two spaces after the slug, or one at the end, would draw a button whose
	// text is not what the operator sees in the command: refused, never trimmed.
	first, _ := utf8.DecodeRuneInString(label)
	last, _ := utf8.DecodeLastRuneInString(label)
	if unicode.IsSpace(first) || unicode.IsSpace(last) {
		return "a group action's label has no space at either end"
	}
	return ""
}

// SystemNoticeColumns is a notice as one account holds it, over the aliases n
// (system_notices) and r (system_notice_recipients): the snapshot's row, with
// exactly the fields of the events' copy.
const SystemNoticeColumns = `n.notice_id, r.user_id, n.title, n.body, n.action,
	n.created_at AS published_at, n.expires_at, n.withdrawn_at`

const systemNoticeJSON = `json_object('notice_id', n.notice_id, 'user_id', r.user_id,
	'title', n.title, 'body', n.body, 'action', n.action,
	'published_at', n.created_at, 'expires_at', n.expires_at, 'withdrawn_at', n.withdrawn_at)`

const systemNoticeTopic = `'user/' || r.user_id || '/account'`

const systemNoticeIDs = `json_object('notice_id', n.notice_id)`

const systemNoticeFrom = `FROM system_notice_recipients r
	JOIN system_notices n ON n.notice_id = r.notice_id`

// SystemNoticesOfSQL is the snapshot's read of one account's notices that have
// not expired — the withdrawn ones too, so a device that holds one learns it
// was withdrawn. Args: the account, now (epoch ms).
const SystemNoticesOfSQL = `SELECT ` + SystemNoticeColumns + ` ` + systemNoticeFrom + `
	WHERE r.user_id = ? AND n.expires_at > ?
	ORDER BY n.created_at, n.notice_id`

// SystemNotice is what the admin publishes.
type SystemNotice struct {
	ID        string
	Title     string
	Body      string
	Action    string // "" for none
	Audience  string // the admin's label, never sent to a device
	CreatedAt int64
	ExpiresAt int64
}

// SystemNoticeProblem says what is wrong with `n` ("" when nothing is).
func SystemNoticeProblem(n SystemNotice) string {
	if !IsNoticeID(n.ID) {
		return "notice_id is a UUID in lower case"
	}
	if p := textProblem("title", n.Title, SystemNoticeTitleMax, false); p != "" {
		return p
	}
	if p := textProblem("body", n.Body, SystemNoticeBodyMax, true); p != "" {
		return p
	}
	if p := SystemNoticeActionProblem(n.Action); p != "" {
		return p
	}
	if n.Audience == "" {
		return "audience is required"
	}
	if n.ExpiresAt <= n.CreatedAt {
		return "expires_at must be in the future"
	}
	if n.ExpiresAt-n.CreatedAt > SystemNoticeMaxLifetimeMs {
		return "a notice lives at most 90 days"
	}
	return ""
}

// IsNoticeID: a UUID, 8-4-4-4-12 lower-case hex digits.
func IsNoticeID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
				return false
			}
		}
	}
	return true
}

// textProblem: non-blank, valid UTF-8, at most `max` characters, no control
// character (a line break only where `lines`).
func textProblem(name, s string, max int, lines bool) string {
	if strings.TrimSpace(s) == "" {
		return name + " is required"
	}
	if !utf8.ValidString(s) {
		return name + " is not valid UTF-8"
	}
	if utf8.RuneCountInString(s) > max {
		return fmt.Sprintf("%s is at most %d characters", name, max)
	}
	for _, r := range s {
		if r == '\n' && lines {
			continue
		}
		if unicode.IsControl(r) {
			return name + " holds a control character"
		}
	}
	return ""
}

// SystemNoticeChangeKey is the change a publish or a withdrawal owes its copies under.
func SystemNoticeChangeKey(eventType, noticeID string) string {
	return eventType + ":" + noticeID
}

// SystemNoticePublishOps is the publish of `n` to `recipients` (distinct
// account ids, at least one) in one commit: the notice, its recipient rows, its
// count, a copy on each recipient's account topic, and the recipient rows of
// notices that have expired deleted. A notice id held already fails the commit
// at its first statement (a plain INSERT: never overwritten).
func SystemNoticePublishOps(n SystemNotice, recipientsJSON string) []DBOp {
	key := SystemNoticeChangeKey(SystemNoticePublished, n.ID)
	var action interface{}
	if n.Action != "" {
		action = n.Action
	}
	ops := []DBOp{
		Exec(`INSERT INTO system_notices
			(notice_id, title, body, action, audience, recipient_count, created_at, expires_at, withdrawn_at)
			VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
			n.ID, n.Title, n.Body, action, n.Audience, n.CreatedAt, n.ExpiresAt),
		Exec(`INSERT INTO system_notice_recipients (notice_id, user_id)
			SELECT ?, value FROM json_each(?)`, n.ID, recipientsJSON),
		Exec(`UPDATE system_notices SET recipient_count =
			(SELECT COUNT(*) FROM system_notice_recipients WHERE notice_id = ?)
			WHERE notice_id = ?`, n.ID, n.ID),
		Exec(`DELETE FROM system_notice_recipients WHERE notice_id IN
			(SELECT notice_id FROM system_notices WHERE expires_at <= ?)`, n.CreatedAt),
	}
	ops = append(ops, oweRowsOps(key, "", Copy{Kind: CopyEvent, EventType: SystemNoticePublished, Part: SystemNoticePublishedPart},
		RowData{Topic: systemNoticeTopic, JSON: systemNoticeJSON, IDs: systemNoticeIDs,
			From: systemNoticeFrom + ` WHERE r.notice_id = ?`, Args: []interface{}{n.ID}}, Always())...)
	return append(ops, AppendOwedEventsOps(key)...)
}

// SystemNoticeWithdrawOps withdraws a notice at `at` in one commit, with a copy
// to every account it went to that still holds it (not expired). Only the
// withdrawal THIS commit made is sent: the copies select the notice withdrawn
// at `at`, so a second withdrawal changes nothing and sends nothing.
func SystemNoticeWithdrawOps(noticeID string, at int64) []DBOp {
	key := SystemNoticeChangeKey(SystemNoticeWithdrawn, noticeID)
	ops := []DBOp{
		Exec(`UPDATE system_notices SET withdrawn_at = ? WHERE notice_id = ? AND withdrawn_at IS NULL`, at, noticeID),
	}
	ops = append(ops, oweRowsOps(key, "", Copy{Kind: CopyEvent, EventType: SystemNoticeWithdrawn, Part: SystemNoticeWithdrawnPart},
		RowData{Topic: systemNoticeTopic, JSON: systemNoticeJSON, IDs: systemNoticeIDs,
			From: systemNoticeFrom + ` WHERE r.notice_id = ? AND n.withdrawn_at = ? AND n.expires_at > ?`,
			Args: []interface{}{noticeID, at, at}}, Always())...)
	return append(ops, AppendOwedEventsOps(key)...)
}

// SendSystemNoticeWakes sends the wakes a publish or a withdrawal owes, as far
// as this invocation's publish budget holds; the rest are fanout-sweep's (a
// notice to every account wakes more topics than one invocation may). Those
// are not a failure: the copies are in the events log already, and a device
// pulls them at its next sync whether or not its wake came.
func SendSystemNoticeWakes(changeKey string) error {
	if err := DrainOwed(changeKey); err != nil && !errors.Is(err, errMoreOwed) {
		return err
	}
	return nil
}

// SystemNoticePublishWhereOps is SystemNoticePublishOps inside a write that
// commits other changes beside the notice (group-takedown-admin's takedown): its copies owed under `key` — the write's own (w.Key()) —
// and every statement held to `where` (w.Applied()), so a write its guard
// refused publishes nothing. The recipients are the accounts `recipients`
// selects in the commit (rows with a `user_id` column), read where the commit
// reads them: before any statement of the same commit that ends their
// membership. The owed events are appended and drained by the write's own
// Commit (AppendOwedEventsOps, DrainOwedUpTo), never here.
func SystemNoticePublishWhereOps(n SystemNotice, recipients Cond, key string, where Cond) []DBOp {
	var action interface{}
	if n.Action != "" {
		action = n.Action
	}
	held := func(args ...interface{}) []interface{} { return append(args, where.Args...) }
	insertArgs := []interface{}{n.ID}
	insertArgs = append(insertArgs, recipients.Args...)
	insertArgs = append(insertArgs, where.Args...)
	ops := []DBOp{
		Exec(`INSERT INTO system_notices
			(notice_id, title, body, action, audience, recipient_count, created_at, expires_at, withdrawn_at)
			SELECT ?, ?, ?, ?, ?, 0, ?, ?, NULL WHERE `+where.SQL,
			held(n.ID, n.Title, n.Body, action, n.Audience, n.CreatedAt, n.ExpiresAt)...),
		Exec(`INSERT INTO system_notice_recipients (notice_id, user_id)
			SELECT DISTINCT ?, r.user_id FROM (`+recipients.SQL+`) r WHERE `+where.SQL,
			insertArgs...),
		Exec(`UPDATE system_notices SET recipient_count =
			(SELECT COUNT(*) FROM system_notice_recipients WHERE notice_id = ?)
			WHERE notice_id = ? AND `+where.SQL, held(n.ID, n.ID)...),
		Exec(`DELETE FROM system_notice_recipients WHERE notice_id IN
			(SELECT notice_id FROM system_notices WHERE expires_at <= ?) AND `+where.SQL, held(n.CreatedAt)...),
	}
	return append(ops, oweRowsOps(key, "", Copy{Kind: CopyEvent, EventType: SystemNoticePublished, Part: SystemNoticePublishedPart},
		RowData{Topic: systemNoticeTopic, JSON: systemNoticeJSON, IDs: systemNoticeIDs,
			From: systemNoticeFrom + ` WHERE r.notice_id = ?`, Args: []interface{}{n.ID}}, where)...)
}

// SystemNoticeWithdrawWhereOps is SystemNoticeWithdrawOps inside a write that
// commits other changes beside it (account-suspend-admin's lift withdraws the
// suspension's notice): its copies owed under `key` (the
// write's own, w.Key()) and every statement held to `where` (w.Applied()). The
// owed events are appended and drained by the write's own Commit. A notice
// withdrawn already, or expired, changes nothing and sends nothing.
func SystemNoticeWithdrawWhereOps(noticeID string, at int64, key string, where Cond) []DBOp {
	ops := []DBOp{
		Exec(`UPDATE system_notices SET withdrawn_at = ? WHERE notice_id = ? AND withdrawn_at IS NULL AND `+where.SQL,
			append([]interface{}{at, noticeID}, where.Args...)...),
	}
	return append(ops, oweRowsOps(key, "", Copy{Kind: CopyEvent, EventType: SystemNoticeWithdrawn, Part: SystemNoticeWithdrawnPart},
		RowData{Topic: systemNoticeTopic, JSON: systemNoticeJSON, IDs: systemNoticeIDs,
			From: systemNoticeFrom + ` WHERE r.notice_id = ? AND n.withdrawn_at = ? AND n.expires_at > ?`,
			Args: []interface{}{noticeID, at, at}}, where)...)
}

// WithoutControl is `s` with every control character and invalid byte taken
// out — for text AnChat writes into a notice from text someone else chose (a
// group's name), which SystemNoticeProblem would otherwise refuse and so make
// the notice, and the write it rides, impossible.
func WithoutControl(s string) string {
	var b strings.Builder
	for _, r := range strings.ToValidUTF8(s, "") {
		if !unicode.IsControl(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}
