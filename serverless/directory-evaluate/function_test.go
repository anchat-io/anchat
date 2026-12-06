//go:build !wasip1

// A private lookup's evaluate: the blinded name evaluated under
// the directory key, paid with one genuine, unspent lookup token, the work done
// before the spend. Real curve arithmetic throughout (introvoprf's own tests
// hold it to RFC 9497).
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 8, 23, 0, 0, 0, time.UTC).UnixMilli()

var seed = bytes.Repeat([]byte{0xab}, 32)

const (
	spent    = `{"committed":true,"results":[{"kind":"exec","rows_affected":1}]}`
	notSpent = `{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`
)

// token is a genuine lookup token of `epoch`: y is the server's own evaluation
// of its input, which is what a client's unblinded token holds.
func token(t *testing.T, epoch uint32, nonceByte byte) map[string]interface{} {
	t.Helper()
	nonce := bytes.Repeat([]byte{nonceByte}, 32)
	k, err := introvoprf.DeriveLookupRoot(seed)
	if err != nil {
		t.Fatal(err)
	}
	y, err := k.Evaluate(introvoprf.LookupTokenInput(epoch, nonce), introvoprf.LookupInfo(epoch))
	if err != nil {
		t.Fatal(err)
	}
	return map[string]interface{}{"e": epoch, "t": base64.StdEncoding.EncodeToString(nonce),
		"y": base64.StdEncoding.EncodeToString(y)}
}

// element is a valid ristretto255 element: a derived public key, one per epoch.
func element(t *testing.T, epoch uint32) []byte {
	t.Helper()
	k, err := introvoprf.DeriveRootKey(seed, "element "+strconv.FormatUint(uint64(epoch), 10))
	if err != nil {
		t.Fatal(err)
	}
	return append([]byte{}, k.PublicKey[:]...)
}

func body(tok interface{}, blinded ...[]byte) string {
	list := make([]string, len(blinded))
	for i, b := range blinded {
		list[i] = base64.StdEncoding.EncodeToString(b)
	}
	b, _ := json.Marshal(map[string]interface{}{"lookup_token": tok, "blinded": list})
	return string(b)
}

func namespace(tx ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("ab", 32)
	oh.SetTestPepper()
	oh.Host.TxResults = tx
}

func TestEvaluate_bothFormsUnderTheDirectoryKeyAndTheTokenSpentOnce(t *testing.T) {
	namespace(spent)
	a, b := element(t, 202611), element(t, 202612)
	out := oh.RunMain(t, main, body(token(t, 202611, 1), a, b))
	var ans struct {
		Result struct {
			Evaluated []string `json:"evaluated"`
			Proof     string   `json:"proof"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &ans); err != nil || len(ans.Result.Evaluated) != 2 || ans.Result.Proof == "" {
		t.Fatalf("two evaluations and one proof: %s", out)
	}
	// MUTATION: another key (the lookup key, a per-call key) — the client's
	// proof check against the pinned directory key fails, or the tags differ.
	dir, err := introvoprf.DirectoryKey(oh.TestPepper())
	if err != nil {
		t.Fatal(err)
	}
	want, _, err := dir.BlindEvaluateBatchDerand([][]byte{a, b}, append([]byte{1}, make([]byte, 31)...))
	if err != nil {
		t.Fatal(err)
	}
	for i := range want {
		if ans.Result.Evaluated[i] != base64.StdEncoding.EncodeToString(want[i]) {
			t.Fatalf("element %d is not the directory key's evaluation", i)
		}
	}
	ops := oh.CommitWith(t, "INSERT INTO lookup_spent")
	// MUTATION: the token itself stored — a dump could spend it again elsewhere.
	nonce := bytes.Repeat([]byte{1}, 32)
	wantHash := introvoprf.TokenHash(introvoprf.LookupTokenInput(202611, nonce))
	if args := ops[0].Args; len(args) != 3 || args[0] != wantHash || args[1] != float64(202611) || args[2] != float64(clock/60000) {
		got := oh.ArgsOf(ops, "INSERT INTO lookup_spent")
		t.Fatalf("the token's hash, its epoch, the minute: %s", got)
	}
	// MUTATION: the conflict clause dropped — a replay overwrites the spend.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO lookup_spent"), "DO NOTHING") {
		t.Fatal("a second evaluate inserts nothing")
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, wantHash) {
			t.Fatalf("a token hash in the log: %q", l)
		}
	}
}

func TestEvaluate_aTokenEvaluatedBeforeIsSpent(t *testing.T) {
	namespace(notSpent)
	out := oh.RunMain(t, main, body(token(t, 202611, 1), element(t, 202611)))
	// MUTATION: the insert's rows unread — one token pays any number of lookups.
	if !strings.Contains(out, `"code":"LOOKUP_TOKEN_SPENT"`) || strings.Contains(out, "evaluated") {
		t.Fatalf("spent, and no evaluation answered: %s", out)
	}
}

func TestEvaluate_aTokenThatIsNotTheServersIsInvalidAndSpendsNothing(t *testing.T) {
	cases := map[string]map[string]interface{}{
		"y of another nonce": func() map[string]interface{} {
			tok := token(t, 202611, 1)
			tok["y"] = token(t, 202611, 2)["y"]
			return tok
		}(),
		// MUTATION: the intro root accepted — an intro token pays a lookup.
		"an intro token": func() map[string]interface{} {
			nonce := bytes.Repeat([]byte{1}, 32)
			k, _ := introvoprf.DeriveIntroRoot(seed)
			y, _ := k.Evaluate(introvoprf.TokenInput(202611, nonce), introvoprf.IntroInfo(202611))
			return map[string]interface{}{"e": 202611, "t": base64.StdEncoding.EncodeToString(nonce), "y": base64.StdEncoding.EncodeToString(y)}
		}(),
		// MUTATION: the info left without the month — a token of one month passes as another's.
		"a token evaluated under the previous month's info, presented as this month's": func() map[string]interface{} {
			nonce := bytes.Repeat([]byte{3}, 32)
			k, _ := introvoprf.DeriveLookupRoot(seed)
			y, _ := k.Evaluate(introvoprf.LookupTokenInput(202611, nonce), introvoprf.LookupInfo(202610))
			return map[string]interface{}{"e": 202611, "t": base64.StdEncoding.EncodeToString(nonce), "y": base64.StdEncoding.EncodeToString(y)}
		}(),
		// MUTATION: the epoch unchecked — a token of any month redeems.
		"a month two back": token(t, 202609, 1),
	}
	for name, tok := range cases {
		namespace(spent)
		out := oh.RunMain(t, main, body(tok, element(t, 202611)))
		if !strings.Contains(out, `"code":"LOOKUP_TOKEN_INVALID"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: invalid, nothing spent: %s", name, out)
		}
	}
	// The previous month's token still redeems (drawn on the 31st, used on the 1st).
	namespace(spent)
	if out := oh.RunMain(t, main, body(token(t, 202610, 1), element(t, 202611))); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("last month's token: %s", out)
	}
}

func TestEvaluate_shapesAreRefusedByNameAndCostNothing(t *testing.T) {
	good := token(t, 202611, 1)
	e := element(t, 202611)
	cases := []struct {
		name, body, reason string
	}{
		{"no token", body(nil, e), "lookup_token"},
		{"a short nonce", body(map[string]interface{}{"e": 202611, "t": "AAAA", "y": good["y"]}, e), "lookup_token"},
		{"no element", body(good), "blinded"},
		// MUTATION: the bound dropped — a lookup asks three names for one token.
		{"three elements", body(good, e, e, e), "blinded"},
		{"an element of 31 bytes", body(good, e[:31]), "blinded_element"},
		{"the identity", body(good, make([]byte, 32)), "blinded_element"},
	}
	for _, c := range cases {
		namespace(spent)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, `"reason":"`+c.reason+`"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: VALIDATION_FAILED %s, nothing spent: %s", c.name, c.reason, out)
		}
	}
}

func TestEvaluate_aNamespaceWithoutItsSecretsSaysSo(t *testing.T) {
	namespace(spent)
	delete(oh.Host.Secrets, oh.UsernamePepperSecret)
	out := oh.RunMain(t, main, body(token(t, 202611, 1), element(t, 202611)))
	// MUTATION: a missing pepper answered as no such name, or final.
	if !strings.Contains(out, `"reason":"username_pepper_missing"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("no pepper: %s", out)
	}
	namespace(spent)
	delete(oh.Host.Secrets, oh.IntroSeedSecret)
	out = oh.RunMain(t, main, body(token(t, 202611, 1), element(t, 202611)))
	if !strings.Contains(out, `"reason":"intro_seed_missing"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("no seed: %s", out)
	}
}

func TestEvaluate_vector(t *testing.T) {
	oh.CheckOpsVector(t, "directory-evaluate-ops.json", []oh.OpsVectorEntry{
		{Name: "spend the token", Kind: "exec", SQL: spendSQL},
	})
}
