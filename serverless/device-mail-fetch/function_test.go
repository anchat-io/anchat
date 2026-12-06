//go:build !wasip1

// A device's own mail, and only its own.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func script(lapsed string, mail string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-b"
	oh.Host.QueryResults = []string{`[{"user_id":"user-b"}]`, mail}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"pixel-b","lapsed":` + lapsed +
		`}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}
}

func TestFetch_servesTheCallersDeviceMailOldestFirst(t *testing.T) {
	script("0", `[{"mail_id":"m-1","sender_user_id":"user-a","sender_device_id":"ios-a","kind":"session.confirm","envelope":"AAAA","created_at":1}]`)
	out := oh.RunMain(t, main, `{"device_id":"pixel-b","limit":1}`)
	if !strings.Contains(out, `"mail_id":"m-1"`) || !strings.Contains(out, `"has_more":false`) {
		t.Fatalf("served; got %s", out)
	}
	q := oh.Host.Queries[len(oh.Host.Queries)-1]
	// MUTATION: the account from the request, or no account at all — another
	// account's device's mail served.
	if !strings.Contains(q.Query, "recipient_user_id = ? AND recipient_device_id = ?") ||
		!strings.HasPrefix(q.Args, `["user-b","pixel-b"`) {
		t.Fatalf("scoped to this account's device; got %s %s", q.Query, q.Args)
	}
	if !strings.Contains(q.Query, "30 * 86400000") || !strings.Contains(q.Query, "ORDER BY created_at, mail_id") {
		t.Fatalf("within the keep, oldest first; got %s", q.Query)
	}
}

func TestFetch_aDeviceThatDoesNotStandIsServedNothing(t *testing.T) {
	script("1", `[]`)
	out := oh.RunMain(t, main, `{"device_id":"pixel-b"}`)
	if !strings.Contains(out, `"ok":false`) || len(oh.Host.Queries) != 1 {
		t.Fatalf("refused before the mail is read; got %s", out)
	}
}
