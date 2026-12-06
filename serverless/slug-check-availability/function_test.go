//go:build !wasip1

// slug.check-availability answers whether a slug is free — and when it could
// not read that, says so.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestCheck_b11_aReadThatFailedIsRetryableNeverAvailable(t *testing.T) {
	out := runCheck(t, "a-group", ``)

	// MUTATION: the read's failure ignored — the form offers a slug it never checked.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"available"`) {
		t.Fatalf("could-not-read is not 'available'; got %s", out)
	}
}

func TestCheck_aTakenSlugIsNotAvailableAndAFreeOneIs(t *testing.T) {
	if out := runCheck(t, "a-group", `[{"conversation_id":"conv-9"}]`); !strings.Contains(out, `"status":"taken"`) ||
		!strings.Contains(out, `"available":false`) {
		t.Fatalf("a taken slug; got %s", out)
	}
	if out := runCheck(t, "a-group", `[]`, oh.NameFreeRows); !strings.Contains(out, `"status":"available"`) ||
		!strings.Contains(out, `"available":true`) {
		t.Fatalf("a free slug; got %s", out)
	}
}

// The reservation is judged as the claim judges it.
func TestCheck_aReservedSlugReadsReserved_andAGrantedOneGranted(t *testing.T) {
	// MUTATION: the hold ignored — the form offers a slug the operator holds.
	if out := runCheck(t, "a-group", `[]`, oh.NameHeldRows); !strings.Contains(out, `"status":"reserved"`) ||
		!strings.Contains(out, `"available":false`) {
		t.Fatalf("a held slug is reserved; got %s", out)
	}
	// No list in the code: a slug nobody holds is available, whatever it is.
	if out := runCheck(t, "reservedname", `[]`, oh.NameFreeRows); !strings.Contains(out, `"status":"available"`) {
		t.Fatalf("a slug nobody holds is free; got %s", out)
	}
	// MUTATION: a grant ignored — the granted account cannot take its own slug.
	if out := runCheck(t, "held-slug", `[]`, oh.NameGrantedRows); !strings.Contains(out, `"status":"granted"`) ||
		!strings.Contains(out, `"available":true`) {
		t.Fatalf("a granted slug may be taken; got %s", out)
	}
	q := oh.Host.Queries[len(oh.Host.Queries)-1]
	if !strings.Contains(q.Query, "FROM reserved_name_grants") || !strings.Contains(q.Args, `"held-slug","slug","user-1","user-1"]`) {
		t.Fatalf("the grant is the caller's account's, for a slug; got %+v", q)
	}
	// MUTATION: the reservation's failed read answered as available.
	if out := runCheck(t, "a-group", `[]`, ``); !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"available"`) {
		t.Fatalf("could-not-read is not 'available'; got %s", out)
	}
}

func runCheck(t *testing.T, slug, read string, more ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = append([]string{`[{"user_id":"user-1"}]`, read}, more...)
	return oh.RunMain(t, main, `{"slug":"`+slug+`"}`)
}
