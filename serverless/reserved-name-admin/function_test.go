//go:build !wasip1

// reserved-name-admin: the names the operator holds beyond the public list, and
// the one-time grants to an account. A name canonical for
// its kind or refused; no name is reserved by the code; a hold takes nothing
// from a holder; a username grant keeps the tag, never the name; a grant is an
// account's, found by its current username, and lives at most 72 hours.
package main

import (
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

const clock = int64(1763900000000)

// granteeRow: the account the grant's to_username names now.
var granteeRow = rows(`[{"user_id":"user-7"}]`)

func admin(reads ...string) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{oh.TxAuto}
}

func rows(r string) string { return `{"rows":` + r + `}` }

var (
	nobody  = rows(`[{"holds":0}]`)
	someone = rows(`[{"holds":1}]`)
	notHeld = rows(`[]`)
)

func TestHold_aNameCanonicalForEitherKind_sayingWhoHoldsItNow(t *testing.T) {
	// "spammer" can be both: a group's slug and an account's username.
	admin(someone, nobody, notHeld)
	ack := oh.RunMain(t, main, `{"action":"hold","name":"spammer","note":"brand"}`)
	if !strings.Contains(ack, `"held_now":true`) || !strings.Contains(ack, `"group_holds":true`) || !strings.Contains(ack, `"account_holds":false`) {
		t.Fatalf("held, with who holds it now; got %s", ack)
	}
	// The account is found by its tag, never by name.
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "spammer")
	if q := oh.Host.Queries[1]; !strings.Contains(q.Query, "username_tag = ?") || q.Args != `["`+tag+`"]` {
		t.Fatalf("the account by its tag; got %+v", q)
	}
	ops := oh.CommitWith(t, "INSERT INTO held_names")
	// MUTATION: a hold that takes the name from the group or the account holding it.
	for _, op := range ops {
		if strings.Contains(op.SQL, "conversations") || strings.Contains(op.SQL, "users") {
			t.Fatalf("nothing is taken from an existing holder: %s", op.SQL)
		}
	}
	if got := oh.ArgsOf(ops, "INSERT INTO held_names"); !strings.Contains(got, "spammer brand") {
		t.Fatalf("the name and its note; got %s", got)
	}

	// A slug-only name asks no account; a username-only name asks no group.
	admin(nobody, notHeld)
	if ack := oh.RunMain(t, main, `{"action":"hold","name":"my-group"}`); strings.Contains(ack, "account_holds") || !strings.Contains(ack, `"group_holds":false`) {
		t.Fatalf("a slug-only name; got %s", ack)
	}
	admin(nobody, notHeld)
	if ack := oh.RunMain(t, main, `{"action":"hold","name":"a_b"}`); strings.Contains(ack, "group_holds") || !strings.Contains(ack, `"account_holds":false`) {
		t.Fatalf("a username-only name; got %s", ack)
	}

	// Held already: said, not written again.
	admin(nobody, nobody, rows(`[{"reason":"takedown","note":"x","created_at":1}]`))
	if ack := oh.RunMain(t, main, `{"action":"hold","name":"spammer"}`); !strings.Contains(ack, `"held_now":false`) ||
		!strings.Contains(ack, `"reason":"takedown"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("held already; got %s", ack)
	}
}

func TestHold_refusesANonCanonicalName(t *testing.T) {
	for _, name := range []string{"Spammer", "-ab", "my--group", "élan", "", "a b"} {
		admin()
		if ack := oh.RunMain(t, main, `{"action":"hold","name":"`+name+`"}`); !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%q: refused before anything is read; got %s", name, ack)
		}
	}
}

func TestHoldMany_judgesEachName_andAnswersCountsOnly(t *testing.T) {
	// reservedname: both kinds; held-slug: a slug; a_b: a username; "Bad Name":
	// refused; reservedname twice: refused once.
	admin(rows(`[{"n":1}]`), rows(`[{"n":1}]`), rows(`[{"n":0}]`))
	ack := oh.RunMain(t, main, `{"action":"hold-many","names":["reservedname","held-slug","a_b","Bad Name","reservedname"],"note":"list"}`)
	for _, want := range []string{`"held_now":2`, `"held_already":1`, `"refused":2`, `"group_holds":1`, `"account_holds":0`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("%s; got %s", want, ack)
		}
	}
	// MUTATION: a name echoed — the list is the ops repo's, never printed back.
	for _, name := range []string{"reservedname", "held-slug", "a_b"} {
		if strings.Contains(ack, name) {
			t.Fatalf("counts only, no name: %s", ack)
		}
	}
	ops := oh.CommitWith(t, "INSERT INTO held_names")
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO held_names"), "ON CONFLICT (name) DO NOTHING") ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO held_names"), `["reservedname","held-slug","a_b"]`) {
		t.Fatalf("the canonical names held in one commit, a held one left as it is; got %v", ops)
	}
	// The accounts are counted by tag: the usernames among them, tagged.
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "a_b")
	if q := oh.Host.Queries[2]; !strings.Contains(q.Query, "username_tag IN") || !strings.Contains(q.Args, tag) || strings.Contains(q.Args, "a_b") {
		t.Fatalf("the accounts by tag; got %+v", q)
	}
	for _, body := range []string{`{"action":"hold-many","names":[]}`, `{"action":"hold-many"}`} {
		admin()
		if ack := oh.RunMain(t, main, body); !strings.Contains(ack, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: refused; got %s", body, ack)
		}
	}
}

func TestRelease_aHeldNameIsFree_aTakedownsToo(t *testing.T) {
	admin(rows(`[{"reason":"takedown","note":null,"created_at":1}]`))
	ack := oh.RunMain(t, main, `{"action":"release","name":"spam-hub"}`)
	if !strings.Contains(ack, `"released_now":true`) || !strings.Contains(ack, `"reason":"takedown"`) {
		t.Fatalf("a takedown's hold released; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "DELETE FROM held_names"), "DELETE FROM held_names"); got != "[[spam-hub]]" {
		t.Fatalf("the hold deleted; got %s", got)
	}
	admin(notHeld)
	if ack := oh.RunMain(t, main, `{"action":"release","name":"spam-hub"}`); !strings.Contains(ack, `"released_now":false`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("not held: said; got %s", ack)
	}
}

func TestGrant_toTheAccountItsCurrentUsernameNames_keepingTheTagNeverTheName(t *testing.T) {
	admin(granteeRow, rows(`[{"reason":"operator","note":null,"created_at":1}]`))
	ack := oh.RunMain(t, main, `{"action":"grant","name":"reservedname","kind":"username","to_username":"Maria_V","hours":24}`)
	// MUTATION: the account id answered.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"held":true`) || strings.Contains(ack, "user-7") {
		t.Fatalf("granted, naming no account; got %s", ack)
	}
	// The grantee, by its current username's tag: a finished, live account.
	current, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "maria_v")
	if q := oh.Host.Queries[0]; q.Args != `["`+current+`"]` || !strings.Contains(q.Query, "is_active = 1 AND deleted_at IS NULL") {
		t.Fatalf("the account by its current username's tag; got %+v", q)
	}
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "reservedname")
	got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO reserved_name_grants"), "INSERT INTO reserved_name_grants")
	// MUTATION: the name stored beside the account, or no account.
	if !strings.Contains(got, tag+" username user-7 ") || strings.Contains(got, "reservedname") {
		t.Fatalf("the tag and the account, never the name; got %s", got)
	}
	if !strings.Contains(ack, `"name":"tag:`+tag[:12]+`…"`) || !strings.Contains(got, " 1.7639864e+12 ") {
		t.Fatalf("shown by its tag's start, 24 hours on; got %s / %s", ack, got)
	}
	// A slug grant keeps the slug.
	admin(granteeRow, notHeld)
	ack = oh.RunMain(t, main, `{"action":"grant","name":"held-slug","kind":"slug","to_username":"maria_v","hours":1}`)
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO reserved_name_grants"), "INSERT INTO reserved_name_grants"); !strings.Contains(got, "held-slug slug user-7") ||
		!strings.Contains(ack, `"held":false`) {
		t.Fatalf("a slug grant keeps the slug, and says a name nobody holds; got %s %s", got, ack)
	}
	// No account by that name: refused by name, nothing written.
	admin(rows(`[]`))
	if ack := oh.RunMain(t, main, `{"action":"grant","name":"held-slug","kind":"slug","to_username":"nobody_here","hours":1}`); !strings.Contains(ack, "no_such_account") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("no account: refused by name; got %s", ack)
	}
}

func TestGrant_refusesWhatIsNotAGrant(t *testing.T) {
	for name, body := range map[string]string{
		"a name not canonical for its kind": `{"action":"grant","name":"ReservedName","kind":"username","to_username":"maria_v","hours":1}`,
		"a slug spelled as a username":      `{"action":"grant","name":"held_slug","kind":"slug","to_username":"maria_v","hours":1}`,
		"an unknown kind":                   `{"action":"grant","name":"reservedname","kind":"group","to_username":"maria_v","hours":1}`,
		"no username to grant to":           `{"action":"grant","name":"reservedname","kind":"username","hours":1}`,
		"a username that is no username":    `{"action":"grant","name":"reservedname","kind":"username","to_username":"1x","hours":1}`,
		"past 72 hours":                     `{"action":"grant","name":"reservedname","kind":"username","to_username":"maria_v","hours":73}`,
		"no hours":                          `{"action":"grant","name":"reservedname","kind":"username","to_username":"maria_v"}`,
	} {
		admin(granteeRow, notHeld)
		if ack := oh.RunMain(t, main, body); !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%s: refused, nothing written; got %s", name, ack)
		}
	}
	// A live grant under the key is another's: CONFLICT until revoked.
	admin(granteeRow, notHeld)
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":1,"results":[{"kind":"exec"},` +
		`{"kind":"exec","error":"UNIQUE constraint failed","code":"CONSTRAINT_VIOLATION"}]}`}
	if ack := oh.RunMain(t, main, `{"action":"grant","name":"held-slug","kind":"slug","to_username":"maria_v","hours":1}`); !strings.Contains(ack, "grant_exists") {
		t.Fatalf("a live grant is not replaced; got %s", ack)
	}
}

func TestRevoke_andList(t *testing.T) {
	admin(rows(`[{"expires_at":1763990000000}]`))
	ack := oh.RunMain(t, main, `{"action":"revoke","name":"my-group","kind":"slug"}`)
	if !strings.Contains(ack, `"revoked_now":true`) {
		t.Fatalf("revoked; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "DELETE FROM reserved_name_grants"), "DELETE FROM reserved_name_grants"); got != "[[my-group slug]]" {
		t.Fatalf("the grant under (name, kind) deleted; got %s", got)
	}
	tag := strings.Repeat("ab", 32)
	admin(rows(`[{"name":"spam-hub","reason":"takedown","note":null,"created_at":2}]`),
		rows(`[{"name_key":"`+tag+`","kind":"username","expires_at":1763990000000,"created_at":1}]`),
		rows(`[{"pattern":"zzbrand","note":null,"created_at":3}]`),
		rows(`[{"username_tag":"`+strings.Repeat("cd", 32)+`","created_at":4}]`))
	ack = oh.RunMain(t, main, `{"action":"list"}`)
	// A username grant by its tag's start; patterns shown; a standing grant's
	// account by its tag's start, never a username or an id.
	if !strings.Contains(ack, `"pattern":"zzbrand"`) || !strings.Contains(ack, `"account":"tag:cdcdcdcdcdcd…"`) ||
		strings.Contains(ack, strings.Repeat("cd", 32)) {
		t.Fatalf("patterns and standing grants; got %s", ack)
	}
	if !strings.Contains(ack, `"name":"spam-hub"`) || !strings.Contains(ack, `"name":"tag:abababababab…"`) ||
		strings.Contains(ack, tag) || strings.Contains(ack, "user_id") {
		t.Fatalf("holds and live grants; got %s", ack)
	}
	if q := oh.Host.Queries[1]; !strings.Contains(q.Query, "expires_at > ?") || q.Args != `[1763900000000]` {
		t.Fatalf("only live grants; got %+v", q)
	}
}

func TestEveryActionIsNamed(t *testing.T) {
	admin()
	if ack := oh.RunMain(t, main, `{"action":"restore-name"}`); !strings.Contains(ack, `"VALIDATION_FAILED"`) {
		t.Fatalf("an unknown action is refused; got %s", ack)
	}
}

// The owner's addition: a CONTAINS rule beside the exact holds.
func TestPatterns_holdReleaseAndHoldMany(t *testing.T) {
	admin(nobody)
	ack := oh.RunMain(t, main, `{"action":"hold-pattern","pattern":"zzbrand","note":"brand"}`)
	if !strings.Contains(ack, `"held_now":true`) {
		t.Fatalf("held; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO held_patterns"), "INSERT INTO held_patterns"); !strings.Contains(got, "zzbrand brand") {
		t.Fatalf("the pattern and its note; got %s", got)
	}
	for _, bad := range []string{"zz", "zz_brand", "ZZBRAND", strings.Repeat("z", 21)} {
		admin()
		if ack := oh.RunMain(t, main, `{"action":"hold-pattern","pattern":"`+bad+`"}`); !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%q: refused before anything is read; got %s", bad, ack)
		}
	}
	admin(someone)
	if ack := oh.RunMain(t, main, `{"action":"release-pattern","pattern":"zzbrand"}`); !strings.Contains(ack, `"released_now":true`) {
		t.Fatalf("released; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "DELETE FROM held_patterns"), "DELETE FROM held_patterns"); got != "[[zzbrand]]" {
		t.Fatalf("the pattern deleted; got %s", got)
	}
	admin(rows(`[{"n":1}]`))
	ack = oh.RunMain(t, main, `{"action":"hold-patterns","patterns":["zzbrand","yybrand","Bad","zzbrand"]}`)
	for _, want := range []string{`"held_now":1`, `"held_already":1`, `"refused":2`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("%s; got %s", want, ack)
		}
	}
	if strings.Contains(ack, "zzbrand") || strings.Contains(ack, "yybrand") {
		t.Fatalf("counts only; got %s", ack)
	}
}

// The owner's addition: a standing grant of every reserved name to one
// account, by its current username; never named back.
func TestStandingGrant_givenAndRevokedByTheAccountsCurrentUsername(t *testing.T) {
	admin(granteeRow, nobody)
	ack := oh.RunMain(t, main, `{"action":"grant-all","to_username":"Maria_V"}`)
	if !strings.Contains(ack, `"granted_now":true`) || strings.Contains(ack, "user-7") {
		t.Fatalf("given, naming no account; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO reserved_name_operators"), "INSERT INTO reserved_name_operators"); !strings.HasPrefix(got, "[[user-7 ") {
		t.Fatalf("the account the username names; got %s", got)
	}
	admin(granteeRow, someone)
	if ack := oh.RunMain(t, main, `{"action":"revoke-all","to_username":"maria_v"}`); !strings.Contains(ack, `"revoked_now":true`) {
		t.Fatalf("revoked; got %s", ack)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "DELETE FROM reserved_name_operators"), "DELETE FROM reserved_name_operators"); got != "[[user-7]]" {
		t.Fatalf("its standing grant deleted; got %s", got)
	}
	admin(rows(`[]`))
	if ack := oh.RunMain(t, main, `{"action":"grant-all","to_username":"nobody_here"}`); !strings.Contains(ack, "no_such_account") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("no account: refused by name; got %s", ack)
	}
}
