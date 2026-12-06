//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// A namespace without a third-party key runs every other feature; the one that
// needs it is told by name (NAMESPACE_MISCONFIGURED, the missing secret).
func TestThirdPartyKeys_aMissingKeyIsNamedNeverEmpty(t *testing.T) {
	ResetHost()
	if k, why := HeliusAPIKey(); k != "" || why != ReasonHeliusAPIKeyMissing {
		t.Fatalf("helius: %q %q", k, why)
	}
	if k, why := AlchemyAPIKey(); k != "" || why != ReasonAlchemyAPIKeyMissing {
		t.Fatalf("alchemy: %q %q", k, why)
	}
	if u, why := SolanaRPCURL(); u != "" || why != ReasonHeliusAPIKeyMissing {
		t.Fatalf("solana rpc: %q %q", u, why)
	}
	Host.Secrets["HELIUS_API_KEY"] = "h"
	Host.Secrets["ALCHEMY_API_KEY"] = "a"
	if k, why := HeliusAPIKey(); k != "h" || why != "" {
		t.Fatalf("helius set: %q %q", k, why)
	}
	if k, why := AlchemyAPIKey(); k != "a" || why != "" {
		t.Fatalf("alchemy set: %q %q", k, why)
	}
	if u, why := SolanaRPCURL(); u != "https://mainnet.helius-rpc.com/?api-key=h" || why != "" {
		t.Fatalf("solana rpc set: %q %q", u, why)
	}
}

func TestThirdPartyKeys_blockstreamNeedsBothCredentials(t *testing.T) {
	for _, c := range []struct {
		id, secret string
		missing    bool
	}{{"", "", true}, {"id", "", true}, {"", "s", true}, {"id", "s", false}} {
		got := BlockstreamCredentialsMissing(func(name string) string {
			if name == "BLOCKSTREAM_CLIENT_ID" {
				return c.id
			}
			return c.secret
		})
		if got != c.missing {
			t.Fatalf("%+v: missing=%v", c, got)
		}
	}
}

func TestThirdPartyKeys_theAnswersNameTheReasonAndAreRetryable(t *testing.T) {
	ResetHost()
	out := RunMain(t, func() { AckMisconfigured(ReasonAlchemyAPIKeyMissing) }, `{}`)
	for _, want := range []string{`"NAMESPACE_MISCONFIGURED"`, `"alchemy_api_key_missing"`, `"retryable":true`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	status, body := RawMisconfigured(ReasonHeliusAPIKeyMissing)
	// MUTATION: a 5xx — a broadcast reads as "outcome unknown"; a 401 — gatewayFetch
	// renews the session and invokes again.
	if status != 403 || !strings.Contains(body, `"code":"NAMESPACE_MISCONFIGURED"`) ||
		!strings.Contains(body, `"reason":"helius_api_key_missing"`) {
		t.Fatalf("got %d %s", status, body)
	}
}
