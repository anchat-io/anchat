//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The aliased conditions are the one text (AcceptedMemberSQL) on another row.
func TestAcceptedMember_theAliasedFormsAreTheOneTextOnAnotherRow(t *testing.T) {
	for alias, got := range map[string]string{"a": AcceptedMemberAsASQL, "o": AcceptedMemberAsOSQL} {
		want := strings.Replace(AcceptedMemberSQL, "acceptance_status", alias+".acceptance_status", 1)
		if got != want {
			t.Fatalf("alias %s: %q, want %q", alias, got, want)
		}
	}
}
