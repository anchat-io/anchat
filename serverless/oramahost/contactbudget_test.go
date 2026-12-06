//go:build !wasip1

package oramahost

import (
	"strconv"
	"strings"
	"testing"
)

// Each contact write spends its own budget, under a key of its
// own in the lookups' table — never another budget's slot, never the lookup's.
func TestContactBudgets_eachSpendsItsOwnKeyAndLimits(t *testing.T) {
	for _, c := range []struct {
		spend      func(string) bool
		key        string
		hour, day  int
		reasonName string
	}{
		{AckGroupInviteBudgetSpent, "group-invite:u1", GroupInvitesPerHour, groupInvitesPerDay, ReasonGroupInviteBudget},
		{AckJoinRequestBudgetSpent, "join-request:u1", JoinRequestsPerHour, joinRequestsPerDay, ReasonJoinRequestBudget},
	} {
		ResetHost()
		Host.TxResults = []string{TxAuto}
		allowed := false
		RunMain(t, func() { allowed = c.spend("u1") }, "")
		if !allowed {
			t.Fatalf("%s: a spend under the limit goes on", c.key)
		}
		tx := strings.Join(Host.TxOps, "")
		if !strings.Contains(tx, `"`+c.key+`"`) || !strings.Contains(tx, ","+strconv.Itoa(c.hour)+",") ||
			!strings.Contains(tx, ","+strconv.Itoa(c.day)+"]") {
			t.Fatalf("%s: spent under its key with its limits; got %s", c.key, tx)
		}

		ResetHost()
		Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`}
		Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"hour_limit":1}]}]}`}
		out := RunMain(t, func() { allowed = c.spend("u1") }, "")
		if allowed {
			t.Fatalf("%s: over the limit stops", c.key)
		}
		if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, c.reasonName) {
			t.Fatalf("%s: answered RATE_LIMITED by its own name; got %s", c.key, out)
		}
	}
	g, j := ContactBudgetRowKeys("u1")
	if g != "group-invite:u1" || j != "join-request:u1" {
		t.Fatalf("the vanish deletes the keys the spends write: %s %s", g, j)
	}
}
