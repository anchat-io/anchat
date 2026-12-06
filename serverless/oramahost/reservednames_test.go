//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// RESERVED NAMES AND THE OPERATOR'S WRITE.

func row(held, takedown, patterned, granted, standing int) string {
	b, _ := json.Marshal([]map[string]int{{"held": held, "takedown": takedown, "patterned": patterned, "granted": granted, "standing": standing}})
	return string(b)
}

func TestNameReservation_holdsPatternsOneTimeAndStandingGrants(t *testing.T) {
	claim := NameClaim{Name: "zz_brand-two", Key: "zz_brand-two", Kind: NameKindUsername, UserID: "user-1"}
	cases := []struct {
		why  string
		rows string
		want Reservation
	}{
		// No list in the code: a name nobody holds and no pattern matches is free.
		{"free", row(0, 0, 0, 0, 0), NameFree},
		// MUTATION: the hold ignored.
		{"held", row(1, 0, 0, 0, 0), NameReserved},
		// MUTATION: the patterns ignored — zz_brand-two taken past a pattern zzbrand.
		{"a pattern matches", row(0, 0, 1, 0, 0), NameReserved},
		// A one-time grant of the exact name overrides a pattern, and a takedown's hold.
		{"granted past a pattern", row(0, 0, 1, 1, 0), NameGranted},
		{"granted past a takedown", row(1, 1, 0, 1, 0), NameGranted},
		// A standing grant covers a hold and a pattern ...
		{"standing over a hold", row(1, 0, 0, 0, 1), NameGranted},
		{"standing over a pattern", row(0, 0, 1, 0, 1), NameGranted},
		// ... but never a takedown's held slug (MUTATION: --all frees it).
		{"standing over a takedown", row(1, 1, 0, 0, 1), NameReserved},
		// A standing grant of a free name changes nothing.
		{"standing, free", row(0, 0, 0, 0, 1), NameFree},
	}
	for _, c := range cases {
		ResetHost()
		Host.QueryResults = []string{c.rows}
		got, ok := NameReservation(claim)
		if !ok || got != c.want {
			t.Fatalf("%s: want %v, got %v (ok %v)", c.why, c.want, got, ok)
		}
	}
	// The read binds the name for the holds, its pattern form (no _ or -) for
	// the patterns, the grant's key and kind and the caller's ACCOUNT twice.
	if q := Host.Queries[0]; q.Args != `["zz_brand-two","zz_brand-two","zzbrandtwo","zz_brand-two","username","user-1","user-1"]` ||
		!strings.Contains(q.Query, "instr(?, pattern) > 0") || !strings.Contains(q.Query, "FROM reserved_name_operators WHERE user_id = ?") {
		t.Fatalf("the reservation read; got %+v", q)
	}
	// MUTATION: a failed read answered free.
	ResetHost()
	Host.QueryResults = []string{``}
	if _, ok := NameReservation(claim); ok {
		t.Fatal("a failed read is said, never free")
	}
}

func TestPatternForm_andIsPattern(t *testing.T) {
	for in, want := range map[string]string{"zzbrand": "zzbrand", "zz_brand": "zzbrand", "zz-brand": "zzbrand", "zzbrand_support2": "zzbrandsupport2"} {
		if got := PatternForm(in); got != want {
			t.Fatalf("%q: want %q, got %q", in, want, got)
		}
	}
	for p, want := range map[string]bool{"zzbrand": true, "abc": true, "ab": false, "zz_brand": false, "ZZBRAND": false, strings.Repeat("a", 21): false, strings.Repeat("a", 20): true} {
		if IsPattern(p) != want {
			t.Fatalf("%q: want %v", p, want)
		}
	}
}

func TestNameClaimOps_refusesInTheCommitAndConsumesTheGrant(t *testing.T) {
	where := Cond{"EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)", []interface{}{"k"}}
	ops := NameClaimOps(NameClaim{Name: "zz_brand", Key: "tag-of-it", Kind: NameKindUsername, UserID: "user-1"}, where)
	if len(ops) != 2 {
		t.Fatalf("two statements, got %d", len(ops))
	}
	refuse := ops[0].SQL
	// MUTATION: a reason held_names accepts — the refusal would WRITE a hold.
	if !strings.Contains(refuse, "INSERT INTO held_names") || !strings.Contains(refuse, "'refused'") {
		t.Fatalf("the refusal inserts a row held_names refuses: %s", refuse)
	}
	for _, frag := range []string{"FROM reserved_name_grants", "user_id = ?", "expires_at > (unixepoch('now') * 1000)",
		"FROM held_patterns WHERE instr(?, pattern) > 0", "FROM reserved_name_operators", "reason = 'takedown'", where.SQL} {
		if !strings.Contains(refuse, frag) {
			t.Fatalf("the refusal judges %q in the commit: %s", frag, refuse)
		}
	}
	args, _ := json.Marshal(ops[0].Args)
	if string(args) != `["zz_brand","k","tag-of-it","username","user-1","zz_brand","zzbrand","user-1","zz_brand"]` {
		t.Fatalf("the refusal's args; got %s", args)
	}
	consume, _ := json.Marshal(ops[1].Args)
	// MUTATION: the standing grant consumed — the operator's account loses it at its first claim.
	if !strings.HasPrefix(ops[1].SQL, "DELETE FROM reserved_name_grants") || strings.Contains(ops[1].SQL, "reserved_name_operators") ||
		string(consume) != `["tag-of-it","username","user-1","k"]` {
		t.Fatalf("only the one-time grant is consumed, held to the write; got %s %s", ops[1].SQL, consume)
	}
}

func TestIsCanonicalName_perKind(t *testing.T) {
	for _, c := range []struct {
		name, kind string
		want       bool
	}{
		{"maria_v", NameKindUsername, true},
		{"Maria_V", NameKindUsername, false},
		{"a-b", NameKindUsername, false},
		{"1abc", NameKindUsername, false},
		{"my-group", NameKindSlug, true},
		{"My-Group", NameKindSlug, false},
		{"my_group", NameKindSlug, false},
		{"ab", NameKindSlug, false},
		{"maria", "other", false},
	} {
		if got := IsCanonicalName(c.name, c.kind); got != c.want {
			t.Fatalf("%q as %s: want %v", c.name, c.kind, c.want)
		}
	}
	if GrantHoursProblem(0) == "" || GrantHoursProblem(73) == "" || GrantHoursProblem(72) != "" || GrantHoursProblem(1) != "" {
		t.Fatal("a grant lives 1 to 72 hours")
	}
}

// No wallet and no reserved word is written in the code: an open-source repo would hand every fork our admins
// and our list.
func TestNoAdminWalletInTheCode(t *testing.T) {
	files, err := filepath.Glob("../*/*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(src), "IsAdminWallet") || strings.Contains(string(src), "adminWallets") ||
			strings.Contains(string(src), "reservedSlugs") || strings.Contains(string(src), "IsReservedSlug") {
			if !strings.HasSuffix(f, "reservednames_test.go") {
				t.Errorf("%s names an admin wallet check", f)
			}
		}
	}
}

func TestOperatorWrite_recordKeyIsNoAccountsAndAClientWriteNeedsACaller(t *testing.T) {
	// MUTATION: the operator's key spelled as an account's — an account whose
	// id were "operator" (or empty) would share its records.
	for _, caller := range []string{"operator", "x", "group.takedown"} {
		if OperatorRecordKey("group.takedown", "k") == RecordKey("group.takedown", caller, "k") {
			t.Fatalf("the operator's record key equals %q's", caller)
		}
	}
	ResetHost()
	out := captureAck(t, func() { BeginWrite("group.takedown", "", "k", map[string]string{}) })
	if !strings.Contains(out, "write has no caller") {
		t.Fatalf("a client write with no caller stays a programmer error; got %s", out)
	}
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w, done := BeginOperatorWrite("group.takedown", "k", map[string]string{"a": "b"})
	if done || w.Key() != OperatorRecordKey("group.takedown", "k") {
		t.Fatalf("an operator write opens under the operator's key; done %v key %s", done, w.Key())
	}
}

var beginOperatorRe = regexp.MustCompile(`\boh\.BeginOperatorWrite\(`)

// The operator form is for `internal: true` functions only: a function a client
// can reach would let the client make the operator's write.
func TestOperatorWrite_onlyInInternalFunctions(t *testing.T) {
	files, err := filepath.Glob("../*/*.go")
	if err != nil {
		t.Fatal(err)
	}
	users := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") || filepath.Base(filepath.Dir(f)) == "oramahost" {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if !beginOperatorRe.Match(src) {
			continue
		}
		users++
		yaml, err := os.ReadFile(filepath.Join(filepath.Dir(f), "function.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		// MUTATION: group-takedown-admin made public or callable by the router.
		if !internalRe.Match(yaml) || regexp.MustCompile(`(?m)^public:\s*true`).Match(yaml) ||
			regexp.MustCompile(`(?m)^invocable_by:`).Match(yaml) {
			t.Errorf("%s makes an operator write but is not internal: true", f)
		}
	}
	if users == 0 {
		t.Fatal("no function makes an operator write: the scan reads nothing")
	}
}

func TestWithoutControl_takesOutWhatANoticeRefuses(t *testing.T) {
	in := "Bad\x00\x07\nName\u0085\x1b[31m\xffok"
	got := WithoutControl(in)
	if got != "BadName[31mok" {
		t.Fatalf("got %q", got)
	}
	n := SystemNotice{ID: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c", Title: "t", Body: "AnChat removed “" + got + "”.",
		Audience: "takedown", CreatedAt: 1, ExpiresAt: 2}
	if p := SystemNoticeProblem(n); p != "" {
		t.Fatalf("a stripped name makes a notice the check takes: %s", p)
	}
}

func TestSystemNoticePublishWhereOps_ownsItsCopiesUnderTheWritesKeyAndHoldsToIt(t *testing.T) {
	where := Cond{"EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)", []interface{}{"write-key"}}
	n := SystemNotice{ID: "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c", Title: "t", Body: "b", Audience: "takedown", CreatedAt: 1, ExpiresAt: 2}
	ops := SystemNoticePublishWhereOps(n, Cond{"SELECT user_id FROM conversation_participants WHERE conversation_id = ?", []interface{}{"c1"}}, "write-key", where)
	for _, op := range ops {
		// MUTATION: a statement not held to the write — a refused takedown publishes.
		if !strings.Contains(op.SQL, where.SQL) {
			t.Fatalf("every statement is held to the write: %s", op.SQL)
		}
		// MUTATION: the owed events appended here too — twice with the commit's.
		if strings.Contains(op.SQL, "INSERT INTO events") {
			t.Fatalf("the owed events are the commit's to append: %s", op.SQL)
		}
	}
	owed := ops[len(ops)-1]
	args, _ := json.Marshal(owed.Args)
	// MUTATION: the copies owed under the notice's own change key — Commit's drain never sends them.
	if !strings.Contains(owed.SQL, "INSERT INTO fanout_owed") || !strings.HasPrefix(string(args), `["write-key"`) ||
		strings.Contains(string(args), SystemNoticeChangeKey(SystemNoticePublished, n.ID)) {
		t.Fatalf("the copies are owed under the write's key; got %s %s", owed.SQL, args)
	}
}
