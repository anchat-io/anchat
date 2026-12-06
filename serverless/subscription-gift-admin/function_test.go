//go:build !wasip1

// subscription-gift-admin creates, lists, revokes and reads the gift codes. The server holds only a code's hash.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const hash = "37aa7eb3432e67f9f40b472b710867453c55ab9fa979595e32a7c243d1420b4a"

const clock = int64(1761213600000)

func createBody(over string) string {
	return `{"action":"create","code_hash":"` + hash + `","tier":"VIP","period":"6mo","max_redemptions":3,"expires_at":` +
		"1761300000000" + over + `}`
}

const heldRow = `{"rows":[{"code_hash":"` + hash + `","tier":"VIP","period":"6mo","max_redemptions":3,"redeemed_count":0,"expires_at":1761300000000,"revoked_at":null,"note":"for Ann","created_at":1761213600000}]}`

func admin() {
	oh.ResetHost()
	oh.Host.ClockMs = clock
}

func TestCreate_writesTheHashOfTheCode_inOneInsert_andAnswersTheRow(t *testing.T) {
	admin()
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.QueryResults = []string{heldRow}
	out := oh.RunMain(t, main, createBody(`,"note":"for Ann"`))
	for _, want := range []string{`"ok":true`, `"code_hash":"` + hash + `"`, `"tier":"VIP"`, `"period":"6mo"`,
		`"max_redemptions":3`, `"redeemed_count":0`, `"revoked_at":null`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	ops := oh.CommitWith(t, "INSERT INTO gift_codes")
	if len(ops) != 1 {
		t.Fatalf("one insert, got %v", ops)
	}
	// MUTATION: a count other than zero, or a revoked moment, on a new code.
	if !strings.Contains(ops[0].SQL, "redeemed_count") || !strings.Contains(ops[0].SQL, "0, ?, NULL") {
		t.Fatalf("a new code has no redemptions and is not revoked: %s", ops[0].SQL)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO gift_codes"); !strings.Contains(got, hash) || !strings.Contains(got, "for Ann") {
		t.Fatalf("the hash and the note are bound: %s", got)
	}
}

func TestCreate_aHashHeldAlready_isRefusedByName_andNeverOverwritten(t *testing.T) {
	admin()
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"UNIQUE constraint failed","code":"CONSTRAINT_VIOLATION"}]}`}
	out := oh.RunMain(t, main, createBody(``))
	// MUTATION: INSERT OR REPLACE — a second create resets a code's count and limits.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "code_exists") {
		t.Fatalf("want CONFLICT code_exists, got %s", out)
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "OR REPLACE") || strings.Contains(tx, "ON CONFLICT") {
			t.Fatalf("a plain insert: %s", tx)
		}
	}
}

func TestCreate_isValidatedAndWritesNothingWhenWrong(t *testing.T) {
	for name, body := range map[string]string{
		"a hash in capitals":    strings.Replace(createBody(``), hash, strings.ToUpper(hash), 1),
		"a short hash":          strings.Replace(createBody(``), hash, hash[:63], 1),
		"a tier of Free":        strings.Replace(createBody(``), `"VIP"`, `"FREE"`, 1),
		"a period of 2mo":       strings.Replace(createBody(``), `"6mo"`, `"2mo"`, 1),
		"no uses":               strings.Replace(createBody(``), `"max_redemptions":3`, `"max_redemptions":0`, 1),
		"too many uses":         strings.Replace(createBody(``), `"max_redemptions":3`, `"max_redemptions":10001`, 1),
		"an expiry that passed": strings.Replace(createBody(``), `1761300000000`, `1761213600000`, 1),
		"a long note":           createBody(`,"note":"` + strings.Repeat("x", 201) + `"`),
		"a code in the hash":    strings.Replace(createBody(``), hash, "7ZXK0M3Q9R4TV8WH", 1),
		"no action":             `{}`,
	} {
		admin()
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want VALIDATION_FAILED and nothing written, got %s", name, out)
		}
	}
}

func TestList_answersEveryCodeByHash_withTheClock_andWritesNothing(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{heldRow}
	out := oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(out, `"codes":[{`) || !strings.Contains(out, hash) || !strings.Contains(out, `"now":`+json.Number("1761213600000").String()) ||
		len(oh.Host.TxOps) != 0 || len(oh.Host.Executes) != 0 {
		t.Fatalf("want the codes and the clock, nothing written; got %s", out)
	}
	// An empty namespace answers an empty list, not null.
	admin()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	out = oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(out, `"codes":[]`) {
		t.Fatalf("want an empty list, got %s", out)
	}
}

func TestRevoke_setsTheMomentOnce_andSaysWhetherItDidNow(t *testing.T) {
	admin()
	oh.Host.RowsAffected = 1
	revoked := strings.Replace(heldRow, `"revoked_at":null`, `"revoked_at":1761213600000`, 1)
	oh.Host.QueryResults = []string{revoked}
	out := oh.RunMain(t, main, `{"action":"revoke","code_hash":"`+hash+`"}`)
	// MUTATION: no `revoked_at IS NULL` — a second revoke moves the moment.
	if len(oh.Host.Executes) != 1 || !strings.Contains(oh.Host.Executes[0].Query, "revoked_at IS NULL") ||
		!strings.Contains(out, `"revoked_now":true`) || !strings.Contains(out, `"revoked_at":1761213600000`) {
		t.Fatalf("want one guarded update and revoked_now, got %s / %+v", out, oh.Host.Executes)
	}
	admin()
	oh.Host.RowsAffected = 0
	oh.Host.QueryResults = []string{revoked}
	out = oh.RunMain(t, main, `{"action":"revoke","code_hash":"`+hash+`"}`)
	if !strings.Contains(out, `"revoked_now":false`) {
		t.Fatalf("a code revoked before is said to be, got %s", out)
	}
}

func TestRevoke_aCodeThatDoesNotExist_isNotFound(t *testing.T) {
	admin()
	oh.Host.RowsAffected = 0
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	out := oh.RunMain(t, main, `{"action":"revoke","code_hash":"`+hash+`"}`)
	if !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

func TestRedemptions_answerTheCodeAndWhoRedeemedIt(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{heldRow, `{"rows":[{"user_id":"carol","redeemed_at":1761213600000}]}`}
	out := oh.RunMain(t, main, `{"action":"redemptions","code_hash":"`+hash+`"}`)
	if !strings.Contains(out, `"user_id":"carol"`) || !strings.Contains(out, `"redeemed_at":1761213600000`) || !strings.Contains(out, `"code":{`) {
		t.Fatalf("want the code and its redemptions, got %s", out)
	}
	admin()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	out = oh.RunMain(t, main, `{"action":"redemptions","code_hash":"`+hash+`"}`)
	if !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND for a hash that is no code, got %s", out)
	}
}

func TestAnAnswerNeverCarriesAPlaintextCode(t *testing.T) {
	// The function is never given a code, only its hash; a request that carries
	// one in another field is not read.
	admin()
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.QueryResults = []string{heldRow}
	out := oh.RunMain(t, main, createBody(`,"code":"7ZXK0M3Q9R4TV8WH"`))
	if strings.Contains(out, "7ZXK0M3Q9R4TV8WH") || strings.Contains(strings.Join(oh.Host.TxOps, ""), "7ZXK0M3Q9R4TV8WH") {
		t.Fatalf("a plaintext code reached an answer or a statement: %s", out)
	}
}
