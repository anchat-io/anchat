//go:build !wasip1

// Who an edit or a delete is told to: every accepted, current member of the
// public group — and no one else (took the join floor off the server).
package oramahost

import (
	"strings"
	"testing"
)

func TestAcceptedMembersSQL_namesTheMembersAndNoFloor(t *testing.T) {
	for _, must := range []string{
		// MUTATION: departed members still fed.
		"left_at IS NULL",
		// MUTATION: an invitee who has not accepted fed the group.
		"acceptance_status = 'ACCEPTED' OR acceptance_status IS NULL",
		// MUTATION: no conversation filter - every member of the namespace fed.
		"conversation_id = ?",
	} {
		if !strings.Contains(acceptedMembersSQL, must) {
			t.Fatalf("the read must hold %q; it is %s", must, acceptedMembersSQL)
		}
	}
	// MUTATION: the floor back - a private group's rule on a statement that
	// serves only archives.
	for _, gone := range []string{"join_seq", "created_seq", "crypto_model"} {
		if strings.Contains(acceptedMembersSQL, gone) {
			t.Fatalf("the join floor left the server with the private groups: %q", gone)
		}
	}
}

func TestAcceptedMembers_readsTheRowsInOrder(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{`{"results":[{"rows":[{"user_id":"alice"},{"user_id":"bob"}]}]}`}
	got, ok := AcceptedMembers("g1")
	if !ok || len(got) != 2 || got[0] != "alice" || got[1] != "bob" {
		t.Fatalf("members: %v ok=%v", got, ok)
	}
}

func TestAcceptedMembers_aFailedReadIsNotNobody(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{`{"error":"boom"}`}
	// MUTATION: a failure read as an empty audience - the change told to no one.
	if _, ok := AcceptedMembers("g1"); ok {
		t.Fatal("a failed read must say so")
	}
}
