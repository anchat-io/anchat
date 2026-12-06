//go:build !wasip1

// A removal is a member's, judged in its commit, and its
// emoji, on the event, is bounded like the add's. Executed in
// tests/specs/reaction-remove-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: the guard without the membership (old code).
func TestReactionRemove_theCommitJudgesTheMembership(t *testing.T) {
	script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)

	oh.RunMain(t, main, unreact)

	ops := oh.CommitWith(t, "UPDATE message_reactions")
	if !oh.HoldsCond(ops, oh.MemberStands("c-1", "user-1")) {
		t.Fatalf("the commit's guard judges the remover's membership; ops were %v", ops)
	}
}

// MUTATION: the emoji unbounded on the removal's event (old code).
func TestReactionRemove_anUnboundedEmojiIsRefused(t *testing.T) {
	script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)
	body := strings.Replace(unreact, `"emoji":"👍"`, `"emoji":"`+strings.Repeat("A", oh.MaxReactionEmojiBytes+1)+`"`, 1)
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
		t.Fatalf("refused for good, nothing written; got %s", out)
	}
}
