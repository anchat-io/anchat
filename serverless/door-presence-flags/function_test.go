//go:build !wasip1

// door.presence-flags: the caller's own doors only, both
// sides in one commit.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var a, b = strings.Repeat("a", 32), strings.Repeat("b", 32)

func TestFlags_theCallersOwnDoorsBothSidesInOneCommit(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`,
		`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"show":["`+a+`"],"hide":["`+b+`"]}`)
	if out != `{"ok":true,"result":{"hidden":1,"shown":1}}` {
		t.Fatalf("counts: %s", out)
	}
	ops := oh.CommitWith(t, "SET shows_presence = ?")
	// MUTATION: the user filter dropped — an account hides another's presence.
	if len(ops) != 2 || !strings.Contains(ops[0].SQL, "user_id = ?") ||
		oh.ArgsOf(ops, "SET shows_presence") != `[[1 user-1 1 ["`+a+`"]] [0 user-1 0 ["`+b+`"]]]` {
		t.Fatalf("own doors, shown then hidden: %v", ops)
	}
}

func TestFlags_shapes(t *testing.T) {
	for _, body := range []string{`{}`, `{"show":["x"]}`, `{"show":["` + a + `"],"hide":["` + a + `"]}`} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"door_ids"`) || oh.Wrote() {
			t.Fatalf("%s: %s", body, out)
		}
	}
}

func TestFlags_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-presence-flags-ops.json", []oh.OpsVectorEntry{{Name: "set flag", Kind: "exec", SQL: setPresenceSQL}})
}
