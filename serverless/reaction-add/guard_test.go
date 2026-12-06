//go:build !wasip1

// A reaction is an accepted member's, judged in its commit; its emoji is bounded
// plaintext and its time a client stamp of one shape. The guard's
// SQL is executed in tests/specs/reaction-add-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: the guard without the membership — a member removed after the
// early read reacts anyway (fails on the old code).
func TestReactionAdd_theCommitJudgesTheMembership(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)

	oh.RunMain(t, main, react)

	ops := oh.CommitWith(t, "INSERT INTO message_reactions")
	if !oh.HoldsCond(ops, oh.MemberStands("c-1", "user-1")) {
		t.Fatalf("the commit's guard judges the reactor's membership; ops were %v", ops)
	}
	// MUTATION: a person's block read back (the server holds none).
	if strings.Contains(oh.GuardOf(ops), "user_blocks") {
		t.Fatalf("no person's block is judged; got %s", oh.GuardOf(ops))
	}
}

func TestReactionAdd_anUnboundedEmojiIsRefused(t *testing.T) {
	for _, emoji := range []string{strings.Repeat("A", oh.MaxReactionEmojiBytes+1), strings.Repeat("👍", 17)} {
		script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)
		body := strings.Replace(react, "👍", emoji, 1)
		// MUTATION: no bound — any text rides every member's events (old code).
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%q: refused for good, nothing written; got %s", emoji, out)
		}
	}
	// The longest emoji a person picks still fits: a family with skin tones.
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)
	family := "👨🏻‍👩🏻‍👧🏻‍👦🏻"
	if out := oh.RunMain(t, main, strings.Replace(react, "👍", family, 1)); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a family emoji is a reaction; got %s", out)
	}
}

func TestReactionAdd_aCreatedAtNotAsTheClientStampsItIsRefused(t *testing.T) {
	for _, at := range []string{"9999-12-31T00:00:00.000Z", "yesterday", "2026-10-23T10:00:00Z"} {
		script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)
		body := strings.Replace(react, "2026-10-23T10:00:00.000Z", at, 1)
		// MUTATION: created_at stored as sent (old code).
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%q: refused for good, nothing written; got %s", at, out)
		}
	}
}
