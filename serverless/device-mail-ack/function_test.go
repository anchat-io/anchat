//go:build !wasip1

// A device clears its own mail and nobody else's.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func script() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-b"
	oh.Host.QueryResults = []string{`[{"user_id":"user-b","is_active":1}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestAck_deletesTheCallersDeviceMailOnly(t *testing.T) {
	script()
	out := oh.RunMain(t, main, `{"device_id":"pixel-b","mail_ids":["m-1","m-2"]}`)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("acked; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM device_mail")
	sql := oh.SQLOf(ops, "DELETE FROM device_mail")
	args := oh.ArgsOf(ops, "DELETE FROM device_mail")
	// MUTATION: unscoped — one device clears another's mailbox.
	if !strings.Contains(sql, "recipient_user_id = ? AND recipient_device_id = ?") || !strings.HasPrefix(args, "[[user-b pixel-b") {
		t.Fatalf("scoped to this account's device; got %s %s", sql, args)
	}
}

func TestAck_boundsOneCall(t *testing.T) {
	script()
	ids := make([]string, maxIDs+1)
	for i := range ids {
		ids[i] = `"m"`
	}
	out := oh.RunMain(t, main, `{"device_id":"pixel-b","mail_ids":[`+strings.Join(ids, ",")+`]}`)
	if !strings.Contains(out, "too many mail ids") {
		t.Fatalf("refused; got %s", out)
	}
}
