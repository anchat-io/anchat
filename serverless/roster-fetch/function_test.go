//go:build !wasip1

// roster.fetch serves the latest link to any signed-in caller, and no time
// with it: a stored time to the moment
// told anyone when the owner last had a phone in hand.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestFetch_servesTheLinkWithoutAnyTimeToAnotherCaller(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2"}]`,
		`[{"c":1}]`, // KeyAccess: user-2 shares a conversation with user-1
		`[{"roster_version":3,"roster_blob":"{}","account_sig":"a","cosig":"c","created_at":"2026-10-14T09:41:27.512Z"}]`,
		`[{"account_public_key":"k","succession_version":1}]`,
	}

	out := oh.RunMain(t, main, `{"user_id":"user-1"}`)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"roster_version":3`) || !strings.Contains(out, `"cosig":"c"`) {
		t.Fatalf("want the link, got %s", out)
	}
	// MUTATION: serving the row's created_at again puts the moment back.
	if strings.Contains(out, "created_at") || strings.Contains(out, "09:41") {
		t.Fatalf("roster.fetch must serve no time; got %s", out)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM device_rosters") && strings.Contains(q.Query, "created_at") {
			t.Fatalf("the link read must not ask for a time; got %s", q.Query)
		}
	}
	// No join dates and no names, for anyone: `roster.chain` serves them to the owner.
	if strings.Contains(out, "device_joined_at") || strings.Contains(out, "device_names") {
		t.Fatalf("roster.fetch serves no device list fields; got %s", out)
	}
}

// A caller sharing no conversation is refused by name, and
// nothing is read past the gate.
func TestFetch_refusesACallerSharingNoConversation(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2"}]`, `[]`}

	out := oh.RunMain(t, main, `{"user_id":"user-1"}`)

	// MUTATION: without the gate, any signed-in caller watches the roster change.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"no_shared_conversation"`) {
		t.Fatalf("want a named refusal, got %s", out)
	}
	if len(oh.Host.Queries) != 2 {
		t.Fatalf("nothing past the gate; queries %d", len(oh.Host.Queries))
	}
}
