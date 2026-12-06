//go:build !wasip1

// store-refresh reads the caller's store lines from the stores again
// (the client contract).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"carol","is_active":1}]`
	now      = int64(1800000000000)
)

func refreshing(held string, http []string, queries ...string) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.SetGoogleTestSecrets()
	oh.Host.ClockMs = now
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = append([]string{finished, held}, queries...)
	oh.Host.HTTPResults = http
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	oh.Host.TxReadRows = map[string]string{"SELECT last_verified_at FROM subscriptions": `[{"last_verified_at":1800000000000}]`}
}

func TestRefresh_pullsEachHeldLineAndWritesWhatChanged(t *testing.T) {
	held := `[{"source":"APPLE","store_id":"2000000111","last_verified_at":1700000000000}]`
	apple := oh.HTTPAnswer(200, oh.AppleStatusesAnswer(oh.AppleStatusActive,
		oh.AppleTestTx("com.example.anchat.dev.premium.1y", 4070908800000), oh.AppleRenewal{AutoRenewStatus: 0}))
	stored := `{"rows":[{"subscription_id":"s","user_id":"carol","tier":"PREMIUM","state":"ACTIVE","starts_at":"s","granting":1}]}`
	refreshing(held, []string{apple}, stored, `{"rows":[{"user_id":"carol"}]}`, oh.NothingOwed)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"lines":1`) || !strings.Contains(out, `"pulled":1`) || !strings.Contains(out, `"changed":1`) {
		t.Fatal(out)
	}
	if !strings.HasSuffix(oh.Host.HTTPCalls[0].URL, "/inApps/v1/subscriptions/2000000111") {
		t.Fatalf("pulled by the line's own id: %+v", oh.Host.HTTPCalls)
	}
	// The cancellation the store reports reaches the line.
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO subscriptions"), "INSERT INTO subscriptions"); !strings.Contains(got, " CANCELED ") {
		t.Fatalf("%s", got)
	}
	// Only the caller's store lines are read.
	if q := oh.Host.Queries[1]; !strings.Contains(q.Query, "source IN ('APPLE', 'GOOGLE')") || !strings.Contains(q.Args, "carol") {
		t.Fatalf("%+v", q)
	}
}

func TestRefresh_aLineVerifiedThisMinute_isNotPulledAgain(t *testing.T) {
	held := `[{"source":"GOOGLE","store_id":"tok-1234567890","last_verified_at":1799999990000}]`
	refreshing(held, nil)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: an app asking in a loop costs Play a call each time.
	if !strings.Contains(out, `"pulled":0`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("%s %+v", out, oh.Host.HTTPCalls)
	}
}

func TestRefresh_aTokenPlayDropped_isLeftAsHeld_andAFailureIsNamed(t *testing.T) {
	held := `[{"source":"GOOGLE","store_id":"tok-1234567890","last_verified_at":0}]`
	refreshing(held, []string{oh.HTTPAnswer(200, `{"access_token":"a"}`), oh.HTTPAnswer(410, ``)})
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"ok":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatal(out)
	}
	refreshing(held, []string{oh.HTTPAnswer(200, `{"access_token":"a"}`), oh.HTTPAnswer(500, ``)})
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"STORE_UNAVAILABLE"`) {
		t.Fatal(out)
	}
	refreshing(held, nil)
	delete(oh.Host.Secrets, "GOOGLE_PLAY_PACKAGE")
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, "store_google_unconfigured") {
		t.Fatal(out)
	}
	// MUTATION: a failed read answered as "no lines".
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatal(out)
	}
}
