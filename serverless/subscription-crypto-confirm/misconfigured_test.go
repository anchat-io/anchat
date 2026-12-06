//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestConfirm_noHeliusKeyIsTheNamespaceNotConfigured_byTheSecretsName(t *testing.T) {
	confirming("", quote(quotedMs), unused)
	delete(oh.Host.Secrets, "HELIUS_API_KEY")
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"helius_api_key_missing"`) ||
		!strings.Contains(out, `"retryable":true`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("got %s, calls %v", out, oh.Host.HTTPCalls)
	}
}
