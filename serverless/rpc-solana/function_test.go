//go:build !wasip1

// Rpc-solana relays under the paid Helius key. The "rpc"
// endpoint's method is read by its exact key, and what goes upstream is the
// request re-serialised from what was checked.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	spentTx     = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`
	overTx      = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
	getBalanceQ = `{"endpoint":"rpc","body":{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["x"]}}`
)

func finished() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`}
	// The account's Helius budget has room.
	oh.Host.TxResults = []string{spentTx}
	oh.Host.Secrets["HELIUS_API_KEY"] = "test-key"
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":1}"}`}
}

func TestRpcSolana_anAllowedMethodIsRelayed(t *testing.T) {
	finished()
	out := oh.RunMain(t, main, `{"endpoint":"rpc","body":{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["x"]}}`)
	if !strings.Contains(out, `"ok":true`) || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("want one relayed call, got %s %v", out, oh.Host.HTTPCalls)
	}
}

func TestRpcSolana_aDifferentlyCasedMethodIsRefusedBeforeUpstream(t *testing.T) {
	for _, body := range []string{
		// MUTATION: the method read through a struct field — getProgramAccounts
		// reaches Helius judged as getBalance.
		`{"endpoint":"rpc","body":{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","Method":"getBalance"}}`,
		`{"endpoint":"rpc","body":[{"jsonrpc":"2.0","id":1,"method":"getBalance"}]}`,
		`{"endpoint":"rpc","body":{"jsonrpc":"2.0","id":1,"method":"sendTransaction","params":[]}}`,
	} {
		finished()
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "rpc_method_not_allowed") || len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("refused before upstream: %s -> %s %v", body, out, oh.Host.HTTPCalls)
		}
	}
}

func TestRpcSolana_aDuplicateMethodGoesUpstreamAsChecked(t *testing.T) {
	finished()
	// MUTATION: req.Body forwarded — the node may read the first `method`, one
	// never checked.
	oh.RunMain(t, main, `{"endpoint":"rpc","body":{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","method":"getBalance","params":["x"]}}`)
	if len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("relayed as checked, got %v", oh.Host.HTTPCalls)
	}
	if sent := oh.Host.HTTPCalls[0].Body; strings.Contains(sent, "getProgramAccounts") || strings.Count(sent, `"method"`) != 1 {
		t.Fatalf("upstream carries only what was checked: %s", sent)
	}
}

func TestRpcSolana_parseIsSentAsItCame(t *testing.T) {
	finished()
	oh.RunMain(t, main, `{"endpoint":"parse","body":{"transactions":["sig"]}}`)
	if len(oh.Host.HTTPCalls) != 1 || oh.Host.HTTPCalls[0].Body != `{"transactions":["sig"]}` {
		t.Fatalf("the parse body goes as sent: %v", oh.Host.HTTPCalls)
	}
}

// One budget per upstream key, whichever door reaches it. The
// socket op spends the account's Helius budget — the very rows rpc-solana-http
// spends (`solana-relay:<account>`) — so the SDK's raw door and this one cannot
// each take the key's rate.
func TestRpcSolana_c1347_rpcAndParseSpendTheAccountsHeliusBudget(t *testing.T) {
	for _, body := range []string{getBalanceQ, `{"endpoint":"parse","body":{"transactions":["sig"]}}`} {
		finished()
		oh.RunMain(t, main, body)
		// MUTATION: the charge dropped, or kept under a key of this door's own.
		if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayHelius)+`",`) ||
			oh.RelayBudgetRowKey("alice", oh.RelayHelius) != "solana-relay:alice" {
			t.Fatalf("%s: one charge to the account's Helius budget, got %v", body, oh.Host.TxOps)
		}
	}
}

func TestRpcSolana_c1347_overBudgetIsRateLimitedBeforeUpstream(t *testing.T) {
	finished()
	oh.Host.TxResults = []string{overTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	// What it takes to get back under: the key's stamps of the day (one read).
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, getBalanceQ)
	// MUTATION: the refusal read as allowed.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonWalletRelayBudget) ||
		!strings.Contains(out, `"retry_after"`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want RATE_LIMITED wallet_relay_budget with retry_after and no upstream call, got %s", out)
	}
}

func TestRpcSolana_c1347_aFailedBudgetIsAStorageErrorNeverARelay(t *testing.T) {
	finished()
	oh.Host.TxResults = nil
	out := oh.RunMain(t, main, getBalanceQ)
	// MUTATION: a budget that could not be read let through.
	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want a retryable storage error and no upstream call, got %s", out)
	}
}

func TestRpcSolana_c1347_pricesReachNoHeliusKeyAndSpendNothing(t *testing.T) {
	finished()
	oh.RunMain(t, main, `{"endpoint":"prices","mints":[]}`)
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "solana-relay:") {
			t.Fatalf("prices are not relayed under the key, got %v", oh.Host.TxOps)
		}
	}
}
