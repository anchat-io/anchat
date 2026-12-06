//go:build !wasip1

// Rpc-solana-http relays under the paid Helius key, the key that
// verifies every subscription payment. It is no open relay: a finished account
// only, each request charged to it, and a method allowlist read from the parsed
// JSON by its exact key, with what was checked re-serialised upstream.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const spentTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`

const overBudgetTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`

// finished scripts a signed-in, finished account whose budget has room.
func finished() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`}
	oh.Host.TxResults = []string{spentTx}
	oh.Host.Secrets["HELIUS_API_KEY"] = "test-key"
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":1}"}`}
}

func answer(t *testing.T, in string) oh.RawResponse {
	t.Helper()
	oh.RunMain(t, main, in)
	if len(oh.Host.RawResponses) != 1 {
		t.Fatalf("want one answer, got %v", oh.Host.RawResponses)
	}
	return oh.Host.RawResponses[0]
}

const getBalance = `{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["9JEsuEeRpxrJyFVkx1RRXBTG7V6zTeApr33nGrBpcYt3"]}`

func TestSolanaHTTP_noSessionIsRefusedBeforeUpstream(t *testing.T) {
	oh.ResetHost()
	oh.Host.Secrets["HELIUS_API_KEY"] = "test-key"
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{}"}`}
	r := answer(t, getBalance)
	// MUTATION: the caller check dropped — anyone with an invoke grant relays
	// paid methods under the key.
	if r.Status != 401 || !strings.Contains(r.Body, `"code":"AUTH_REQUIRED"`) {
		t.Fatalf("want 401 AUTH_REQUIRED, got %d %s", r.Status, r.Body)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("a refused caller costs no upstream call, got %v", oh.Host.HTTPCalls)
	}
}

func TestSolanaHTTP_anUnfinishedAccountIsRefused(t *testing.T) {
	finished()
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":0}]`}
	r := answer(t, getBalance)
	if r.Status != 403 || !strings.Contains(r.Body, `"code":"ACCOUNT_UNFINISHED"`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 403 ACCOUNT_UNFINISHED and no upstream call, got %d %s %v", r.Status, r.Body, oh.Host.HTTPCalls)
	}
}

func TestSolanaHTTP_aFinishedAccountIsRelayedAndCharged(t *testing.T) {
	finished()
	r := answer(t, getBalance)
	if r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("want one relayed call, got %d %v", r.Status, oh.Host.HTTPCalls)
	}
	// MUTATION: the budget dropped — no row is charged to the account.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `solana-relay:alice`) {
		t.Fatalf("one charge to alice's relay budget, got %v", oh.Host.TxOps)
	}
}

func TestSolanaHTTP_overBudgetIsRateLimitedBeforeUpstream(t *testing.T) {
	finished()
	oh.Host.TxResults = []string{overBudgetTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	// What it takes to get back under: the key's stamps of the day (one read).
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	r := answer(t, getBalance)
	// MUTATION: the refusal read as allowed — the relay goes on past the budget.
	if r.Status != 429 || !strings.Contains(r.Body, `"code":"RATE_LIMITED"`) || !strings.Contains(r.Body, `"retry_after":`) {
		t.Fatalf("want 429 RATE_LIMITED with retry_after, got %d %s", r.Status, r.Body)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("over budget costs no upstream call, got %v", oh.Host.HTTPCalls)
	}
}

func TestSolanaHTTP_anUpperCaseMethodKeyCannotCarryAMethodPastTheAllowlist(t *testing.T) {
	for _, in := range []string{
		// Go's encoding/json matches a struct field without regard to case, the
		// last match winning: the old check read searchAssets and the node read
		// getProgramAccounts.
		`{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","METHOD":"searchAssets","params":[]}`,
		`[{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","Method":"getBalance","params":[]}]`,
		// The allowed method under the exact key, a paid one under another
		// spelling: a node that reads keys without regard to case runs the second.
		`{"jsonrpc":"2.0","id":1,"method":"getBalance","METHOD":"getProgramAccounts","params":[]}`,
		`{"jsonrpc":"2.0","id":1,"method":"getBalance","params":[],"extra":1}`,
		`{"jsonrpc":"2.0","id":1,"method":"GETBALANCE","params":[]}`,
		`{"jsonrpc":"2.0","id":1,"params":[]}`,
		`{"jsonrpc":"2.0","id":1,"method":["getBalance"],"params":[]}`,
		`[]`,
	} {
		finished()
		r := answer(t, in)
		if r.Status != 403 || len(oh.Host.HTTPCalls) != 0 {
			t.Fatalf("%s: want 403 and no upstream call, got %d %v", in, r.Status, oh.Host.HTTPCalls)
		}
	}
}

func TestSolanaHTTP_whatGoesUpstreamIsWhatWasChecked(t *testing.T) {
	finished()
	// A duplicate key: the parse keeps the last, and so must the node.
	r := answer(t, `{"jsonrpc":"2.0","id":7,"method":"getProgramAccounts","method":"getBalance","params":["x"]}`)
	if r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("want one relayed call, got %d %v", r.Status, oh.Host.HTTPCalls)
	}
	sent := oh.Host.HTTPCalls[0].Body
	// MUTATION: the original body forwarded — a node that keeps the first
	// duplicate runs getProgramAccounts.
	if strings.Contains(sent, "getProgramAccounts") || strings.Count(sent, `"method"`) != 1 {
		t.Fatalf("upstream must carry the checked method alone, got %s", sent)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(sent), &obj); err != nil || string(obj["method"]) != `"getBalance"` {
		t.Fatalf("upstream body: %s (%v)", sent, err)
	}
}

func TestSolanaHTTP_aBodyOverTheCapIsRefused(t *testing.T) {
	finished()
	big := `{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["` + strings.Repeat("a", maxBodyBytes) + `"]}`
	r := answer(t, big)
	if r.Status != 413 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 413 and no upstream call, got %d", r.Status)
	}
}

// The SDK's raw door spends the same Helius budget as the socket op
// (rpc-solana): one key, one budget. The rows keep the key they always had.
func TestSolanaHTTP_c1347_theRawDoorSpendsTheAccountsOneHeliusBudget(t *testing.T) {
	finished()
	answer(t, getBalance)
	// MUTATION: a key of this door's own — the socket op relays past it.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayHelius)+`",`) {
		t.Fatalf("one charge to the account's Helius budget, got %v", oh.Host.TxOps)
	}
}

func TestSolanaHTTP_c1347_aFailedBudgetIs503NeverARelay(t *testing.T) {
	finished()
	oh.Host.TxResults = nil
	r := answer(t, getBalance)
	if r.Status != 503 || !strings.Contains(r.Body, "STORAGE_ERROR") || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 503 STORAGE_ERROR and no upstream call, got %d %s", r.Status, r.Body)
	}
}

// A batch is charged one unit per request, all or none; a batch
// above maxBatch is refused by its own name, uncharged, before upstream.
func TestSolanaHTTP_sv2_aBatchIsChargedPerRequestAndAboveTheCeilingRefusedByName(t *testing.T) {
	finished()
	oh.Host.TxResults = []string{fmt.Sprintf(`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":%d}]}`, maxBatch)}
	full := `[` + strings.TrimSuffix(strings.Repeat(getBalance+`,`, maxBatch), ",") + `]`
	if r := answer(t, full); r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("a full batch is relayed, got %d %s", r.Status, r.Body)
	}
	// MUTATION: the batch charged one unit.
	if !strings.Contains(oh.Host.TxOps[0], fmt.Sprintf(`"args":[%d,"solana-relay:alice"`, maxBatch)) {
		t.Fatalf("one unit per request, got %v", oh.Host.TxOps)
	}

	finished()
	r := answer(t, `[`+strings.Repeat(getBalance+`,`, maxBatch)+getBalance+`]`)
	if r.Status != 400 || !strings.Contains(r.Body, oh.ReasonJSONRPCBatchTooLarge) ||
		!strings.Contains(r.Body, fmt.Sprintf(`"max_batch":%d`, maxBatch)) || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused by name, uncharged, no upstream; got %d %s", r.Status, r.Body)
	}
}
