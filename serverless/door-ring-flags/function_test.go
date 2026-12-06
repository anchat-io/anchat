//go:build !wasip1

// door.ring-flags: the caller's own doors only, both
// sides in one commit, on the door-flag budget the presence flags spend.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var a, b = strings.Repeat("a", 32), strings.Repeat("b", 32)

func TestRingFlags_theCallersOwnDoorsBothSidesInOneCommit(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`,
		`{"committed":true,"results":[{"rows_affected":1},{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"ring":["`+a+`"],"silence":["`+b+`"]}`)
	if out != `{"ok":true,"result":{}}` {
		t.Fatalf("answer: %s", out)
	}
	ops := oh.CommitWith(t, "SET rings = ?")
	// MUTATION: the user filter dropped — an account silences another's doors.
	if len(ops) != 2 || !strings.Contains(ops[0].SQL, "user_id = ?") ||
		oh.ArgsOf(ops, "SET rings = ?") != `[[1 user-1 1 ["`+a+`"]] [0 user-1 0 ["`+b+`"]]]` {
		t.Fatalf("own doors, rung then silenced: %v", ops)
	}
	// MUTATION: a budget of its own — the shared door-flag budget is the bound.
	budget := oh.CommitWith(t, "INSERT INTO user_lookups")
	if !strings.Contains(oh.ArgsOf(budget, "INSERT INTO user_lookups"), oh.DoorFlagsBudgetKey("user-1")) {
		t.Fatalf("charged to the door-flag budget: %v", budget)
	}
}

func TestRingFlags_shapes(t *testing.T) {
	many := make([]string, 129)
	for i := range many {
		many[i] = `"` + strings.Repeat("c", 30) + string(rune('a'+i/16)) + string("0123456789abcdef"[i%16]) + `"`
	}
	for _, body := range []string{`{}`, `{"ring":["x"]}`, `{"ring":["` + a + `"],"silence":["` + a + `"]}`,
		`{"silence":["` + a + `","` + a + `"]}`, `{"silence":[` + strings.Join(many, ",") + `]}`} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"door_ids"`) || oh.Wrote() {
			t.Fatalf("%s: %s", body, out)
		}
	}
}

func TestRingFlags_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-ring-flags-ops.json", []oh.OpsVectorEntry{{Name: "set flag", Kind: "exec", SQL: setRingsSQL}})
}
