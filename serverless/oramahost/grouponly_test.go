//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

func refusal(t *testing.T, row string) (bool, string) {
	t.Helper()
	ResetHost()
	Host.QueryResults = []string{row}
	var ok bool
	out := captureAck(t, func() { ok = RefuseNotAGroup("conv-1") })
	if len(Host.Queries) != 1 || Host.Queries[0].Args != `["conv-1"]` {
		t.Fatalf("one read of the conversation; got %v", Host.Queries)
	}
	return ok, out
}

// Only a group's roles are changed by its functions.
func TestRefuseNotAGroup_onlyAGroupGoesOn(t *testing.T) {
	if ok, out := refusal(t, `[{"conversation_type":"GROUP"}]`); !ok || out != "" {
		t.Fatalf("a group goes on; got %v %s", ok, out)
	}
	// MUTATION: the type not asked — a room, whose rows may still say OWNER, is
	// let through.
	for _, typ := range []string{"CHANNEL", "UNKNOWN"} {
		ok, out := refusal(t, `[{"conversation_type":"`+typ+`"}]`)
		if ok || !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "roles_are_a_groups") ||
			!strings.Contains(out, `"retryable":false`) {
			t.Fatalf("%s: refused for good; got %v %s", typ, ok, out)
		}
	}
	if ok, out := refusal(t, `[]`); ok || !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("no conversation is said; got %v %s", ok, out)
	}
	if ok, out := refusal(t, ``); ok || !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a read that failed is retryable, not a refusal; got %v %s", ok, out)
	}
}
