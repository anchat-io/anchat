//go:build !wasip1

// Rpc-evm is a Premium and VIP wallet read. A Free caller is refused
// TIER_GATE before any upstream call is made.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// caller scripts the finished-caller read, then ResolveTierStrict's two reads
// (the user's preferences, the subscription row).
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

const balanceReq = `{"chain":"%s","body":{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["0x0000000000000000000000000000000000000001","latest"]}}`

func req(chain string) string { return strings.Replace(balanceReq, "%s", chain, 1) }

func TestRpcEvm_aFreeCallerIsSentToUpgrade(t *testing.T) {
	for _, chain := range []string{"ethereum", "base"} {
		caller("FREE")
		out := oh.RunMain(t, main, req(chain))
		if !strings.Contains(out, `"TIER_GATE"`) || !strings.Contains(out, `"retryable":false`) {
			t.Fatalf("%s: a FREE caller must be refused TIER_GATE, got %s", chain, out)
		}
		if len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("%s: a refused caller must cost no upstream call, got %v", chain, oh.Host.HTTPCalls)
		}
	}
}

func TestRpcEvm_everyEndpointIsGated(t *testing.T) {
	for _, body := range []string{
		`{"chain":"ethereum","endpoint":"prices","mints":["0x1"]}`,
		`{"chain":"base","endpoint":"tokensByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
		`{"chain":"base","endpoint":"nftsByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
	} {
		caller("FREE")
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"TIER_GATE"`) {
			t.Fatalf("a FREE caller must be refused on %s, got %s", body, out)
		}
		if len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("a refused caller must cost no upstream call on %s", body)
		}
	}
}

func TestRpcEvm_aPaidCallerIsServed(t *testing.T) {
	for _, tier := range []string{"PREMIUM", "VIP"} {
		caller(tier)
		oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
		out := oh.RunMain(t, main, req("ethereum"))
		if strings.Contains(out, `"TIER_GATE"`) || !strings.Contains(out, `"ok":true`) {
			t.Fatalf("%s must be served, got %s", tier, out)
		}
		if len(oh.Host.HTTPCalls) != 1 {
			t.Fatalf("%s: want one upstream call, got %v", tier, oh.Host.HTTPCalls)
		}
	}
}

func TestRpcEvm_aFailedTierReadIsRetryableNotAGuess(t *testing.T) {
	caller("PREMIUM")
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`, ""}
	out := oh.RunMain(t, main, req("ethereum"))
	if !strings.Contains(out, "STORAGE_ERROR") || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("an unreadable tier must refuse retryably, got %s", out)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("no upstream call on an unreadable tier, got %v", oh.Host.HTTPCalls)
	}
}

const tokensReq = `{"chain":"base","endpoint":"tokensByOwner","owner":"0x0000000000000000000000000000000000000001"}`

// Shapes captured from Alchemy's documented answer of assets/tokens/by-address:
// HTTP 200, `data.tokens` empty and a top-level `error.partialErrors` naming the
// network that failed.
const partialFailureBody = `{"data":{"tokens":[]},"error":{"message":"Failed to fetch tokens on certain networks","partialErrors":[{"network":"base-mainnet","message":"Internal server error"}]}}`
const cleanBody = `{"data":{"tokens":[{"address":"0x0000000000000000000000000000000000000001","network":"base-mainnet","tokenAddress":null,"tokenBalance":"0x10"}]}}`

func fetchAnswer(body string) string {
	b, _ := json.Marshal(map[string]interface{}{"status": 200, "body": body})
	return string(b)
}

func TestRpcEvm_aFailedNetworkIsANamedRetryableError(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{fetchAnswer(partialFailureBody)}
	out := oh.RunMain(t, main, tokensReq)
	if !strings.Contains(out, "UPSTREAM_PARTIAL") || !strings.Contains(out, "base-mainnet") ||
		!strings.Contains(out, `"retryable":true`) || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a failed network must be a named retryable error, never an empty list: %s", out)
	}
}

func TestRpcEvm_anErrorWithoutPartialErrorsIsAFailureToo(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{fetchAnswer(`{"data":{"tokens":[]},"error":{"message":"x"}}`)}
	out := oh.RunMain(t, main, tokensReq)
	if !strings.Contains(out, "UPSTREAM_PARTIAL") || !strings.Contains(out, "base-mainnet") {
		t.Fatalf("got %s", out)
	}
}

func TestRpcEvm_aBodyThatIsNotJSONIsNotPassedOn(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{fetchAnswer(`<html>`)}
	if out := oh.RunMain(t, main, tokensReq); !strings.Contains(out, "UPSTREAM_PARTIAL") {
		t.Fatalf("got %s", out)
	}
}

func TestRpcEvm_aCleanAnswerIsPassedThrough(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{fetchAnswer(cleanBody)}
	out := oh.RunMain(t, main, tokensReq)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"tokenBalance":"0x10"`) || strings.Contains(out, "UPSTREAM_PARTIAL") {
		t.Fatalf("got %s", out)
	}
}

// The method is read by its exact key and what goes upstream is
// what was checked.
func TestRpcEvm_aDifferentlyCasedMethodIsRefusedBeforeUpstream(t *testing.T) {
	for _, body := range []string{
		// MUTATION: the method read through a struct field — debug_traceTransaction
		// reaches Alchemy judged as eth_getBalance.
		`{"chain":"ethereum","body":{"jsonrpc":"2.0","id":1,"method":"debug_traceTransaction","Method":"eth_getBalance"}}`,
		`{"chain":"ethereum","body":[{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":[]}]}`,
		`{"chain":"ethereum","body":{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","extra":true}}`,
	} {
		caller("PREMIUM")
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "rpc_method_not_allowed") || len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("refused before upstream: %s -> %s %v", body, out, oh.Host.HTTPCalls)
		}
	}
}

func TestRpcEvm_aDuplicateMethodGoesUpstreamAsChecked(t *testing.T) {
	caller("PREMIUM")
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
	// MUTATION: the original bytes forwarded — the node may read the first
	// `method`, one never checked.
	oh.RunMain(t, main, `{"chain":"ethereum","body":{"jsonrpc":"2.0","id":1,"method":"debug_traceTransaction","method":"eth_getBalance","params":[]}}`)
	if len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("relayed as checked, got %v", oh.Host.HTTPCalls)
	}
	if sent := oh.Host.HTTPCalls[0].Body; strings.Contains(sent, "debug_") || strings.Count(sent, `"method"`) != 1 {
		t.Fatalf("upstream carries only what was checked: %s", sent)
	}
}

// Every endpoint that reaches Alchemy spends the account's Alchemy
// budget — the rows rpc-evm-http spends too: one key, one budget, whichever door.
func TestRpcEvm_c1347_everyAlchemyEndpointSpendsTheAccountsOneBudget(t *testing.T) {
	for _, body := range []string{
		req("ethereum"),
		`{"chain":"base","endpoint":"tokensByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
		`{"chain":"base","endpoint":"nftsByOwner","owner":"0x0000000000000000000000000000000000000001"}`,
	} {
		caller("PREMIUM")
		oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":\"0x1\"}"}`}
		oh.RunMain(t, main, body)
		var charged []string
		for _, op := range oh.Host.TxOps {
			if strings.Contains(op, "INSERT INTO user_lookups") {
				charged = append(charged, op)
			}
		}
		// MUTATION: an endpoint left uncharged, or charged under a key of its own.
		if len(charged) != 1 || !strings.Contains(charged[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayAlchemy)+`",`) {
			t.Fatalf("%s: one charge to the account's Alchemy budget, got %v", body, oh.Host.TxOps)
		}
	}
}

func TestRpcEvm_c1347_overBudgetIsRateLimitedBeforeUpstream(t *testing.T) {
	caller("VIP")
	oh.Host.TxResults = []string{overTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	// What it takes to get back under: the key's stamps of the day (one read).
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, req("base"))
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonWalletRelayBudget) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want RATE_LIMITED and no upstream call, got %s", out)
	}
}

func TestRpcEvm_c1347_aFailedBudgetIsRetryableNeverARelay(t *testing.T) {
	caller("VIP")
	oh.Host.TxResults = nil
	out := oh.RunMain(t, main, req("base"))
	if !strings.Contains(out, `"retryable":true`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want a retryable error and no upstream call, got %s", out)
	}
}
