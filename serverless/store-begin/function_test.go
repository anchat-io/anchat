//go:build !wasip1

// store-begin mints the reference an App Store or Play purchase carries
// (the client contract).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`

func begin(queries ...string) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.SetGoogleTestSecrets()
	oh.Host.ClockMs = 1800000000000
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = append([]string{finished}, queries...)
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestBegin_mintsARandomReference_boundToTheCallerAndTheProduct(t *testing.T) {
	begin(`[]`, `[{"n":0}]`)
	out := oh.RunMain(t, main, `{"store":"apple","product_id":"com.example.anchat.dev.vip.1m"}`)
	var ack struct {
		Result struct {
			Ref       string `json:"ref"`
			ExpiresAt string `json:"expires_at"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &ack); err != nil || !oh.ValidStoreRef(ack.Result.Ref) {
		t.Fatalf("a v4 UUID (Apple's appAccountToken is one): %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO store_purchase_intents")
	args := oh.ArgsOf(ops, "INSERT INTO store_purchase_intents")
	// MUTATION: the reference derived from the account — the stores would hold
	// something that names it.
	if strings.Contains(ack.Result.Ref, "carol") || !strings.Contains(args, ack.Result.Ref+" carol apple com.example.anchat.dev.vip.1m 1.8e+12 1.8012096e+12") {
		t.Fatalf("the reference, the caller, the store, the product, its 14 days: %s", args)
	}
	if ack.Result.ExpiresAt != oh.SQLiteTime(1801209600000) {
		t.Fatalf("%s", out)
	}
}

func TestBegin_refusesWhatTheNamespaceDoesNotSell(t *testing.T) {
	for _, body := range []string{
		`{"store":"apple","product_id":"com.example.anchat.vip.1m"}`, // the production app's
		`{"store":"apple","product_id":"premium:p1m"}`,
		`{"store":"google","product_id":"com.example.anchat.dev.vip.1m"}`,
		`{"store":"google","product_id":"vip:p2m"}`,
		// MUTATION: p6m-v2 accepted under VIP, which has no such plan.
		`{"store":"google","product_id":"vip:p6m-v2"}`,
	} {
		begin()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"unknown_product"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: %s", body, out)
		}
	}
	begin()
	if out := oh.RunMain(t, main, `{"store":"crypto","product_id":"x"}`); !strings.Contains(out, `"unknown_store"`) {
		t.Fatal(out)
	}
}

func TestBegin_aStoreWithoutItsSecrets_waitsForThem(t *testing.T) {
	begin()
	delete(oh.Host.Secrets, "APPLE_IAP_KEY_P8")
	out := oh.RunMain(t, main, `{"store":"apple","product_id":"com.example.anchat.dev.vip.1m"}`)
	// MUTATION: a final refusal — the app tells the user the plan does not exist.
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, "store_apple_unconfigured") {
		t.Fatal(out)
	}
	begin()
	delete(oh.Host.Secrets, "GOOGLE_RTDN_SUBSCRIPTION")
	if out := oh.RunMain(t, main, `{"store":"google","product_id":"vip:p1m"}`); !strings.Contains(out, "store_google_unconfigured") {
		t.Fatal(out)
	}
}

func TestBegin_theOtherStoreAlreadyCovers_isRefusedByName(t *testing.T) {
	begin(`[{"tier":"VIP"}]`)
	out := oh.RunMain(t, main, `{"store":"apple","product_id":"com.example.anchat.dev.premium.1m"}`)
	// MUTATION: a second subscription from the other store (App Store 3.1.2(b)).
	if !strings.Contains(out, `"ALREADY_ENTITLED"`) || !strings.Contains(out, `"store":"google"`) || !strings.Contains(out, `"tier":"VIP"`) {
		t.Fatal(out)
	}
	q := oh.Host.Queries[1]
	// Only the OTHER store's granting, auto-renewing lines: a change on the same
	// store is the store's own upgrade.
	if !strings.Contains(q.Args, "GOOGLE") || !strings.Contains(q.Query, "auto_renew = 1") || !strings.Contains(q.Query, oh.SubscriptionGrantsSQL) {
		t.Fatalf("%+v", q)
	}
	// A lower tier held elsewhere does not block an upgrade.
	begin(`[{"tier":"PREMIUM"}]`, `[{"n":0}]`)
	if out := oh.RunMain(t, main, `{"store":"apple","product_id":"com.example.anchat.dev.vip.1y"}`); !strings.Contains(out, `"ok":true`) {
		t.Fatal(out)
	}
}

func TestBegin_twentyOpenReferencesADay(t *testing.T) {
	begin(`[]`, `[{"n":20}]`)
	out := oh.RunMain(t, main, `{"store":"google","product_id":"vip:p1m"}`)
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"retry_after":3600`) || len(oh.Host.TxOps) != 0 {
		t.Fatal(out)
	}
	// MUTATION: a failed read taken for "none open".
	begin(`[]`)
	if out := oh.RunMain(t, main, `{"store":"google","product_id":"vip:p1m"}`); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatal(out)
	}
}

// Premium 6 months is base plan `p6m-v2` on the production app (its `p6m` was
// activated monthly and is deactivated for ever) and `p6m` on the development app.
// MUTATION: p6m-v2 refused as unknown_product — no the production app Premium 6 months
// purchase could begin.
func TestBegin_premiumSixMonthsUnderEitherBasePlan(t *testing.T) {
	for _, id := range []string{"premium:p6m-v2", "premium:p6m"} {
		begin(`[]`, `[{"n":0}]`)
		out := oh.RunMain(t, main, `{"store":"google","product_id":"`+id+`"}`)
		args := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO store_purchase_intents"), "INSERT INTO store_purchase_intents")
		if !strings.Contains(out, `"ref"`) || !strings.Contains(args, " google "+id+" ") {
			t.Fatalf("%s: %s %s", id, out, args)
		}
	}
}
