//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// group-index-put asks for a finished caller before anything else, after
// reading its request (rules: oramahost glog_handlers_test.go TestGlogIndexPut).
func TestIndexPut_aFinishedAccountOnly(t *testing.T) {
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"index_id":"x"}`); !strings.Contains(out, `"code":"AUTH_REQUIRED"`) {
		t.Fatalf("no session: %s", out)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":0}]`}
	if out := oh.RunMain(t, main, `{"index_id":"x"}`); !strings.Contains(out, `"code":"ACCOUNT_UNFINISHED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an unfinished account: %s", out)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	if out := oh.RunMain(t, main, `{"index_id":"x","entry":"eA=="}`); !strings.Contains(out, `"reason":"index_id"`) {
		t.Fatalf("a finished account's malformed put: %s", out)
	}
}
