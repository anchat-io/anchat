//go:build !wasip1

// No name grants a tier: a display name is the user's to
// choose, and "AnBuddy" was Premium for anyone who typed it.
package oramahost

import (
	"strings"
	"testing"
)

func TestTier_aNameGrantsNothing(t *testing.T) {
	ResetHost()
	// The users row, then no subscription.
	Host.QueryResults = []string{`{"rows":[{"username":"someone","display_name":"AnBuddy","preferences":""}]}`, `{"rows":[]}`}
	// MUTATION: the name rule back — this user reads PREMIUM.
	if got, err := ResolveTier("user-1"); err != nil || got != "FREE" {
		t.Fatalf("FREE; got %s", got)
	}
	for _, q := range Host.Queries {
		if strings.Contains(q.Query, "display_name") || strings.Contains(q.Query, "username") {
			t.Fatalf("the tier reads no name; read %s", q.Query)
		}
	}

	ResetHost()
	Host.ExecuteResults = nil
	Host.QueryResults = []string{`{"rows":[{"username":"someone","display_name":"AnBuddy","preferences":""}]}`, `{"rows":[]}`}
	if got, ok := ResolveTierStrict("user-1"); !ok || got != "FREE" {
		t.Fatalf("FREE, known; got %s %v", got, ok)
	}

	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"user-1","username":"someone","display_name":"AnBuddy","preferences":""}]`, `[]`}
	if got := ResolveTiersForUsers([]string{"user-1"})["user-1"]; got != "FREE" {
		t.Fatalf("FREE; got %s", got)
	}
}
