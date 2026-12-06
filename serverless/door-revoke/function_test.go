//go:build !wasip1

// An account closes its own doors, and no one else's.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func caller(units int) {
	oh.CallerOfSessionDevice()
	oh.Host.BatchResults = nil
	oh.Host.TxResults = []string{
		fmt.Sprintf(`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":%d}]}`, units),
		`{"committed":true,"results":[{"rows_affected":1}]}`,
	}
}

var (
	d1 = strings.Repeat("1", 32)
	d2 = strings.Repeat("2", 32)
)

func TestRevoke_closesTheCallersOpenDoorsAmongThoseNamed(t *testing.T) {
	caller(2)
	out := oh.RunMain(t, main, `{"door_ids":["`+d1+`","`+d2+`"]}`)
	if !strings.Contains(out, `"revoked":1`) {
		t.Fatalf("the count closed: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE mailbox_doors")
	// MUTATION: user_id dropped from the statement — any account closes any door.
	if !strings.Contains(ops[0].SQL, "user_id = ?") || ops[0].Args[1] != "user-1" ||
		ops[0].Args[2] != `["`+d1+`","`+d2+`"]` {
		t.Fatalf("the caller's own doors: %v", ops[0])
	}
}

func TestRevoke_refusals(t *testing.T) {
	many := make([]string, 129)
	for i := range many {
		many[i] = `"` + fmt.Sprintf("%032x", i) + `"`
	}
	for name, b := range map[string]string{
		"none":     `{"door_ids":[]}`,
		"too many": `{"door_ids":[` + strings.Join(many, ",") + `]}`,
		"twice":    `{"door_ids":["` + d1 + `","` + d1 + `"]}`,
		"bad id":   `{"door_ids":["XYZ"]}`,
	} {
		caller(1)
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"door_ids"`) || !oh.WroteNothing() {
			t.Fatalf("%s: %s", name, out)
		}
	}
	caller(0)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	if out := oh.RunMain(t, main, `{"door_ids":["`+d1+`"]}`); !strings.Contains(out, `"reason":"door_revoke_budget"`) {
		t.Fatalf("over budget: %s", out)
	}
}

func TestRevoke_vector(t *testing.T) {
	oh.CheckOpsVector(t, "door-revoke-ops.json", []oh.OpsVectorEntry{
		{Name: "revoke doors", Kind: "exec", SQL: revokeDoorsSQL},
	})
}
