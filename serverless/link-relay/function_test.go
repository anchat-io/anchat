//go:build !wasip1

// A device link's relay: the shape refusals by name, the
// link token verified under its own root, the bearer secret compared in
// constant time with one answer for "no such" and "not yours", and the commit's
// outcome read back by name. The statements themselves run on the server schema
// in tests/specs/link-relay-sql.test.ts (from the vector this file writes).
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC).UnixMilli()

var seed = bytes.Repeat([]byte{0xab}, 32)

var (
	rv      = strings.Repeat("a1", 16)
	secret  = strings.Repeat("5e", 32)
	sum     = sha256.Sum256(mustHex(secret))
	authHex = hex.EncodeToString(sum[:])
)

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func namespace(tx ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("ab", 32)
	oh.Host.TxResults = tx
}

// linkToken is a genuine link token of `epoch` (y the server's own evaluation),
// or one under `derive`'s root when given (a token of another family).
func linkToken(t *testing.T, epoch uint32, nonceByte byte, lookup bool) map[string]interface{} {
	t.Helper()
	nonce := bytes.Repeat([]byte{nonceByte}, 32)
	k, err := introvoprf.DeriveLinkRoot(seed)
	input, info := introvoprf.LinkTokenInput(epoch, nonce), introvoprf.LinkInfo(epoch)
	if lookup {
		k, err = introvoprf.DeriveLookupRoot(seed)
		input, info = introvoprf.LookupTokenInput(epoch, nonce), introvoprf.LookupInfo(epoch)
	}
	if err != nil {
		t.Fatal(err)
	}
	y, err := k.Evaluate(input, info)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]interface{}{"e": epoch, "t": base64.StdEncoding.EncodeToString(nonce),
		"y": base64.StdEncoding.EncodeToString(y)}
}

func body(m map[string]interface{}) string {
	b, _ := json.Marshal(m)
	return string(b)
}

func blob(n int, fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, n))
}

func tx(results ...string) string {
	return `{"committed":true,"results":[` + strings.Join(results, ",") + `]}`
}

func reason(out, code, r string) bool {
	return strings.Contains(out, `"code":"`+code+`"`) && strings.Contains(out, `"reason":"`+r+`"`)
}

func TestOpen_aGenuineLinkTokenOpensOnceAndIsStoredAsItsHash(t *testing.T) {
	namespace(tx(`{"kind":"exec","rows_affected":1}`, `{"kind":"query","rows":[]}`))
	out := oh.RunMain(t, main, body(map[string]interface{}{"action": "open", "rv_id": rv, "auth_hash": authHex,
		"token": linkToken(t, 202611, 1, false)}))
	want := clock + oh.LinkRendezvousLifeMs
	if !strings.Contains(out, fmt.Sprintf(`"expires_at_ms":%d`, want)) {
		t.Fatalf("opened for five minutes: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO link_rendezvous")
	nonce := bytes.Repeat([]byte{1}, 32)
	wantHash := introvoprf.TokenHash(introvoprf.LinkTokenInput(202611, nonce))
	// MUTATION: the token itself stored, or the lookup input's hash — a dump
	// could spend it, or a lookup token's spend would block a link token.
	if got := oh.ArgsOf(ops, "INSERT INTO link_rendezvous"); got != fmt.Sprint([]string{fmt.Sprint([]interface{}{rv, authHex, wantHash, float64(202611), float64(want)})}) {
		t.Fatalf("the rendezvous row: %s", got)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, rv) || strings.Contains(l, wantHash) || strings.Contains(l, authHex) {
			t.Fatalf("an id, a hash or a secret in the log: %q", l)
		}
	}
}

func TestOpen_refusalsByName(t *testing.T) {
	open := func(tok interface{}, rvID, ah string, results ...string) string {
		namespace(results...)
		return oh.RunMain(t, main, body(map[string]interface{}{"action": "open", "rv_id": rvID, "auth_hash": ah, "token": tok}))
	}
	good := linkToken(t, 202611, 1, false)
	// MUTATION: a lookup token accepted — the lookup budget would pay for links.
	if out := open(linkToken(t, 202611, 1, true), rv, authHex); !reason(out, "AUTH_FORBIDDEN", "token_invalid") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a lookup token: %s", out)
	}
	// A month no longer redeemable.
	if out := open(linkToken(t, 202609, 1, false), rv, authHex); !reason(out, "AUTH_FORBIDDEN", "token_invalid") {
		t.Fatalf("an old month: %s", out)
	}
	if out := open(map[string]interface{}{"e": 202611, "t": "x"}, rv, authHex); !reason(out, "VALIDATION_FAILED", "token") {
		t.Fatalf("a malformed token: %s", out)
	}
	if out := open(good, strings.ToUpper(rv), authHex); !reason(out, "VALIDATION_FAILED", "rv_id") {
		t.Fatalf("an upper-case id: %s", out)
	}
	if out := open(good, rv, authHex[:62]); !reason(out, "VALIDATION_FAILED", "auth_hash") {
		t.Fatalf("a short hash: %s", out)
	}
	nonce := bytes.Repeat([]byte{1}, 32)
	hash := introvoprf.TokenHash(introvoprf.LinkTokenInput(202611, nonce))
	// The token opened another rendezvous: spent.
	other := fmt.Sprintf(`{"kind":"query","rows":[{"rv_id":"%s","auth_hash":"%s","token_hash":"%s","expires_at_ms":1}]}`, strings.Repeat("b2", 16), authHex, hash)
	if out := open(good, rv, authHex, tx(`{"kind":"exec","rows_affected":0}`, other)); !reason(out, "CONFLICT", "token_spent") {
		t.Fatalf("a spent token: %s", out)
	}
	// The same token, id and secret: the lost answer of this very open.
	same := fmt.Sprintf(`{"kind":"query","rows":[{"rv_id":"%s","auth_hash":"%s","token_hash":"%s","expires_at_ms":77}]}`, rv, authHex, hash)
	if out := open(good, rv, authHex, tx(`{"kind":"exec","rows_affected":0}`, same)); !strings.Contains(out, `"expires_at_ms":77`) {
		t.Fatalf("a retried open: %s", out)
	}
	// The id taken by another token.
	taken := fmt.Sprintf(`{"kind":"query","rows":[{"rv_id":"%s","auth_hash":"%s","token_hash":"%s","expires_at_ms":1}]}`, rv, authHex, strings.Repeat("c", 64))
	if out := open(good, rv, authHex, tx(`{"kind":"exec","rows_affected":0}`, taken)); !reason(out, "CONFLICT", "rendezvous_exists") {
		t.Fatalf("an id taken: %s", out)
	}
	namespace()
	delete(oh.Host.Secrets, oh.IntroSeedSecret)
	if out := oh.RunMain(t, main, body(map[string]interface{}{"action": "open", "rv_id": rv, "auth_hash": authHex, "token": good})); !reason(out, "NAMESPACE_MISCONFIGURED", "intro_seed_missing") {
		t.Fatalf("no seed: %s", out)
	}
}

// putBody and getBody are the two bearer actions' requests.
func putBody(slot int, b string, auth string) string {
	return body(map[string]interface{}{"action": "put", "rv_id": rv, "auth": auth, "slot": slot, "blob": b})
}

func authRow() string { return fmt.Sprintf(`[{"auth_hash":"%s"}]`, authHex) }

func TestBearer_shapeRefusalsByName(t *testing.T) {
	namespace()
	for _, c := range []struct{ body, reason string }{
		{putBody(1, blob(4095, 1), secret), "blob_size"},
		// MUTATION: 4095 or 4097 bytes accepted — the slots no longer share one size.
		{putBody(1, blob(4097, 1), secret), "blob_size"},
		{putBody(1, "not base64!", secret), "blob_size"},
		{putBody(0, blob(4096, 1), secret), "slot"},
		{putBody(6, blob(4096, 1), secret), "slot"},
		{putBody(1, blob(4096, 1), secret[:63]), "auth"},
		{body(map[string]interface{}{"action": "get", "rv_id": rv, "auth": secret, "after_slot": 6}), "after_slot"},
		{body(map[string]interface{}{"action": "get", "rv_id": rv, "auth": secret}), "after_slot"},
		{body(map[string]interface{}{"action": "delete", "rv_id": rv}), "action"},
		{body(map[string]interface{}{"action": "get", "rv_id": "short", "auth": secret, "after_slot": 0}), "rv_id"},
	} {
		namespace()
		if out := oh.RunMain(t, main, c.body); !reason(out, "VALIDATION_FAILED", c.reason) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: %s", c.reason, out)
		}
	}
}

// MUTATION: the compare skipped, or a wrong secret answered apart from an
// unknown rendezvous — a guesser learns which ids exist.
func TestBearer_oneAnswerForUnknownAndWrongSecret(t *testing.T) {
	for _, rows := range []string{`[]`, authRow()} {
		for _, b := range []string{putBody(1, blob(4096, 1), strings.Repeat("00", 32)),
			body(map[string]interface{}{"action": "get", "rv_id": rv, "auth": strings.Repeat("00", 32), "after_slot": 0})} {
			namespace()
			oh.Host.QueryResults = []string{rows}
			if out := oh.RunMain(t, main, b); !reason(out, "NOT_FOUND", "rendezvous_unknown") || len(oh.Host.TxOps) != 0 {
				t.Fatalf("rows %s: %s", rows, out)
			}
		}
	}
	src, err := os.ReadFile("function.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "subtle.ConstantTimeCompare(sum[:], stored)") {
		t.Fatal("the secret is not compared in constant time")
	}
}

func putState(held string, expires int64, prev int) string {
	h := "null"
	if held != "" {
		h = `"` + held + `"`
	}
	return fmt.Sprintf(`{"kind":"query","rows":[{"expires_at_ms":%d,"held":%s,"prev":%d}]}`, expires, h, prev)
}

func TestPut_theCommitsOutcomeByName(t *testing.T) {
	b := blob(4096, 7)
	raw, _ := base64.StdEncoding.DecodeString(b)
	s := sha256.Sum256(raw)
	mine := hex.EncodeToString(s[:])
	live := clock + oh.LinkRendezvousLifeMs
	exec := `{"kind":"exec","rows_affected":0}`
	for _, c := range []struct {
		name, state, code, reason string
	}{
		{"written", putState(mine, live, 1), "", ""},
		{"expired", putState("", clock, 1), "NOT_FOUND", "rendezvous_expired"},
		{"taken", putState(strings.Repeat("f", 64), live, 1), "CONFLICT", "slot_taken"},
		{"out of order", putState("", live, 0), "CONFLICT", "slot_out_of_order"},
	} {
		namespace(tx(exec, exec, exec, c.state))
		oh.Host.QueryResults = []string{authRow()}
		out := oh.RunMain(t, main, putBody(3, b, secret))
		if c.code == "" {
			if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, fmt.Sprintf(`"expires_at_ms":%d`, live)) {
				t.Fatalf("%s: %s", c.name, out)
			}
		} else if !reason(out, c.code, c.reason) {
			t.Fatalf("%s: %s", c.name, out)
		}
	}
	namespace(tx(exec, exec, exec, `{"kind":"query","rows":[]}`))
	oh.Host.QueryResults = []string{authRow()}
	if out := oh.RunMain(t, main, putBody(3, b, secret)); !reason(out, "NOT_FOUND", "rendezvous_unknown") {
		t.Fatalf("pruned between: %s", out)
	}
	// The statements carry the slot, the bytes' hash and the clock as bound values.
	namespace(tx(exec, exec, exec, putState(mine, live, 1)))
	oh.Host.QueryResults = []string{authRow()}
	oh.RunMain(t, main, putBody(4, b, secret))
	ops := oh.CommitWith(t, "INSERT INTO link_slots", "UPDATE link_slots SET blob = ''", "UPDATE link_rendezvous SET expires_at_ms")
	if got := oh.ArgsOf(ops, "UPDATE link_slots SET blob = ''"); got != fmt.Sprint([]string{fmt.Sprint([]interface{}{rv, float64(4), float64(4), rv, float64(4), mine})}) {
		t.Fatalf("the erasure below slot 4: %s", got)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, rv) || strings.Contains(l, mine) {
			t.Fatalf("an id or a hash in the log: %q", l)
		}
	}
}

func TestGet_countedWithinItsBudget(t *testing.T) {
	getBody := body(map[string]interface{}{"action": "get", "rv_id": rv, "auth": secret, "after_slot": 1})
	live := clock + oh.LinkRendezvousLifeMs
	slots := `{"kind":"query","rows":[{"slot":2,"blob":"QQ=="},{"slot":3,"blob":"Qg=="}]}`
	namespace(tx(`{"kind":"exec","rows_affected":1}`, slots, fmt.Sprintf(`{"kind":"query","rows":[{"expires_at_ms":%d,"gets":4}]}`, live)))
	oh.Host.QueryResults = []string{authRow()}
	out := oh.RunMain(t, main, getBody)
	if !strings.Contains(out, `"slots":[{"blob":"QQ==","slot":2},{"blob":"Qg==","slot":3}]`) {
		t.Fatalf("the slots above 1: %s", out)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "SET gets = gets + 1"), "SET gets = gets + 1"); got != fmt.Sprint([]string{fmt.Sprint([]interface{}{rv, float64(clock), float64(oh.LinkGetBudget)})}) {
		t.Fatalf("the get's count: %s", got)
	}
	// Not counted and live: past the budget; the slots read beside it unanswered.
	namespace(tx(`{"kind":"exec","rows_affected":0}`, slots, fmt.Sprintf(`{"kind":"query","rows":[{"expires_at_ms":%d,"gets":600}]}`, live)))
	oh.Host.QueryResults = []string{authRow()}
	if out := oh.RunMain(t, main, getBody); !reason(out, "RATE_LIMITED", "link_get_budget") || strings.Contains(out, "QQ==") {
		t.Fatalf("past the budget: %s", out)
	}
	namespace(tx(`{"kind":"exec","rows_affected":0}`, slots, fmt.Sprintf(`{"kind":"query","rows":[{"expires_at_ms":%d,"gets":1}]}`, clock)))
	oh.Host.QueryResults = []string{authRow()}
	if out := oh.RunMain(t, main, getBody); !reason(out, "NOT_FOUND", "rendezvous_expired") || strings.Contains(out, "QQ==") {
		t.Fatalf("expired: %s", out)
	}
}

func TestRelay_vector(t *testing.T) {
	oh.CheckOpsVector(t, "link-relay-ops.json", []oh.OpsVectorEntry{
		{Name: "open", Kind: "exec", SQL: openSQL},
		{Name: "open state", Kind: "query", SQL: openStateSQL},
		{Name: "auth", Kind: "query", SQL: authSQL},
		{Name: "put", Kind: "exec", SQL: putSQL},
		{Name: "erase", Kind: "exec", SQL: eraseSQL},
		{Name: "extend", Kind: "exec", SQL: extendSQL},
		{Name: "put state", Kind: "query", SQL: putStateSQL},
		{Name: "count get", Kind: "exec", SQL: countGetSQL},
		{Name: "slots", Kind: "query", SQL: slotsSQL},
		{Name: "get state", Kind: "query", SQL: getStateSQL},
	})
}
