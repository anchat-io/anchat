package oramahost

// RESERVED NAMES: THE OPERATOR'S HOLDS AND ONE-TIME GRANTS TO AN ACCOUNT
// (migration 0323).
//
// A name is RESERVED when the namespace holds it (`held_names`: the operator's
// list, loaded by reserved-name-admin `hold`, or a public group's slug its
// takedown held) or when it CONTAINS a held pattern (`held_patterns`), judged on
// the canonical name with every `_` and `-` taken out (patternForm). Nothing
// else reserves a name: no word list and no wallet is written in the code, so
// the open-source repo publishes no list and a fork inherits none. A new
// namespace reserves nothing until its operator loads its list.
//
// A reserved name is GRANTED to the caller when:
//   - the operator gave the caller's ACCOUNT a live one-time grant for that
//     exact name (`reserved_name_grants`, `grant`): it overrides an exact hold,
//     a takedown's included, and any pattern; the claim consumes it;
//   - or the caller's account holds a STANDING grant (`reserved_name_operators`,
//     `grant --all`): any held or pattern-matching name, never consumed — but
//     never a takedown's held slug.
// The account exists first: it signs up with any free name, and takes the held
// one with a rename (username-set) or on its group (conversation-create-group,
// conversation-update). A signup never takes a reserved name: it has no
// account yet to be granted one.
//
// One judge (NameReservation) and one claim (NameClaimOps), shared by the four
// writes that take a name and read by the two availability checks
// (slug-check-availability, username-check):
//
//   - held and not granted is refused, AUTH_FORBIDDEN "this … is reserved",
//     before anything is written;
//   - granted, the grant is consumed IN THE COMMIT that takes the name;
//   - a read that failed is said, retryable — never "free".
//
// And the judgement is made again inside the claiming commit: a name held, or
// a grant revoked or consumed, between the read and the commit fails the commit
// by name (`name_reserved`), so a grant consumed twice fails one of the two.

import (
	"strconv"
	"strings"
)

const (
	// NameKindUsername / NameKindSlug: what a grant is for. A username grant's
	// key is the name's directory tag, a slug grant's the slug.
	NameKindUsername = "username"
	NameKindSlug     = "slug"

	// ReasonNameReserved: the claiming commit found the name held and not
	// granted to the caller (held, or its grant gone, since the read).
	ReasonNameReserved = "name_reserved"

	// NameGrantMaxHours bounds a grant's life: a grant is a key handed to one
	// account, and a key that never expires is a key that leaks.
	NameGrantMaxHours = 72
)

// Reservation is what the judge answers for one name and one caller.
type Reservation int

const (
	// NameFree: neither held nor matching a pattern (whether an account or a
	// group holds it is the claim's own question).
	NameFree Reservation = iota
	// NameReserved: held or matching a pattern, and not granted to the caller.
	NameReserved
	// NameGranted: reserved, and the caller's account may take it (a live
	// one-time grant for it, or a standing grant that covers it).
	NameGranted
)

// Label is the availability checks' word for a reservation.
func (r Reservation) Label() string {
	switch r {
	case NameReserved:
		return "reserved"
	case NameGranted:
		return "granted"
	}
	return "available"
}

// NameClaim is one name a write takes, or a check asks about.
type NameClaim struct {
	// Name is the canonical name: held_names' key (a slug, or a normalised
	// username).
	Name string
	// Key is the grant's name_key: the slug, or the username's directory tag.
	Key  string
	Kind string
	// UserID is the caller's account, "" for a caller with none (a signup, an
	// anonymous check): no grant matches it.
	UserID string
}

// IsCanonicalName reports whether `name` is a name of `kind` in the one
// spelling every claim stores: a username as the normaliser leaves it (lower
// case, letters, digits and `_`, a letter first, 1-32), a slug as IsValidSlug
// takes it (lower case, letters, digits and single `-`, 3-30).
func IsCanonicalName(name, kind string) bool {
	switch kind {
	case NameKindUsername:
		norm, err := NormalizeUsername(name)
		return err == nil && norm == name
	case NameKindSlug:
		return IsValidSlug(name)
	}
	return false
}

// PatternForm is the form a name is matched against the held patterns in: the
// canonical name with every `_` and `-` taken out.
func PatternForm(name string) string {
	return strings.NewReplacer("_", "", "-", "").Replace(name)
}

// IsPattern: a held pattern is 3-20 lower-case letters and digits.
func IsPattern(p string) bool {
	if len(p) < 3 || len(p) > 20 {
		return false
	}
	for i := 0; i < len(p); i++ {
		c := p[i]
		if !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

// The facts a claim is judged on, each read by the database as it stands.
const (
	// liveGrantSQL: a one-time grant for (name_key, kind) is the account's and
	// has not expired by the database's clock. Args: name_key, kind, user_id.
	liveGrantSQL = `EXISTS (SELECT 1 FROM reserved_name_grants
	WHERE name_key = ? AND kind = ? AND user_id = ? AND expires_at > (unixepoch('now') * 1000))`
	// heldSQL: the exact name is held. Args: the name.
	heldSQL = `EXISTS (SELECT 1 FROM held_names WHERE name = ?)`
	// takedownHeldSQL: the exact name is a takedown's held slug. Args: the name.
	takedownHeldSQL = `EXISTS (SELECT 1 FROM held_names WHERE name = ? AND reason = 'takedown')`
	// patternedSQL: the name, in its pattern form, contains a held pattern.
	// Args: the pattern form.
	patternedSQL = `EXISTS (SELECT 1 FROM held_patterns WHERE instr(?, pattern) > 0)`
	// standingSQL: the account holds a standing grant. Args: user_id.
	standingSQL = `EXISTS (SELECT 1 FROM reserved_name_operators WHERE user_id = ?)`
)

// NameReservationSQL reads every fact of a name for the caller. Args:
// nameReservationArgs.
const NameReservationSQL = `SELECT ` + heldSQL + ` AS held, ` + takedownHeldSQL + ` AS takedown,
	` + patternedSQL + ` AS patterned, ` + liveGrantSQL + ` AS granted, ` + standingSQL + ` AS standing`

func (c NameClaim) grantArgs() []interface{} {
	return []interface{}{c.Key, c.Kind, c.UserID}
}

// NameReservation judges `c` now. ok=false when the read failed: said by the
// caller as retryable, never taken for "free".
func NameReservation(c NameClaim) (Reservation, bool) {
	var rows []struct {
		Held      int `json:"held"`
		Takedown  int `json:"takedown"`
		Patterned int `json:"patterned"`
		Granted   int `json:"granted"`
		Standing  int `json:"standing"`
	}
	args := []interface{}{c.Name, c.Name, PatternForm(c.Name)}
	args = append(args, c.grantArgs()...)
	args = append(args, c.UserID)
	if !DBQueryInto(NameReservationSQL, args, &rows) || len(rows) != 1 {
		return NameFree, false
	}
	r := rows[0]
	reserved := r.Held == 1 || r.Patterned == 1
	switch {
	case r.Granted == 1:
		return NameGranted, true
	case !reserved:
		return NameFree, true
	case r.Standing == 1 && r.Takedown == 0:
		return NameGranted, true
	}
	return NameReserved, true
}

// NameClaimOps are the two statements a write that takes `c` puts in its
// commit, each held to `where` (w.Applied() in a client write, Always() in a
// commit of its own):
//
//  0. the claim's judgement, made again in the commit. It writes nothing when
//     the claim may go on — a live one-time grant to the caller's account, a
//     name neither held nor matching a pattern, or a standing grant and a name
//     that is no takedown's slug — and otherwise inserts a row held_names
//     refuses ('refused' is none of its reasons): the commit fails AT THIS
//     STATEMENT, which the write answers AUTH_FORBIDDEN ReasonNameReserved.
//     Nothing of the write lands.
//  1. the one-time grant consumed: deleted in the commit that takes the name.
//     A second claim under the same grant meets statement 0 with no grant, and
//     fails. A standing grant is never consumed.
//
// The write answers a constraint failure at the index it placed statement 0 at.
func NameClaimOps(c NameClaim, where Cond) []DBOp {
	refuse := []interface{}{c.Name}
	refuse = append(refuse, where.Args...)
	refuse = append(refuse, c.grantArgs()...)
	refuse = append(refuse, c.Name, PatternForm(c.Name), c.UserID, c.Name)
	consume := []interface{}{c.Key, c.Kind, c.UserID}
	consume = append(consume, where.Args...)
	return []DBOp{
		Exec(`INSERT INTO held_names (name, reason, note, created_at)
			SELECT ?, 'refused', NULL, 0
			WHERE (`+where.SQL+`)
			  AND NOT (`+liveGrantSQL+`
			        OR NOT (`+heldSQL+` OR `+patternedSQL+`)
			        OR (`+standingSQL+` AND NOT `+takedownHeldSQL+`))`,
			refuse...),
		Exec(`DELETE FROM reserved_name_grants WHERE name_key = ? AND kind = ? AND user_id = ? AND (`+where.SQL+`)`,
			consume...),
	}
}

// GrantHoursProblem says what is wrong with a grant's life in hours ("" when
// nothing is).
func GrantHoursProblem(hours int) string {
	if hours < 1 || hours > NameGrantMaxHours {
		return "hours is a whole number from 1 to " + strconv.Itoa(NameGrantMaxHours)
	}
	return ""
}
