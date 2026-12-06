//go:build !wasip1

// store-sync pulls what the stores say changed, re-reads it, and writes it.
//
// RULE FOR THIS FILE: every assertion traces to the sync's contract or the
// operator's setup checks.
package main

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	now   = int64(1800000000000)
	none  = `{"rows":[]}`
	carol = `{"rows":[{"user_id":"carol"}]}`
)

func pullAnswer(msgs ...[2]string) string {
	var rec []interface{}
	for i, m := range msgs {
		rec = append(rec, map[string]interface{}{"ackId": "ack-" + m[0], "message": map[string]string{
			"messageId": m[0], "data": base64.StdEncoding.EncodeToString([]byte(m[1]))}})
		_ = i
	}
	b, _ := json.Marshal(map[string]interface{}{"receivedMessages": rec})
	return oh.HTTPAnswer(200, string(b))
}

func syncing(apple bool, http []string, queries []string, txs int) {
	oh.ResetHost()
	oh.SetGoogleTestSecrets()
	if apple {
		oh.SetAppleTestSecrets()
	}
	oh.Host.ClockMs = now
	oh.Host.HTTPResults = http
	oh.Host.QueryResults = queries
	for i := 0; i < txs; i++ {
		oh.Host.TxResults = append(oh.Host.TxResults, oh.TxAuto)
	}
	oh.Host.TxReadRows = map[string]string{"SELECT last_verified_at FROM subscriptions": `[{"last_verified_at":1800000000000}]`}
}

const purchased = `{"packageName":"com.example.anchat.dev","subscriptionNotification":{"notificationType":4,"purchaseToken":"tok-1234567890"}}`

func TestSync_anRTDNMessage_isReadAgainAtPlay_writtenThenAcknowledged(t *testing.T) {
	sub := oh.HTTPAnswer(200, oh.GoogleTestSubAnswer(oh.GoogleActive, "vip", "p1m", "2099-01-01T00:00:00Z"))
	syncing(false,
		[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), pullAnswer([2]string{"m1", purchased}), sub,
			oh.HTTPAnswer(200, `{}`), oh.HTTPAnswer(200, `{}`)},
		[]string{none, none, carol, oh.NothingOwed, none, none},
		4)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"written":1`) || !strings.Contains(out, `"apple_unconfigured":1`) {
		t.Fatal(out)
	}
	urls := []string{}
	for _, c := range oh.Host.HTTPCalls {
		urls = append(urls, c.URL)
	}
	// MUTATION: the message acknowledged before its line is written — a crash
	// between the two loses the purchase's state until the 24-hour net.
	ack := -1
	for i, u := range urls {
		if strings.HasSuffix(u, ":acknowledge") && strings.Contains(u, "pubsub") {
			ack = i
		}
	}
	if ack != 3 || oh.Host.HTTPCalls[3].Body != `{"ackIds":["ack-m1"]}` {
		t.Fatalf("acknowledged after the read and the write: %v", urls)
	}
	// The line is bound to the account whose reference the purchase carries.
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO subscriptions"), "INSERT INTO subscriptions"); !strings.Contains(got, " carol VIP GOOGLE ") {
		t.Fatalf("%s", got)
	}
	// Recorded by the message id, the token only hashed.
	rec := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO store_events"), "INSERT INTO store_events")
	if !strings.Contains(rec, "google:m1") || strings.Contains(rec, "tok-1234567890") || !strings.Contains(rec, "written") {
		t.Fatalf("%s", rec)
	}
}

func TestSync_aMessageSeenAlready_isAcknowledgedWithoutAPull(t *testing.T) {
	syncing(false,
		[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), pullAnswer([2]string{"m1", purchased}), oh.HTTPAnswer(200, `{}`), oh.HTTPAnswer(200, `{}`)},
		[]string{`{"rows":[{"n":1}]}`, none, none},
		2)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"duplicate":1`) || strings.Contains(strings.Join(urlsOf(), " "), "subscriptionsv2") {
		t.Fatalf("%s %v", out, urlsOf())
	}
}

func TestSync_PlayDown_acknowledgesNothingAndFailsTheRun(t *testing.T) {
	syncing(false,
		[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), pullAnswer([2]string{"m1", purchased}), oh.HTTPAnswer(503, ``), oh.HTTPAnswer(200, `{}`)},
		[]string{none, none},
		0)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: acknowledged anyway — the purchase is never looked at again by RTDN.
	if !strings.Contains(out, `"STORE_UNAVAILABLE"`) {
		t.Fatal(out)
	}
	for _, c := range oh.Host.HTTPCalls {
		if strings.Contains(c.URL, ":acknowledge") && strings.Contains(c.Body, "ack-m1") {
			t.Fatalf("acknowledged a message it could not apply: %+v", c)
		}
	}
}

func TestSync_unboundAndTestMessages_areOutcomesNotFailures(t *testing.T) {
	test := `{"packageName":"com.example.anchat.dev","testNotification":{"version":"1.0"}}`
	sub := oh.GoogleTestSub(oh.GoogleActive, "vip", "p1m", "2099-01-01T00:00:00Z")
	sub.ExternalAccountIdentifiers = nil
	b, _ := json.Marshal(sub)
	syncing(false,
		[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), pullAnswer([2]string{"t1", test}, [2]string{"m2", purchased}),
			oh.HTTPAnswer(200, string(b)), oh.HTTPAnswer(200, `{}`), oh.HTTPAnswer(200, `{}`)},
		[]string{none, none, none, none, none},
		4)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a purchase nobody claimed bound to someone, or failing the run.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"test":1`) || !strings.Contains(out, `"unbound":1`) {
		t.Fatal(out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, ""), "INSERT INTO subscriptions") {
		t.Fatal("no line written for a purchase no account can be bound to")
	}
}

func TestSync_appleHistory_isReadFromTheCursor_andTheCursorMoves(t *testing.T) {
	note := oh.JWSOf(map[string]interface{}{"notificationType": "TEST", "notificationUUID": "u-1",
		"data": map[string]string{"bundleId": oh.TestBundle, "environment": "Sandbox"}})
	hist := oh.HTTPAnswer(200, `{"notificationHistory":[{"signedPayload":"`+note+`"}],"hasMore":false}`)
	empty := oh.HTTPAnswer(200, `{"notificationHistory":[],"hasMore":false}`)
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.ClockMs = now
	oh.Host.HTTPResults = []string{empty, hist}
	oh.Host.QueryResults = []string{
		`{"rows":[{"value":"1799990000000"}]}`, // production cursor
		none,                                   // sandbox cursor: none yet
		none,                                   // u-1 not seen
		none,                                   // due lines
	}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"test":1`) || !strings.Contains(out, `"google_unconfigured":1`) {
		t.Fatal(out)
	}
	// From the cursor less the overlap, to now; the sandbox from a day back.
	if b := oh.Host.HTTPCalls[0].Body; b != `{"endDate":1800000000000,"startDate":1799989700000}` ||
		!strings.HasPrefix(oh.Host.HTTPCalls[0].URL, oh.AppleProductionHost) {
		t.Fatalf("production: %+v", oh.Host.HTTPCalls[0])
	}
	if b := oh.Host.HTTPCalls[1].Body; b != `{"endDate":1800000000000,"startDate":1799913300000}` {
		t.Fatalf("sandbox: %s", b)
	}
	all := strings.Join(oh.Host.TxOps, "\n")
	if !strings.Contains(all, `"apple-history-production","1800000000000"`) || !strings.Contains(all, `"apple-history-sandbox","1800000000000"`) ||
		!strings.Contains(all, `"apple:u-1"`) {
		t.Fatalf("cursors and the record: %s", all)
	}
}

func TestSync_probe_saysWhatEachStoreAnswered_neverAKey(t *testing.T) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.SetGoogleTestSecrets()
	oh.Host.HTTPResults = []string{
		oh.HTTPAnswer(401, `{"errorCode":4010001}`),
		oh.HTTPAnswer(401, `{"errorCode":4010001}`), // the sandbox, asked after production's 401
		oh.HTTPAnswer(200, `{"access_token":"ya29.secret"}`),
		oh.HTTPAnswer(403, `{"error":{"status":"PERMISSION_DENIED"}}`),
		oh.HTTPAnswer(200, `{"receivedMessages":[]}`),
	}
	out := oh.RunMain(t, main, `{"action":"probe"}`)
	// MUTATION: production's 401 reported alone — the owner cannot tell a bad
	// key from an app not released yet.
	for _, want := range []string{`"apple":{"code":"4010001","environment":"production","ok":false,"production_unreleased":false,"sandbox":{"code":"4010001","ok":false,"status":401},"status":401}`,
		`"publisher":{"code":"PERMISSION_DENIED","ok":false,"status":403}`, `"pubsub":{"ok":true}`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if strings.Contains(out, "ya29") || strings.Contains(out, "PRIVATE KEY") {
		t.Fatal(out)
	}
	// The probe never acknowledges what it pulled.
	for _, c := range oh.Host.HTTPCalls {
		if strings.HasSuffix(c.URL, ":acknowledge") {
			t.Fatal("acknowledged")
		}
	}
}

func TestSync_appleTestNotification_andUnknownActions(t *testing.T) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.HTTPResults = []string{oh.HTTPAnswer(200, `{"testNotificationToken":"tt-1"}`)}
	out := oh.RunMain(t, main, `{"action":"apple-test-notification"}`)
	if !strings.Contains(out, `"environment":"sandbox"`) || !strings.Contains(out, `"test_notification_token":"tt-1"`) ||
		oh.Host.HTTPCalls[0].URL != oh.AppleSandboxHost+"/inApps/v1/notifications/test" {
		t.Fatalf("%s %+v", out, oh.Host.HTTPCalls)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"action":"wipe"}`); !strings.Contains(out, "unknown_action") {
		t.Fatal(out)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"action":"apple-history-probe","environment":"staging"}`); !strings.Contains(out, "unknown_environment") {
		t.Fatal(out)
	}
}

func urlsOf() []string {
	var u []string
	for _, c := range oh.Host.HTTPCalls {
		u = append(u, c.URL)
	}
	return u
}

// Apple answers a production request for the
// development app (never released) with a 401. A namespace whose app lives in
// the sandbox alone (APPLE_ENVIRONMENT sandbox) never asks production, so the
// run reads the sandbox's history and goes on.
func TestSync_aSandboxNamespaceReadsTheSandboxAloneAndNeverProduction(t *testing.T) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.Secrets["APPLE_ENVIRONMENT"] = oh.AppleEnvSandbox
	oh.Host.ClockMs = now
	oh.Host.QueryResults = []string{none, none} // the sandbox's cursor: none yet; due lines
	oh.Host.HTTPResults = []string{oh.HTTPAnswer(200, `{"notificationHistory":[],"hasMore":false}`)}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatal(out)
	}
	// MUTATION: production asked first — its 401 stops the run before the sandbox.
	for _, r := range oh.Host.HTTPCalls {
		if strings.Contains(r.URL, "api.storekit.itunes.apple.com") {
			t.Fatalf("production is never asked: %s", r.URL)
		}
	}
	if len(oh.Host.HTTPCalls) == 0 || !strings.Contains(oh.Host.HTTPCalls[0].URL, "api.storekit-sandbox.itunes.apple.com") {
		t.Fatalf("the sandbox's history is read: %v", oh.Host.HTTPCalls)
	}
}

// A production app before its release day. Apple answers
// production's history 401 and the sandbox's, with the same key, 200; the run
// reads the sandbox and does not fail. Both refusing is the key refused.
func TestSync_aProduction401TheSandboxDoesNotShare_isAnAppNotReleasedYet(t *testing.T) {
	refused := oh.HTTPAnswer(401, `{"errorCode":4010001}`)
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.ClockMs = now
	oh.Host.QueryResults = []string{none, none, none} // production cursor, sandbox cursor, due lines
	oh.Host.HTTPResults = []string{refused, oh.HTTPAnswer(200, `{"notificationHistory":[],"hasMore":false}`)}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: production's 401 failed the run (every five minutes on testnet).
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"apple_production_unreleased":1`) {
		t.Fatal(out)
	}
	if all := strings.Join(oh.Host.TxOps, "\n"); !strings.Contains(all, `"apple-history-sandbox"`) ||
		strings.Contains(all, `"apple-history-production"`) {
		t.Fatalf("the sandbox's cursor moves, production's does not: %s", all)
	}

	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.ClockMs = now
	oh.Host.QueryResults = []string{none, none, none}
	oh.Host.HTTPResults = []string{refused, refused}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	out = oh.RunMain(t, main, `{}`)
	// MUTATION: every production 401 excused — a bad key is never said.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, "apple history production") ||
		!strings.Contains(out, "apple history sandbox") {
		t.Fatalf("both refused: the key, and both passes failed: %s", out)
	}
}

func TestSync_anEnvironmentThatIsNeitherValueIsNotConfigured(t *testing.T) {
	oh.ResetHost()
	oh.SetAppleTestSecrets()
	oh.Host.Secrets["APPLE_ENVIRONMENT"] = "Sandbox"
	out := oh.RunMain(t, main, `{"action":"probe"}`)
	// MUTATION: any value taken — a typo silently picks an environment.
	if !strings.Contains(out, `"apple":{"configured":false}`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("not configured, nothing asked: %s", out)
	}
}

// voidedRun: Google alone, an empty pull, the voided list answered empty; the
// voided cursor is `cursor` (none when "").
func voidedRun(t *testing.T, cursor string) string {
	t.Helper()
	cur := none
	if cursor != "" {
		cur = `{"rows":[{"value":"` + cursor + `"}]}`
	}
	syncing(false,
		[]string{oh.HTTPAnswer(200, `{"access_token":"a"}`), oh.HTTPAnswer(200, `{"receivedMessages":[]}`),
			oh.HTTPAnswer(200, `{"voidedPurchases":[]}`)},
		[]string{cur, none},
		3)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatal(out)
	}
	for _, u := range urlsOf() {
		if strings.Contains(u, "/purchases/voidedpurchases?") {
			return u
		}
	}
	t.Fatalf("the voided list was not asked: %v", urlsOf())
	return ""
}

// Seen once: every run asked the voided list from exactly now - 30 days, and
// Google, measuring "older than 30 days" on its own clock when the request
// arrives, refused it 400 INVALID_ARGUMENT. The start lies a day inside the window.
func TestSync_theVoidedListIsAskedFromInsideGooglesWindow(t *testing.T) {
	day := int64(24 * 60 * 60 * 1000)
	inside := strconv.FormatInt(now-29*day, 10)
	// MUTATION: the window back to 30 days — Google refuses every run.
	if u := voidedRun(t, ""); !strings.HasSuffix(u, "?type=1&startTime="+inside) {
		t.Fatalf("no cursor yet: %s", u)
	}
	// MUTATION: a stored cursor taken as it is — a month without a run refuses every run after.
	if u := voidedRun(t, strconv.FormatInt(now-40*day, 10)); !strings.HasSuffix(u, "?type=1&startTime="+inside) {
		t.Fatalf("a cursor older than the window: %s", u)
	}
	recent := strconv.FormatInt(now-60*60*1000, 10)
	if u := voidedRun(t, recent); !strings.HasSuffix(u, "?type=1&startTime="+recent) {
		t.Fatalf("a recent cursor is kept: %s", u)
	}
}

// Seen once: the voided pass's refusal returned from the run, so neither
// Apple's history nor the 24-hour net ran again after Google was configured.
// Each pass stands alone; the answer names every one that failed.
func TestSync_aGoogleFailureStopsNeitherApple_norTheDuePasses_andIsNamed(t *testing.T) {
	oh.ResetHost()
	oh.SetGoogleTestSecrets()
	oh.SetAppleTestSecrets()
	oh.Host.Secrets["APPLE_ENVIRONMENT"] = oh.AppleEnvSandbox
	oh.Host.ClockMs = now
	oh.Host.HTTPResults = []string{
		oh.HTTPAnswer(200, `{"access_token":"a"}`),
		oh.HTTPAnswer(503, `{"error":{"code":503,"message":"The service is currently unavailable.","status":"UNAVAILABLE"}}`), // the pull
		oh.HTTPAnswer(400, `{"error":{"code":400,"message":"startTime is too old.","status":"INVALID_ARGUMENT"}}`),            // voided
		oh.HTTPAnswer(200, `{"notificationHistory":[],"hasMore":false}`),                                                      // apple sandbox
	}
	oh.Host.QueryResults = []string{none, none, none, none} // voided cursor, apple cursor, apple due, google due
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}      // apple cursor, prune
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a failed pass returns from the run — the passes after it never run.
	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"STORE_UNAVAILABLE"`) ||
		!strings.Contains(out, `"pass":"google rtdn"`) || !strings.Contains(out, `"pass":"google voided"`) ||
		!strings.Contains(out, "startTime is too old.") || !strings.Contains(out, `"failed_passes":2`) {
		t.Fatal(out)
	}
	if !strings.Contains(strings.Join(urlsOf(), " "), oh.AppleSandboxHost+"/inApps/v1/notifications/history") {
		t.Fatalf("Apple's history is read: %v", urlsOf())
	}
	due := map[string]bool{}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM subscriptions") {
			due[strings.SplitN(strings.TrimPrefix(q.Args, `["`), `"`, 2)[0]] = true
		}
	}
	if !due[oh.SourceApple] || !due[oh.SourceGoogle] {
		t.Fatalf("both due passes run: %v", oh.Host.Queries)
	}
	all := strings.Join(oh.Host.TxOps, "\n")
	if !strings.Contains(all, `"apple-history-sandbox"`) || !strings.Contains(all, "DELETE FROM store_purchase_intents") {
		t.Fatalf("Apple's cursor moves and the prune runs: %s", all)
	}
	// Nothing past what failed moved: no voided cursor, no RTDN acknowledgement.
	if strings.Contains(all, `"google-voided"`) || strings.Contains(strings.Join(urlsOf(), " "), ":acknowledge") {
		t.Fatalf("a failed pass advanced: %s %v", all, urlsOf())
	}
}

// Secrets that are set and wrong are a failure, not "unconfigured", and the
// passes that need them are named as skipped.
func TestSync_unreadableGoogleSecrets_failTheRun_andNameTheSkippedPasses(t *testing.T) {
	oh.ResetHost()
	oh.SetGoogleTestSecrets()
	oh.Host.Secrets["GOOGLE_RTDN_SUBSCRIPTION"] = "play-rtdn"
	oh.Host.ClockMs = now
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: logged and counted as google_unconfigured — the run answers ok with Google never read.
	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"pass":"google config"`) ||
		!strings.Contains(out, `"skipped":["google rtdn","google voided","google due"]`) ||
		strings.Contains(out, "google_unconfigured") || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("%s %v", out, urlsOf())
	}
}
