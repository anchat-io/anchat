//go:build !wasip1

// username.check is the signup screen's availability probe, answered from the
// keyed tag: the same rule and the same reserved list
// as user.create, a failed read is an error and never "available".
package main

import (
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

func check(t *testing.T, name string, rows string, more ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.QueryResults = append([]string{rows}, more...)
	return oh.RunMain(t, main, `{"username":"`+name+`"}`)
}

func TestCheck_aNameIsAvailableUnlessItsTagIsHeld(t *testing.T) {
	if out := check(t, "Maria_V", `[]`, oh.NameFreeRows); !strings.Contains(out, `"status":"available"`) ||
		!strings.Contains(out, `"available":true`) {
		t.Fatalf("free: %s", out)
	}
	q := oh.Host.Queries[0]
	want, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "maria_v")
	// MUTATION: LOWER(username) back — the column no longer exists, and a name's case would matter.
	if !strings.Contains(q.Query, "username_tag = ?") || !strings.Contains(q.Args, want) {
		t.Fatalf("the tag of the lower-cased name; got %+v", q)
	}
	if out := check(t, "Maria_V", `[{"c":1}]`); !strings.Contains(out, `"status":"taken"`) ||
		!strings.Contains(out, `"available":false`) {
		t.Fatalf("held: %s", out)
	}
}

func TestCheck_aHeldNameReadsReservedAndAnInvalidOneIsRefused(t *testing.T) {
	// No list in the code: a name nobody holds is available, whatever it is.
	if out := check(t, "reservedname", `[]`, oh.NameFreeRows); !strings.Contains(out, `"status":"available"`) {
		t.Fatalf("a name nobody holds is free: %s", out)
	}
	for _, name := range []string{"reservedname", "ReservedName"} {
		// MUTATION: the hold ignored — the screen lets a user type a name create then refuses.
		if out := check(t, name, `[]`, oh.NameHeldRows); !strings.Contains(out, `"status":"reserved"`) ||
			!strings.Contains(out, `"available":false`) {
			t.Fatalf("%q is reserved: %s", name, out)
		}
		if q := oh.Host.Queries[1]; !strings.HasPrefix(q.Args, `["reservedname",`) {
			t.Fatalf("the hold is read for the normalised name: %+v", q)
		}
	}
	for _, name := range []string{"1abc", "a-b", strings.Repeat("a", 33)} {
		if out := check(t, name, `[]`); !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%q: refused before anything is read: %s", name, out)
		}
	}
}

func TestCheck_aFailedReadIsNotAvailable(t *testing.T) {
	out := check(t, "maria_v", ``)
	// MUTATION: the read's result ignored — a failure reads as a free name.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"available":true`) {
		t.Fatalf("an error, not an answer: %s", out)
	}
}

func TestCheck_aNamespaceWithoutThePepperSaysSo(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, `{"username":"maria_v"}`)
	if !strings.Contains(out, "username_pepper_missing") || strings.Contains(out, `"available"`) || len(oh.Host.Queries) != 0 {
		t.Fatalf("no pepper: %s", out)
	}
}

// Caller-blind but for a grant's holder. A grant is an ACCOUNT's: a
// signed-in caller's account is read, and only its own grant answers granted;
// an anonymous caller binds no account, which no grant holds.
func TestCheck_grantedOnlyToAVerifiedCallerWhoseAccountHoldsTheGrant(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-of-the-holder"
	oh.Host.QueryResults = []string{`[]`, `[{"user_id":"user-7","is_active":1}]`, oh.NameGrantedRows}
	out := oh.RunMain(t, main, `{"username":"ReservedName"}`)
	if !strings.Contains(out, `"status":"granted"`) || !strings.Contains(out, `"available":true`) {
		t.Fatalf("a live grant to the caller's account lets it take the name: %s", out)
	}
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "reservedname")
	// MUTATION: the grant looked up by name, by wallet, or for any account.
	if q := oh.Host.Queries[2]; !strings.Contains(q.Query, "FROM reserved_name_grants") ||
		!strings.Contains(q.Args, `"`+tag+`","username","user-7","user-7"]`) || strings.Contains(q.Args, "wallet") {
		t.Fatalf("the grant is found by the tag and the caller's account: %+v", q)
	}
	// Anonymous: no account read, the bound account empty.
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.QueryResults = []string{`[]`, oh.NameHeldRows}
	if out := oh.RunMain(t, main, `{"username":"reservedname"}`); !strings.Contains(out, `"status":"reserved"`) {
		t.Fatalf("an anonymous caller is told reserved: %s", out)
	}
	if len(oh.Host.Queries) != 2 || !strings.HasSuffix(oh.Host.Queries[1].Args, `"username","",""]`) {
		t.Fatalf("an anonymous caller binds no account: %+v", oh.Host.Queries)
	}
	// The caller's account unreadable: said, never answered.
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-of-the-holder"
	oh.Host.QueryResults = []string{`[]`, ``}
	if out := oh.RunMain(t, main, `{"username":"reservedname"}`); !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"available"`) {
		t.Fatalf("an unreadable caller: %s", out)
	}
}

func TestCheck_aFailedReservationReadIsNotAvailable(t *testing.T) {
	out := check(t, "maria_v", `[]`, ``)
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"available"`) {
		t.Fatalf("an error, not an answer: %s", out)
	}
}
