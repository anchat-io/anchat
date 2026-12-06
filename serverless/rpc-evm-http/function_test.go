//go:build !wasip1

// Rpc-evm-http is a Premium and VIP wallet path. The caller is the
// session's JWT; a Free caller is refused 403 TIER_GATE before any upstream call.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func caller(tier string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	subs := `{"rows":[]}`
	if tier != "FREE" {
		subs = `{"rows":[{"tier":"` + tier + `"}]}`
	}
	oh.Host.QueryResults = []string{
		`[{"user_id":"alice","is_active":1}]`,
		`{"rows":[{"username":"alice","display_name":"","preferences":""}]}`,
		subs,
	}
	// The account's Alchemy budget has room.
	oh.Host.TxResults = []string{spentTx}
	oh.Host.Secrets["ALCHEMY_API_KEY"] = "test-key"
}

const (
	spentTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`
	overTx  = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
)

const balance = `{"chain":"%s","rpc":{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["0x1","latest"]}}`

func body(chain string) string { return strings.Replace(balance, "%s", chain, 1) }

func answer(t *testing.T, in string) oh.RawResponse {
	t.Helper()
	oh.RunMain(t, main, in)
	if len(oh.Host.RawResponses) != 1 {
		t.Fatalf("want one answer, got %v", oh.Host.RawResponses)
	}
	return oh.Host.RawResponses[0]
}

func TestEvmHTTP_aFreeCallerIsRefusedTierGateBeforeUpstream(t *testing.T) {
	for _, chain := range []string{"ethereum", "base"} {
		caller("FREE")
		r := answer(t, body(chain))
		if r.Status != 403 || !strings.Contains(r.Body, `"code":"TIER_GATE"`) {
			t.Fatalf("%s: want 403 TIER_GATE, got %d %s", chain, r.Status, r.Body)
		}
		if len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("%s: a refused caller costs no upstream call, got %v", chain, oh.Host.HTTPCalls)
		}
	}
}

func TestEvmHTTP_aPaidCallerIsRelayed(t *testing.T) {
	for _, tier := range []string{"PREMIUM", "VIP"} {
		caller(tier)
		oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
		r := answer(t, body("ethereum"))
		if r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
			t.Fatalf("%s: want a relayed 200, got %d with %v", tier, r.Status, oh.Host.HTTPCalls)
		}
	}
}

func TestEvmHTTP_noCallerAnUnfinishedAccountAndAnUnreadableTierAreToldApart(t *testing.T) {
	caller("PREMIUM")
	oh.Host.CallerJWT = ""
	if r := answer(t, body("ethereum")); r.Status != 401 || !strings.Contains(r.Body, "AUTH_REQUIRED") {
		t.Fatalf("no JWT: want 401 AUTH_REQUIRED, got %d %s", r.Status, r.Body)
	}
	caller("PREMIUM")
	oh.Host.QueryResults[0] = `[{"user_id":"alice","is_active":0}]`
	if r := answer(t, body("ethereum")); r.Status != 403 || !strings.Contains(r.Body, "ACCOUNT_UNFINISHED") {
		t.Fatalf("unfinished: want 403 ACCOUNT_UNFINISHED, got %d %s", r.Status, r.Body)
	}
	caller("PREMIUM")
	oh.Host.QueryResults = oh.Host.QueryResults[:1]
	if r := answer(t, body("ethereum")); r.Status != 503 || !strings.Contains(r.Body, "STORAGE_ERROR") {
		t.Fatalf("unreadable tier: want 503 STORAGE_ERROR, got %d %s", r.Status, r.Body)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("none of these reaches upstream, got %v", oh.Host.HTTPCalls)
	}
}

// Every request of the body is read by its exact keys, and what
// goes upstream is what was checked.
func TestEvmHTTP_aDifferentlyCasedMethodIsRefusedBeforeUpstream(t *testing.T) {
	for _, rpc := range []string{
		// MUTATION: the method read through a struct field — debug_traceCall
		// reaches Alchemy judged as eth_getBalance.
		`{"jsonrpc":"2.0","id":1,"method":"debug_traceCall","Method":"eth_getBalance"}`,
		`[{"jsonrpc":"2.0","id":1,"method":"eth_getBalance"},{"jsonrpc":"2.0","id":2,"METHOD":"eth_chainId","method":"trace_block"}]`,
		`{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","extra":1}`,
	} {
		caller("PREMIUM")
		r := answer(t, `{"chain":"ethereum","rpc":`+rpc+`}`)
		if r.Status != 403 || len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("refused before upstream: %s -> %d %s", rpc, r.Status, r.Body)
		}
	}
}

func TestEvmHTTP_aDuplicateMethodGoesUpstreamAsChecked(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
	// MUTATION: env.RPC forwarded — the node may read the first `method`, one
	// never checked.
	r := answer(t, `{"chain":"ethereum","rpc":[{"jsonrpc":"2.0","id":1,"method":"debug_traceCall","method":"eth_getBalance","params":[]}]}`)
	if r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("relayed as checked, got %d %v", r.Status, oh.Host.HTTPCalls)
	}
	if sent := oh.Host.HTTPCalls[0].Body; strings.Contains(sent, "debug_") || strings.Count(sent, `"method"`) != 1 {
		t.Fatalf("upstream carries only what was checked: %s", sent)
	}
}

func TestEvmHTTP_aBatchAboveEthersCeilingAndABodyAboveTheCapAreRefused(t *testing.T) {
	one := `{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}`
	caller("PREMIUM")
	// A full batch is maxBatch requests under the key: charged maxBatch units,
	// recorded all at once.
	oh.Host.TxResults = []string{unitsTx(maxBatch)}
	// MUTATION: maxBatch not passed (0) — every batch ethers sends is refused.
	oh.Host.HTTPResults = []string{`{"status":200,"body":"[]"}`}
	if r := answer(t, `{"chain":"ethereum","rpc":[`+strings.TrimSuffix(strings.Repeat(one+",", maxBatch), ",")+`]}`); r.Status != 200 {
		t.Fatalf("a batch of ethers' size is relayed, got %d %s", r.Status, r.Body)
	}
	// MUTATION: the batch charged one unit — 100 upstream requests for one.
	if !strings.Contains(oh.Host.TxOps[0], fmt.Sprintf(`"args":[%d,"%s"`, maxBatch, oh.RelayBudgetRowKey("alice", oh.RelayAlchemy))) {
		t.Fatalf("a batch is charged one unit per request, got %v", oh.Host.TxOps)
	}
	caller("PREMIUM")
	// MUTATION: the refusal merged into "method not allowed" — the client cannot
	// tell a batch it should split from a request it may never send.
	r := answer(t, `{"chain":"ethereum","rpc":[`+strings.Repeat(one+",", maxBatch)+one+`]}`)
	if r.Status != 400 || !strings.Contains(r.Body, oh.ReasonJSONRPCBatchTooLarge) ||
		!strings.Contains(r.Body, fmt.Sprintf(`"max_batch":%d`, maxBatch)) || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a batch above it is refused by name, uncharged, got %d %s", r.Status, r.Body)
	}
	caller("PREMIUM")
	// MUTATION: the size check dropped — a body of any size is parsed and relayed.
	if r := answer(t, `{"chain":"ethereum","pad":"`+strings.Repeat("x", maxBodyBytes)+`","rpc":`+one+`}`); r.Status != 413 {
		t.Fatalf("a body above the cap is refused 413, got %d", r.Status)
	}
}

// A batch over the budget's room spends nothing of it: all or
// none, and refused 429 before upstream.
func TestEvmHTTP_sv2_aBatchLargerThanTheRoomLeftSpendsNothing(t *testing.T) {
	one := `{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}`
	caller("VIP")
	oh.Host.TxResults = []string{overTx}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	r := answer(t, `{"chain":"base","rpc":[`+one+`,`+one+`,`+one+`]}`)
	if r.Status != 429 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 429 and no upstream call, got %d %s", r.Status, r.Body)
	}
}

// unitsTx is a budget commit that recorded `n` units.
func unitsTx(n int) string {
	return fmt.Sprintf(`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":%d}]}`, n)
}

// The SDK's raw door spends the account's Alchemy budget, the rows
// rpc-evm spends: one key, one budget, whichever door.
func TestEvmHTTP_c1347_theRawDoorSpendsTheAccountsOneAlchemyBudget(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
	answer(t, body("base"))
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayAlchemy)+`",`) {
		t.Fatalf("one charge to the account's Alchemy budget, got %v", oh.Host.TxOps)
	}
}

func TestEvmHTTP_c1347_overBudgetIs429BeforeUpstream(t *testing.T) {
	caller("VIP")
	oh.Host.TxResults = []string{overTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	// What it takes to get back under: the key's stamps of the day (one read).
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	r := answer(t, body("base"))
	// MUTATION: the refusal read as allowed.
	if r.Status != 429 || !strings.Contains(r.Body, `"retry_after":`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 429 with retry_after and no upstream call, got %d %s", r.Status, r.Body)
	}
}

func TestEvmHTTP_c1347_aFailedBudgetIs503NeverARelay(t *testing.T) {
	caller("VIP")
	oh.Host.TxResults = nil
	r := answer(t, body("base"))
	if r.Status != 503 || !strings.Contains(r.Body, "STORAGE_ERROR") || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 503 and no upstream call, got %d %s", r.Status, r.Body)
	}
}
