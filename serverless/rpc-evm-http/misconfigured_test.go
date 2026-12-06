//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestEvmHTTP_noAlchemyKeyIsTheNamespaceNotConfigured_andChargesNothing(t *testing.T) {
	caller("PREMIUM")
	delete(oh.Host.Secrets, "ALCHEMY_API_KEY")
	r := answer(t, body("ethereum"))
	if r.Status != oh.MisconfiguredStatus || len(oh.Host.TxOps) != 0 || !strings.Contains(r.Body, `"code":"NAMESPACE_MISCONFIGURED"`) ||
		!strings.Contains(r.Body, `"reason":"alchemy_api_key_missing"`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("got %d %s, calls %v, charged %v", r.Status, r.Body, oh.Host.HTTPCalls, oh.Host.TxOps)
	}
}
