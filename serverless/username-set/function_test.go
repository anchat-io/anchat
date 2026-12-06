//go:build !wasip1

// username.set replaces the account's username TAG: paid-only, the rule and the reserved list on the NORMALISED name before it
// is hashed, unique by the index on the tag, and no name in the request's record.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"user-1","is_active":1}]`
	free     = `{"rows":[{"preferences":""}]}`
)

// premium: a PREMIUM NFT grant proved a moment ago (oramahost/nftgrant.go: a
// grant counts 8 days from the chain read that proved it).
var premium = `{"rows":[{"preferences":` +
	strconv.Quote(oh.NftGrantPreferences("", "700", time.Now().UnixMilli())) + `}]}`

func rename(name string) string {
	raw, _ := json.Marshal(map[string]interface{}{"user_id": "user-1", "nonce": "n-1", "username": name})
	return string(raw)
}

// script: the caller, no record of this write, the tier, the name neither held
// nor granted, and whether the name is held by another account.
func script(tier string, held string) {
	scriptReserved(tier, oh.NameFreeRows, held)
}

// scriptReserved is script with the name's reservation read.
func scriptReserved(tier, reservation, held string) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	// The NFT tier is one more line: the subscriptions are read
	// whatever the NFT says — none here.
	oh.Host.QueryResults = []string{finished, oh.NoRecord, tier, `{"rows":[]}`, reservation}
	oh.Host.QueryResults = append(oh.Host.QueryResults, held)
	oh.Host.TxResults = []string{oh.TxAuto}
}

// failedAt is a commit of `n` statements the host rolled back at `at` on a
// constraint.
func failedAt(n, at int, msg string) string {
	results := make([]string, n)
	for i := range results {
		results[i] = `{"kind":"exec"}`
	}
	results[at] = `{"kind":"exec","error":"` + msg + `","code":"CONSTRAINT_VIOLATION"}`
	return `{"committed":false,"failed_index":` + strconv.Itoa(at) + `,"results":[` + strings.Join(results, ",") + `]}`
}

func TestSet_replacesTheTagInOneCommitAndWritesNoName(t *testing.T) {
	script(premium, `[]`)

	ack := oh.RunMain(t, main, rename(" Maria_V "))

	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a Premium account renames; got %s", ack)
	}
	ops := oh.CommitWith(t, "UPDATE users SET username_tag = ?", "INSERT INTO idempotency_log")
	want, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "maria_v")
	// MUTATION: the name stored as typed — a dump reads it. (There is no column for it.)
	if args := oh.ArgsOf(ops, "UPDATE users SET username_tag = ?"); !strings.HasPrefix(args, "[["+want+" user-1") {
		t.Fatalf("the tag of the normalised name; got %s", args)
	}
	// MUTATION: no clock moves — a rename is not an activity signal.
	if sql := oh.SQLOf(ops, "UPDATE users SET username_tag = ?"); strings.Contains(sql, "updated_at") {
		t.Fatalf("users.updated_at does not move on a rename: %s", sql)
	}
	// The record holds the account and the nonce, never the name: its request
	// digest would be the SHA-256 of a low-entropy name.
	named, _ := oh.RequestDigest(request{UserID: "user-1", Nonce: "n-1", Username: " Maria_V "})
	if rec := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); strings.Contains(rec, named) || strings.Contains(strings.ToLower(rec), "maria") {
		t.Fatalf("the record holds no name and no digest of one: %s", rec)
	}
}

func TestSet_aRenameIsPaidOnly(t *testing.T) {
	script(free, `[]`)
	ack := oh.RunMain(t, main, rename("maria_v"))
	// MUTATION: the tier gate dropped — a modified client renames on a free account.
	if !strings.Contains(ack, `"TIER_GATE"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("FREE may not rename; got %s", ack)
	}
}

func TestSet_theRuleAndTheReservedListRunOnTheNormalisedName(t *testing.T) {
	for _, name := range []string{"1abc", "a b", "a-b", strings.Repeat("a", 33), "élan"} {
		script(premium, `[]`)
		ack := oh.RunMain(t, main, rename(name))
		if !strings.Contains(ack, `"username_invalid"`) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%q is outside the rule; got %s", name, ack)
		}
	}
	// A held name by any case: the check is on the normalised name, before the hash.
	for _, name := range []string{"reservedname", "ReservedName", "RESERVEDNAME"} {
		scriptReserved(premium, oh.NameHeldRows, `[]`)
		ack := oh.RunMain(t, main, rename(name))
		// MUTATION: the reserved check on the typed name — "ReservedName" slips through.
		if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, "reserved") || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%q is reserved; got %s", name, ack)
		}
		if q := oh.Host.Queries[4]; !strings.HasPrefix(q.Args, `["reservedname",`) {
			t.Fatalf("the hold is read for the normalised name; got %+v", q)
		}
	}
}

func TestSet_aTakenNameIsRefusedByNameAndWritesNothing(t *testing.T) {
	script(premium, `[{"user_id":"user-2"}]`)
	ack := oh.RunMain(t, main, rename("maria_v"))
	if !strings.Contains(ack, "username already taken") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("taken: %s", ack)
	}
	// The lookup is of the tag, for another account than the caller.
	var read oh.SQLCall
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "username_tag = ?") {
			read = q
		}
	}
	want, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "maria_v")
	if !strings.Contains(read.Args, want) || !strings.Contains(read.Query, "user_id != ?") {
		t.Fatalf("the tag, for another account; got %+v", read)
	}
}

// A name taken between the check and the commit fails the commit on the unique
// index and is answered as the check answers it.
func TestSet_aNameTakenBetweenTheCheckAndTheCommitIsAConflict(t *testing.T) {
	script(premium, `[]`)
	// The record (0), the name claim (1, 2), the rename (3).
	oh.Host.TxResults = []string{failedAt(4, 3, "UNIQUE constraint failed: users.username_tag")}
	ack := oh.RunMain(t, main, rename("maria_v"))
	if !strings.Contains(ack, "username already taken") || strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the index is the final word; got %s", ack)
	}
}

func TestSet_onlyTheAccountItselfFinishedAndKeyed(t *testing.T) {
	script(premium, `[]`)
	other := strings.Replace(rename("maria_v"), `"user-1"`, `"user-2"`, 1)
	if ack := oh.RunMain(t, main, other); !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("another's tag: %s", ack)
	}
	script(premium, `[]`)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if ack := oh.RunMain(t, main, rename("maria_v")); !strings.Contains(ack, "ACCOUNT_UNFINISHED") {
		t.Fatalf("unfinished: %s", ack)
	}
	script(premium, `[]`)
	if ack := oh.RunMain(t, main, strings.Replace(rename("maria_v"), `"nonce":"n-1",`, "", 1)); !strings.Contains(ack, "request_key_required") {
		t.Fatalf("no nonce: %s", ack)
	}
}

func TestSet_aNamespaceWithoutThePepperSaysSo(t *testing.T) {
	script(premium, `[]`)
	delete(oh.Host.Secrets, oh.UsernamePepperSecret)
	ack := oh.RunMain(t, main, rename("maria_v"))
	if !strings.Contains(ack, "username_pepper_missing") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("no pepper, no rename: %s", ack)
	}
}

func TestSet_aRetryOfARenameThatLandedIsAnsweredAsIt_Was(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, requestKey{UserID: "user-1", Nonce: "n-1"}, true, 0, `{"result":{}}`), oh.NothingOwed}
	ack := oh.RunMain(t, main, rename("maria_v"))
	if !strings.Contains(ack, `"deduped":true`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("answered as it was, nothing written; got %s", ack)
	}
}

// A tier read that failed is not FREE.
func TestSet_U9_aFailedTierReadIsRetryableNeverAFinalTierGate(t *testing.T) {
	script(`{"error":"leader lost"}`, `[]`)
	out := oh.RunMain(t, main, rename("newname"))
	// MUTATION: ResolveTier — a paying account is told, for good, that a rename is paid.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("retryable, nothing written; got %s", out)
	}
}

// A name the operator holds is reserved; a grant to the caller's
// wallet lets it be taken, consumed in the rename's commit; a hold placed, or a
// grant spent, between the read and the commit fails the commit by name.
func TestSet_aHeldNameIsRefused_aGrantedOneTakenAndItsGrantConsumed(t *testing.T) {
	scriptReserved(premium, oh.NameHeldRows, `[]`)
	ack := oh.RunMain(t, main, rename("maria_v"))
	// MUTATION: the hold ignored — a held name is taken.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, "reserved") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a held name is refused; got %s", ack)
	}

	scriptReserved(premium, oh.NameGrantedRows, `[]`)
	ack = oh.RunMain(t, main, rename("ReservedName"))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a granted reserved name is taken; got %s", ack)
	}
	ops := oh.CommitWith(t, "UPDATE users SET username_tag = ?", "DELETE FROM reserved_name_grants", "INSERT INTO held_names")
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "reservedname")
	// MUTATION: the grant not consumed — the same account takes the name twice.
	if args := oh.ArgsOf(ops, "DELETE FROM reserved_name_grants"); !strings.Contains(args, tag+" username user-1") {
		t.Fatalf("the caller's grant for the tag is consumed in the commit; got %s", args)
	}
	// The judgement is made again in the commit, for this account's grant and
	// standing grant, the hold and the patterns (on the name without _ and -).
	if args := oh.ArgsOf(ops, "INSERT INTO held_names"); !strings.Contains(args, tag+" username user-1 reservedname reservedname user-1 reservedname]]") {
		t.Fatalf("the claim judges the public list and the hold in the commit; got %s", args)
	}

	// Held, or the grant spent by another claim, since the read: the commit
	// fails at the claim and is refused by its own name.
	scriptReserved(premium, oh.NameGrantedRows, `[]`)
	oh.Host.TxResults = []string{failedAt(4, 1, "CHECK constraint failed: reason IN ('takedown', 'operator')")}
	ack = oh.RunMain(t, main, rename("ReservedName"))
	if !strings.Contains(ack, `"name_reserved"`) || strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a grant consumed twice fails the second; got %s", ack)
	}
}

func TestSet_aFailedReservationReadIsRetryable(t *testing.T) {
	scriptReserved(premium, ``, `[]`)
	ack := oh.RunMain(t, main, rename("maria_v"))
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("could not read is retryable, never free; got %s", ack)
	}
}

// The owner's additions: a name containing a held pattern is reserved;
// an account with a standing grant takes a held or pattern-matching name, but
// never a takedown's held slug; revoked, it cannot.
func TestSet_patternsAndAStandingGrant(t *testing.T) {
	for _, c := range []struct {
		why, rows string
		ok        bool
	}{
		{"a pattern matches", `[{"held":0,"takedown":0,"patterned":1,"granted":0,"standing":0}]`, false},
		{"standing over a held name", `[{"held":1,"takedown":0,"patterned":0,"granted":0,"standing":1}]`, true},
		{"standing over a pattern", `[{"held":0,"takedown":0,"patterned":1,"granted":0,"standing":1}]`, true},
		{"standing revoked", `[{"held":1,"takedown":0,"patterned":1,"granted":0,"standing":0}]`, false},
		{"standing over a takedown's slug", `[{"held":1,"takedown":1,"patterned":0,"granted":0,"standing":1}]`, false},
		{"an exact grant past a pattern", `[{"held":0,"takedown":0,"patterned":1,"granted":1,"standing":0}]`, true},
	} {
		scriptReserved(premium, c.rows, `[]`)
		ack := oh.RunMain(t, main, rename("zz_brand_two"))
		if c.ok != strings.Contains(ack, `"ok":true`) || (!c.ok && !strings.Contains(ack, "reserved")) {
			t.Fatalf("%s: ok %v; got %s", c.why, c.ok, ack)
		}
	}
	// The patterns are matched on the name with its `_` taken out.
	scriptReserved(premium, oh.NameFreeRows, `[]`)
	oh.RunMain(t, main, rename("zz_brand_two"))
	if q := oh.Host.Queries[4]; !strings.Contains(q.Args, `"zzbrandtwo"`) {
		t.Fatalf("the pattern form binds the name without separators; got %+v", q)
	}
}
