//go:build !wasip1

// The deletion's time, on every row and every copy, is a
// client stamp of one shape.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: deleted_at stored and sent as given (old code).
func TestBulkDelete_aDeletedAtNotAsTheClientStampsItIsRefused(t *testing.T) {
	for _, at := range []string{"9999-12-31T00:00:00.000Z", "now"} {
		deletes()
		body := strings.Replace(bulk, "2026-10-20T12:00:00.000Z", at, 1)
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%q: refused for good; got %s", at, out)
		}
		wroteNothing(t)
	}
}
