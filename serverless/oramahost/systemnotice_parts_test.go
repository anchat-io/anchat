package oramahost

import (
	"strings"
	"testing"
)

// A suspension's lift withdraws one notice and publishes another to the same account under
// one change key: their owed copies must carry different parts, or the
// second breaks fanout_owed's key and the lift never commits.
func TestSystemNotice_withdrawAndPublishOweDistinctParts(t *testing.T) {
	n := SystemNotice{ID: "11111111-1111-4111-8111-111111111111", Title: "t", Body: "b", Audience: "a", CreatedAt: 1, ExpiresAt: 2}
	parts := func(ops []DBOp) []string {
		var out []string
		for _, op := range ops {
			if !strings.Contains(op.SQL, "INSERT INTO fanout_owed") {
				continue
			}
			for _, a := range op.Args {
				if s, ok := a.(string); ok && strings.HasPrefix(s, "notice-") {
					out = append(out, s)
				}
			}
		}
		return out
	}
	w := parts(SystemNoticeWithdrawWhereOps("22222222-2222-4222-8222-222222222222", 1, "k", Always()))
	p := parts(SystemNoticePublishWhereOps(n, Cond{SQL: `SELECT 'u' AS user_id`}, "k", Always()))
	// MUTATION: both on part "" — the lift's write breaks the owed table's key.
	if len(w) == 0 || len(p) == 0 || w[0] == p[0] {
		t.Fatalf("distinct parts; withdraw %v, publish %v", w, p)
	}
	if !(w[0] < p[0]) {
		t.Fatalf("the withdrawal sorts first: %v < %v", w[0], p[0])
	}
}
