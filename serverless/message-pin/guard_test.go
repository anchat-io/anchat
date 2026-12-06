//go:build !wasip1

// The right to pin is judged in the commit — an admin's role in the
// governing conversation (a DM's pin is a deposit) —
// and the pin's time is a client stamp of one shape. Executed in
// tests/specs/message-pin-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: the guard without the admin role — an admin demoted after the
// early read pins and rings the group anyway (old code).
func TestPin_inAGroupTheCommitJudgesTheAdminRole(t *testing.T) {
	script(group, admin, stands, oh.TxAuto)

	oh.RunMain(t, main, pin)

	if ops := oh.CommitWith(t, "INSERT INTO message_pins"); !oh.HoldsCond(ops, oh.AdminStands("c-1", "user-1")) {
		t.Fatalf("the guard judges the pinner's admin role; ops were %v", ops)
	}
}

// MUTATION: pinned_at stored and announced as given (old code).
func TestPin_aPinnedAtNotAsTheClientStampsItIsRefused(t *testing.T) {
	for _, at := range []string{"9999-12-31T00:00:00.000Z", "soon"} {
		script(group, admin, stands, oh.TxAuto)
		body := strings.Replace(pin, "2026-10-23T10:00:00.000Z", at, 1)
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%q: refused for good, nothing written; got %s", at, out)
		}
	}
}
