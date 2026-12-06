//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRpcEvm_noAlchemyKeyIsTheNamespaceNotConfigured_andChargesNothing_onEveryEndpoint(t *testing.T) {
	for _, body := range []string{
		req("ethereum"),
		`{"chain":"base","endpoint":"tokensByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
		`{"chain":"base","endpoint":"nftsByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
	} {
		caller("PREMIUM")
		delete(oh.Host.Secrets, "ALCHEMY_API_KEY")
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"alchemy_api_key_missing"`) ||
			!strings.Contains(out, `"retryable":true`) || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: got %s, calls %v", body, out, oh.Host.HTTPCalls)
		}
	}
}
