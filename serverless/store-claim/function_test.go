//go:build !wasip1

// store-claim binds a purchase the app names to the caller after asking Apple
// or Google for it (the client contract).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"carol","is_active":1}]`
	noLine   = `{"rows":[]}`
	carolRef = `{"rows":[{"user_id":"carol"}]}`
	daveRef  = `{"rows":[{"user_id":"dave"}]}`
	now      = int64(1800000000000)
	until    = int64(4070908800000) // 2099
)

func claiming(http []string, queries ...string) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.SetGoogleTestSecrets()
	oh.Host.ClockMs = now
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = append([]string{finished}, queries...)
	oh.Host.HTTPResults = http
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.TxReadRows = map[string]string{"SELECT last_verified_at FROM subscriptions": `[{"last_verified_at":1800000000000}]`}
}

func appleActive(product string) string {
	return oh.HTTPAnswer(200, oh.AppleStatusesAnswer(oh.AppleStatusActive, oh.AppleTestTx(product, until),
		oh.AppleRenewal{AutoRenewStatus: 1}))
}

func TestClaim_apple_asksAppleAndBindsTheLineToTheCaller(t *testing.T) {
	claiming([]string{appleActive("com.example.anchat.dev.vip.1y")}, noLine, carolRef, oh.NothingOwed)
	out := oh.RunMain(t, main, `{"store":"apple","transaction_id":"2000000222"}`)
	for _, want := range []string{`"ok":true`, `"tier":"VIP"`, `"state":"ACTIVE"`, `"outcome":"bound"`,
		`"access_until":"2099-01-01 00:00:00"`, `"subscription_id":"sub_apple_`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the client's word believed — no call to Apple.
	if len(oh.Host.HTTPCalls) != 1 || !strings.HasSuffix(oh.Host.HTTPCalls[0].URL, "/inApps/v1/subscriptions/2000000222") {
		t.Fatalf("Apple is asked: %+v", oh.Host.HTTPCalls)
	}
	ops := oh.CommitWith(t, "INSERT INTO subscriptions", "INSERT INTO fanout_owed", "UPDATE store_purchase_intents")
	if got := oh.ArgsOf(ops, "INSERT INTO subscriptions"); !strings.Contains(got, " carol VIP APPLE ") || !strings.Contains(got, "2000000111") {
		t.Fatalf("carol's line, by the original transaction: %s", got)
	}
	// The answer and the log never carry the store's id.
	if strings.Contains(out, "2000000111") {
		t.Fatal(out)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "2000000111") || strings.Contains(l, "2000000222") {
			t.Fatalf("a store id in the log: %s", l)
		}
	}
}

func TestClaim_google_asksPlayWritesAndAcknowledges(t *testing.T) {
	sub := oh.GoogleTestSub(oh.GoogleActive, "premium", "p1m", "2099-01-01T00:00:00Z")
	sub.AcknowledgementState = "ACKNOWLEDGEMENT_STATE_PENDING"
	body := oh.HTTPAnswer(200, mustJSON(t, sub))
	claiming([]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), body, oh.HTTPAnswer(200, `{}`)}, noLine, carolRef, oh.NothingOwed)
	out := oh.RunMain(t, main, `{"store":"google","purchase_token":"tok-1234567890"}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"tier":"PREMIUM"`) {
		t.Fatal(out)
	}
	// MUTATION: the purchase left unacknowledged — Play refunds it in three days.
	if n := len(oh.Host.HTTPCalls); n != 3 || !strings.HasSuffix(oh.Host.HTTPCalls[2].URL, ":acknowledge") {
		t.Fatalf("acknowledged by the server: %+v", oh.Host.HTTPCalls)
	}
	if strings.Contains(out, "tok-1234567890") {
		t.Fatal(out)
	}
}

func TestClaim_eachFailureHasItsName(t *testing.T) {
	notFound := oh.HTTPAnswer(404, `{"errorCode":4040010}`)
	cases := []struct {
		name, body string
		http       []string
		queries    []string
		want       string
		retryable  bool
	}{
		{"not a transaction id", `{"store":"apple","transaction_id":"abc"}`, nil, nil, "transaction_id_malformed", false},
		{"not a token", `{"store":"google","purchase_token":"a b"}`, nil, nil, "purchase_token_malformed", false},
		{"both ids", `{"store":"apple","transaction_id":"1","purchase_token":"tok-1234567890"}`, nil, nil, "transaction_id_malformed", false},
		{"unknown to Apple, production and sandbox", `{"store":"apple","transaction_id":"1"}`, []string{notFound, notFound}, nil, "STORE_PURCHASE_NOT_FOUND", false},
		{"Apple down", `{"store":"apple","transaction_id":"1"}`, []string{oh.HTTPAnswer(503, ``)}, nil, "STORE_UNAVAILABLE", true},
		// Production refusing alone is an app not released yet: the sandbox refusing too is the key.
		{"the key refused", `{"store":"apple","transaction_id":"1"}`, []string{oh.HTTPAnswer(401, ``), oh.HTTPAnswer(401, ``)}, nil, "store_apple_unauthorized", true},
		// MUTATION: production's 401 final — every TestFlight purchase BUY-004.
		{"production refused, the sandbox does not know it", `{"store":"apple","transaction_id":"1"}`, []string{oh.HTTPAnswer(401, ``), notFound}, nil, "STORE_PURCHASE_NOT_FOUND", false},
		{"another product", `{"store":"apple","transaction_id":"1"}`, []string{appleActive("com.example.anchat.dev.gold.1m")}, nil, "STORE_UNKNOWN_PRODUCT", false},
		// MUTATION: a purchase minted for another account bound to the caller.
		{"another account's reference", `{"store":"apple","transaction_id":"1"}`, []string{appleActive("com.example.anchat.dev.vip.1m")},
			[]string{noLine, daveRef}, "STORE_PURCHASE_OTHER_ACCOUNT", false},
		{"held by another account", `{"store":"apple","transaction_id":"1"}`, []string{appleActive("com.example.anchat.dev.vip.1m")},
			[]string{`{"rows":[{"subscription_id":"x","user_id":"dave","tier":"VIP","state":"ACTIVE","starts_at":"s","granting":1}]}`, noLine},
			"STORE_PURCHASE_OTHER_ACCOUNT", false},
		{"a pending Play purchase", `{"store":"google","purchase_token":"tok-1234567890"}`,
			[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), oh.HTTPAnswer(200, oh.GoogleTestSubAnswer(oh.GooglePending, "vip", "p1m", "2099-01-01T00:00:00Z"))},
			nil, "STORE_PURCHASE_PENDING", false},
	}
	for _, c := range cases {
		claiming(c.http, c.queries...)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, c.want) || strings.Contains(out, `"retryable":true`) != c.retryable {
			t.Errorf("%s: %s", c.name, out)
		}
		// Nothing written on any refusal.
		if len(oh.Host.TxOps) != 0 {
			t.Errorf("%s: %d commits", c.name, len(oh.Host.TxOps))
		}
	}
}

func TestClaim_unconfigured(t *testing.T) {
	claiming(nil)
	delete(oh.Host.Secrets, "APPLE_BUNDLE_ID")
	if out := oh.RunMain(t, main, `{"store":"apple","transaction_id":"1"}`); !strings.Contains(out, "store_apple_unconfigured") ||
		len(oh.Host.HTTPCalls) != 0 {
		t.Fatal(out)
	}
}

func mustJSON(t *testing.T, v interface{}) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
