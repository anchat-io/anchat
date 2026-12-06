//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// group-index-prune's main reads its request first and answers by the index
// key's signature alone (rules: oramahost glog_handlers_test.go TestGlogIndexPrune).
func TestIndexPrune_wiring(t *testing.T) {
	oh.ResetHost()
	if out := oh.RunMain(t, main, "not json"); !strings.Contains(out, `"code":"VALIDATION_FAILED"`) {
		t.Fatalf("not JSON: %s", out)
	}
	oh.ResetHost()
	oh.Host.ClockMs = 1794744000000
	body := `{"index_id":"` + strings.Repeat("ab", 32) + `","entry_ids":["` + strings.Repeat("cd", 32) + `"],"minute":1,"counter":0,"sig":"` +
		strings.Repeat("A", 86) + `=="}`
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"code":"GLOG_CLOCK"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a stale minute is refused before anything is read: %s", out)
	}
}
