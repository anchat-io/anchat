//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRpcSolana_noHeliusKeyIsTheNamespaceNotConfigured_andChargesNothing(t *testing.T) {
	finished()
	delete(oh.Host.Secrets, "HELIUS_API_KEY")
	out := oh.RunMain(t, main, getBalanceQ)
	// MUTATION: SERVER_ERROR "not configured" — an optional feature read as a fault.
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"helius_api_key_missing"`) ||
		!strings.Contains(out, `"retryable":true`) || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("got %s, calls %v", out, oh.Host.HTTPCalls)
	}
}
