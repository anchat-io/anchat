//go:build !wasip1

// mailbox.rings-off: calls off on every mailbox of the
// caller's account, and of no other.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const spent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`

func TestRingsOff_setsEveryMailboxOfTheAccount(t *testing.T) {
	for body, flag := range map[string]string{`{"off":true}`: "1", `{"off":false}`: "0"} {
		oh.CallerOfDevice()
		oh.Host.TxResults = []string{spent, `{"committed":true,"results":[{"rows_affected":2}]}`}
		if out := oh.RunMain(t, main, body); out != `{"ok":true,"result":{}}` {
			t.Fatalf("%s: %s", body, out)
		}
		ops := oh.CommitWith(t, "SET rings_off")
		// MUTATION: the account filter dropped — calls off for every account.
		if len(ops) != 1 || !strings.Contains(ops[0].SQL, "WHERE user_id = ?") ||
			oh.ArgsOf(ops, "SET rings_off") != `[[`+flag+` user-1 `+flag+`]]` {
			t.Fatalf("%s: %v", body, ops)
		}
		budget := oh.CommitWith(t, "INSERT INTO user_lookups")
		if !strings.Contains(oh.ArgsOf(budget, "INSERT INTO user_lookups"), oh.RingsOffBudgetKey("user-1")) {
			t.Fatalf("charged to the account: %v", budget)
		}
	}
}

func TestRingsOff_shapes(t *testing.T) {
	for _, body := range []string{`{}`, `{"off":null}`} {
		oh.CallerOfDevice()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"off"`) || oh.Wrote() {
			t.Fatalf("%s: %s", body, out)
		}
	}
	oh.CallerOfDevice()
	if out := oh.RunMain(t, main, `{"off":"yes"}`); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
		t.Fatalf("not a bool: %s", out)
	}
}

func TestRingsOff_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-rings-off-ops.json", []oh.OpsVectorEntry{{Name: "set rings_off", Kind: "exec", SQL: setRingsOffSQL}})
}
