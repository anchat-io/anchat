//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSweep_noHeliusKeyWithCollectionsIsTheNamespaceNotConfigured(t *testing.T) {
	setup(bothCollections())
	delete(oh.Host.Secrets, "HELIUS_API_KEY")
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"helius_api_key_missing"`) ||
		len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("got %s, calls %v", out, oh.Host.HTTPCalls)
	}
}
