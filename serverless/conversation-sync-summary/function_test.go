//go:build !wasip1

// The reconcile names a conversation's newest live message, and no floor
// narrows it: the server holds only archives (migration 0212).
package main

import (
	"strings"
	"testing"
)

func TestSummary_namesTheNewestLiveMessageOfAnAcceptedMembersConversation(t *testing.T) {
	for _, must := range []string{
		// MUTATION: a deleted message named as the newest.
		"m.deleted_at IS NULL",
		// MUTATION: an invitee told what a group says.
		"cp.acceptance_status = 'ACCEPTED' OR cp.acceptance_status IS NULL",
		"ORDER BY m.sent_at DESC, m.message_id DESC",
	} {
		if !strings.Contains(summarySQL, must) {
			t.Fatalf("the summary must hold %q; it is %s", must, summarySQL)
		}
	}
	// MUTATION: the join floor back - a private group's rule on archives only.
	for _, gone := range []string{"join_seq", "crypto_model", "created_seq"} {
		if strings.Contains(summarySQL, gone) {
			t.Fatalf("no floor: %q in %s", gone, summarySQL)
		}
	}
}
