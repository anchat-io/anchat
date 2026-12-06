//go:build !wasip1

// The wallet proxies' JSON-RPC body is read by exact key and
// what goes upstream is what was checked.
package oramahost

import (
	"encoding/json"
	"strings"
	"testing"
)

var onlyGetBalance = AllowedMethods(map[string]bool{"getBalance": true})

func TestCheckedJSONRPC_aDifferentlyCasedMemberIsRefused(t *testing.T) {
	// MUTATION: the member rule dropped (the method read through a struct
	// field again) — getProgramAccounts reaches the node judged as getBalance.
	for _, body := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","Method":"getBalance"}`,
		`{"jsonrpc":"2.0","id":1,"Method":"getBalance"}`,
		`{"jsonrpc":"2.0","id":1,"method":"getBalance","extra":1}`,
	} {
		if _, ok := CheckedJSONRPC([]byte(body), 10, onlyGetBalance); ok {
			t.Fatalf("refused: %s", body)
		}
	}
}

func TestCheckedJSONRPC_aDuplicateMethodGoesUpstreamAsChecked(t *testing.T) {
	// The last key wins in the parse; the re-serialised body carries that one,
	// once. MUTATION: the original bytes forwarded — the node may read the
	// first `method` and run what was never checked.
	out, ok := CheckedJSONRPC([]byte(`{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","method":"getBalance"}`), 0, onlyGetBalance)
	if !ok {
		t.Fatal("the checked method is getBalance")
	}
	if strings.Contains(string(out), "getProgramAccounts") || strings.Count(string(out), `"method"`) != 1 {
		t.Fatalf("upstream carries only what was checked: %s", out)
	}
}

func TestCheckedJSONRPC_batches(t *testing.T) {
	one := `{"jsonrpc":"2.0","id":1,"method":"getBalance","params":["x"]}`
	// MUTATION: the bound not read (`len(batch) > maxBatch` dropped) — a batch
	// of any size reaches the node, and one reaches a proxy that takes none.
	if _, ok := CheckedJSONRPC([]byte(`[`+one+`]`), 0, onlyGetBalance); ok {
		t.Fatal("no batch where none is allowed")
	}
	if _, ok := CheckedJSONRPC([]byte(`[`+one+`,`+one+`,`+one+`]`), 2, onlyGetBalance); ok {
		t.Fatal("a batch above its bound is refused")
	}
	if _, ok := CheckedJSONRPC([]byte(`[]`), 2, onlyGetBalance); ok {
		t.Fatal("an empty batch is refused")
	}
	if _, ok := CheckedJSONRPC([]byte(`[`+one+`,null]`), 2, onlyGetBalance); ok {
		t.Fatal("a null in a batch is refused")
	}
	bad := `{"jsonrpc":"2.0","id":2,"method":"getProgramAccounts"}`
	if _, ok := CheckedJSONRPC([]byte(`[`+one+`,`+bad+`]`), 2, onlyGetBalance); ok {
		t.Fatal("one refused request refuses the batch")
	}
	out, ok := CheckedJSONRPC([]byte(`[`+one+`,`+one+`]`), 2, onlyGetBalance)
	var back []map[string]json.RawMessage
	if !ok || json.Unmarshal(out, &back) != nil || len(back) != 2 {
		t.Fatalf("a batch in bound is relayed whole: %s", out)
	}
}

func TestCheckedJSONRPC_aMethodThatIsNoStringOrNoObjectIsRefused(t *testing.T) {
	for _, body := range []string{`{"jsonrpc":"2.0","id":1,"method":7}`, `{"jsonrpc":"2.0","id":1}`, `"getBalance"`, `null`, `{`} {
		if _, ok := CheckedJSONRPC([]byte(body), 10, onlyGetBalance); ok {
			t.Fatalf("refused: %s", body)
		}
	}
}

func TestCheckedJSONRPC_theCheckMayRewriteParams(t *testing.T) {
	out, ok := CheckedJSONRPC([]byte(`{"jsonrpc":"2.0","id":1,"method":"getBalance","params":{"a":1,"a":2}}`), 0,
		func(method string, params json.RawMessage) (json.RawMessage, bool) {
			return json.RawMessage(`{"a":2}`), method == "getBalance"
		})
	if !ok || !strings.Contains(string(out), `"params":{"a":2}`) {
		t.Fatalf("the params the check answers go upstream: %s", out)
	}
}
