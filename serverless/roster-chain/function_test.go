//go:build !wasip1

// roster.chain serves the links after a version, and the owner-only fields
// only to the owner.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func script(caller string, batch string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The wallet's account, then — for another account's chain — the shared
	// conversation KeyAccess reads (unused for the owner, who needs none).
	oh.Host.QueryResults = []string{`[{"user_id":"` + caller + `"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{batch}
}

// A caller sharing no conversation with the account is
// refused by name, before anything about the chain is read.
func TestChain_refusesACallerSharingNoConversation(t *testing.T) {
	script("user-2", oh.BatchOf([]interface{}{link}, []interface{}{map[string]interface{}{"v": 2}}, []interface{}{anchor}, clock))
	oh.Host.QueryResults[1] = `[]`
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":0,"limit":50}`)
	// MUTATION: without the gate, any signed-in caller watches the chain change.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"no_shared_conversation"`) {
		t.Fatalf("want a named refusal, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 || strings.Contains(out, "server_now_ms") {
		t.Fatalf("nothing of the chain may be read or served; got %s", out)
	}
}

var link = map[string]interface{}{"roster_version": 2, "roster_blob": "{}", "account_sig": "a", "cosig": "c"}
var anchor = map[string]interface{}{"account_public_key": "k", "succession_version": 1}
var clock = []interface{}{map[string]interface{}{"now_ms": 1790000000000}}

func TestChain_servesTheLinksAndOwnerFieldsOnlyToTheOwner(t *testing.T) {
	script("user-1", oh.BatchOf(
		[]interface{}{link}, []interface{}{map[string]interface{}{"v": 2}}, []interface{}{anchor}, clock,
		[]interface{}{map[string]interface{}{"device_id": "ios-a", "created_at": "t", "device_name": "iPhone"}},
	))
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":1,"limit":50}`)
	if !strings.Contains(out, `"cosig":"c"`) || !strings.Contains(out, `"device_names":{"ios-a":"iPhone"}`) ||
		!strings.Contains(out, `"server_now_ms":1790000000000`) {
		t.Fatalf("the owner gets the links, its device list and the server clock; got %s", out)
	}
	// The join date is the registration, which a renewal keeps.
	if !strings.Contains(strings.Join(oh.Host.TxOps, " "), "registered_at_ms") {
		t.Fatalf("the join date must be read from registered_at_ms; batch %s", strings.Join(oh.Host.TxOps, " "))
	}

	script("user-2", oh.BatchOf([]interface{}{link}, []interface{}{map[string]interface{}{"v": 2}}, []interface{}{anchor}, clock))
	out = oh.RunMain(t, main, `{"user_id":"user-1","after_version":1,"limit":50}`)
	if !strings.Contains(out, `"latest_version":2`) || strings.Contains(out, "device_names") || strings.Contains(out, "device_joined_at") {
		t.Fatalf("a peer gets the links and nothing about when devices joined; got %s", out)
	}
}

func TestChain_nothingPublishedIsNotFoundNotAnEmptyChain(t *testing.T) {
	script("user-2", oh.BatchOf([]interface{}{}, []interface{}{map[string]interface{}{"v": 0}}, []interface{}{}, clock))
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":0,"limit":50}`)
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, `"server_now_ms":1790000000000`) {
		t.Fatalf("want NOT_FOUND with the server clock (a genesis is signed after it), got %s", out)
	}
}

func TestChain_refusesAPageLargerThanFifty(t *testing.T) {
	script("user-2", "")
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":0,"limit":51}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}
