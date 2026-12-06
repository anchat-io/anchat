//go:build !wasip1

// The approver reads every stored field of the open requests, under the wire
// names (`commit`, not the column's `commit_value`), nulls where unset.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestList_servesOpenRequestsWithEveryField(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": "Y3JlZA==", "request_sig": "c2ln", "platform": "ios",
		"display_name": "iPhone 15", "commit_value": "Y29tbWl0", "nonce_a": nil, "nonce_d": nil,
		"status": "pending", "created_at": "t", "expires_at_ms": 99,
	}}, []interface{}{}, quotaRow(1, 5))}

	out := oh.RunMain(t, main, `{}`)

	for _, want := range []string{`"requests":[`, `"commit":"Y29tbWl0"`, `"nonce_a":null`, `"credential":"Y3JlZA=="`, `"expires_at_ms":99`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if !strings.Contains(oh.Host.TxOps[0], "AND expires_at_ms") {
		t.Fatalf("only unexpired requests are listed: %s", oh.Host.TxOps[0])
	}
}

// An ended request is named with what it became, for a day, ids and statuses only.
func TestList_namesWhatEndedRequestsBecame(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{
		map[string]interface{}{"device_id": "ios-old", "status": "approved"},
	}, quotaRow(0, nil))}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: pending rows only — an approve that landed reads "expired" on the approver.
	if !strings.Contains(out, `"answered":[{"device_id":"ios-old","status":"approved"}]`) {
		t.Fatalf("the ended requests: %s", out)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "CASE WHEN status = 'pending' THEN 'expired'") {
		t.Fatalf("a pending request past its window is named expired: %v", oh.Host.TxOps)
	}
}

func quotaRow(n int64, oldest interface{}) []interface{} {
	return []interface{}{map[string]interface{}{"n": n, "oldest": oldest}}
}

// The existing device asks whether a join could go through before it
// hands the phrase over — the count over the log device-join-request refuses on, the limit,
// an open request, and when a slot frees once the limit is reached.
func TestList_answersAdmission(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{}, quotaRow(3, 1000))}
	out := oh.RunMain(t, main, `{}`)
	want := `"admission":{"next_slot_at_ms":86401000,"others_open":false,"request_limit":3,"requests_today":3}`
	if !strings.Contains(out, want) {
		t.Fatalf("want %s in %s", want, out)
	}
	ops := strings.Join(oh.Host.TxOps, "\n")
	if !strings.Contains(ops, "COUNT(*) AS n, MIN(requested_at_ms) AS oldest FROM device_join_request_log") ||
		!strings.Contains(ops, `WHERE user_id = ? AND requested_at_ms \u003e ?`) {
		t.Fatalf("the quota is counted over the request log: %v", oh.Host.TxOps)
	}
}

func TestList_admissionUnderTheLimitNamesNoSlotAndAnOpenRequest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "status": "pending", "expires_at_ms": 99,
	}}, []interface{}{}, quotaRow(2, 1000))}
	out := oh.RunMain(t, main, `{}`)
	want := `"admission":{"next_slot_at_ms":null,"others_open":true,"request_limit":3,"requests_today":2}`
	if !strings.Contains(out, want) {
		t.Fatalf("want %s in %s", want, out)
	}
}
