//go:build !wasip1

package oramahost

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/url"
	"strings"
	"testing"
)

// The server's own calls to Apple and Google, against scripted answers (the
// host fake): the token each call carries is verified here with the public key,
// the URL and body are the API's, and each answer — found, not found in
// production but in the sandbox, refused, rate limited, malformed — becomes
// exactly one outcome. What only real store keys can show is
// `store-sync {"action":"probe"}`.

func testKeys(t *testing.T) { t.Helper(); makeTestKeys() }

func appleSecrets(t *testing.T) { t.Helper(); SetAppleTestSecrets() }

func googleSecrets(t *testing.T) { t.Helper(); SetGoogleTestSecrets() }

func jwsOf(payload interface{}) string { return JWSOf(payload) }

// verifyES256 checks a compact JWS under the test P-256 key and returns its
// header and claims.
func verifyES256(t *testing.T, jws string) (map[string]interface{}, map[string]interface{}) {
	t.Helper()
	p := strings.Split(jws, ".")
	if len(p) != 3 {
		t.Fatalf("not a JWS: %q", jws)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(p[2])
	if len(sig) != 64 {
		t.Fatalf("an ES256 signature is r||s, 64 bytes; got %d", len(sig))
	}
	sum := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if !ecdsa.Verify(&testECKey.PublicKey, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("the ES256 signature does not verify under the key")
	}
	return decodeSeg(t, p[0]), decodeSeg(t, p[1])
}

func decodeSeg(t *testing.T, s string) map[string]interface{} {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]interface{}
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func bearerOf(t *testing.T, c HTTPCall) string {
	t.Helper()
	var h map[string]string
	if err := json.Unmarshal([]byte(c.Headers), &h); err != nil {
		t.Fatalf("headers: %v", err)
	}
	return strings.TrimPrefix(h["Authorization"], "Bearer ")
}

func httpAnswer(status int, body string) string { return HTTPAnswer(status, body) }

func appleStatuses(status int, tx AppleTransaction, rn AppleRenewal) string {
	return AppleStatusesAnswer(status, tx, rn)
}

func TestSignES256_isAnAppleServerAPIToken(t *testing.T) {
	ResetHost()
	appleSecrets(t)
	Host.ClockMs = t0
	Host.HTTPResults = []string{httpAnswer(200, appleStatuses(AppleStatusActive, appleTx(bundle+".vip.1m", t0+day), renewal(1, "")))}
	c, ok := AppleConfigured()
	if !ok {
		t.Fatal("configured")
	}
	if _, err := AppleLines(c, "2000000222"); err != nil {
		t.Fatal(err)
	}
	h, claims := verifyES256(t, bearerOf(t, Host.HTTPCalls[0]))
	// MUTATION: a token Apple refuses — the wrong algorithm, no key id, the wrong audience or app.
	if h["alg"] != "ES256" || h["kid"] != "2X9R4HXF34" || h["typ"] != "JWT" {
		t.Fatalf("header %v", h)
	}
	if claims["iss"] != "57246542-96fe-1a63-e053-0824d011072a" || claims["aud"] != "appstoreconnect-v1" ||
		claims["bid"] != bundle || claims["iat"].(float64) != float64(t0/1000) ||
		claims["exp"].(float64)-claims["iat"].(float64) > 3600 {
		t.Fatalf("claims %v", claims)
	}
	if got := Host.HTTPCalls[0]; got.Method != "GET" || got.URL != AppleProductionHost+"/inApps/v1/subscriptions/2000000222" {
		t.Fatalf("the statuses read: %+v", got)
	}
}

func TestAppleLines_productionThenSandbox_thenNotFound(t *testing.T) {
	ResetHost()
	appleSecrets(t)
	notFound := httpAnswer(404, `{"errorCode":4040010,"errorMessage":"Transaction id not found."}`)
	Host.HTTPResults = []string{notFound, httpAnswer(200, appleStatuses(AppleStatusActive, appleTx(bundle+".premium.1m", NowMillis()+day), renewal(1, "")))}
	c, _ := AppleConfigured()
	lines, err := AppleLines(c, "2000000222")
	// MUTATION: production only — every TestFlight and App Review purchase "not found".
	if err != nil || len(lines) != 1 || lines[0].Tier != "PREMIUM" || len(Host.HTTPCalls) != 2 ||
		!strings.HasPrefix(Host.HTTPCalls[1].URL, AppleSandboxHost) {
		t.Fatalf("the sandbox is asked next: %v %v %+v", lines, err, Host.HTTPCalls)
	}
	ResetHost()
	appleSecrets(t)
	Host.HTTPResults = []string{notFound, notFound}
	if _, err := AppleLines(c, "2000000222"); !errors.Is(err, ErrStoreNotFound) {
		t.Fatalf("neither knows it: %v", err)
	}
}

// The development app has no production record at
// Apple, which answers a production request for it 401. A sandbox namespace asks
// the sandbox alone; a production one goes on to the sandbox on a 401 only
// (storeapple_test.go), never on a 403.
func TestAppleLines_aSandboxNamespaceAsksTheSandboxAlone(t *testing.T) {
	ResetHost()
	appleSecrets(t)
	Host.Secrets["APPLE_ENVIRONMENT"] = AppleEnvSandbox
	Host.HTTPResults = []string{httpAnswer(200, appleStatuses(AppleStatusActive, appleTx(bundle+".premium.1m", NowMillis()+day), renewal(1, "")))}
	c, ok := AppleConfigured()
	lines, err := AppleLines(c, "2000000222")
	// MUTATION: production asked first — its 401 refuses every sandbox purchase.
	if !ok || err != nil || len(lines) != 1 || len(Host.HTTPCalls) != 1 ||
		!strings.HasPrefix(Host.HTTPCalls[0].URL, AppleSandboxHost) {
		t.Fatalf("the sandbox alone: %v %v %+v", lines, err, Host.HTTPCalls)
	}
	ResetHost()
	appleSecrets(t)
	Host.HTTPResults = []string{httpAnswer(403, ``)}
	c, _ = AppleConfigured()
	// MUTATION: any failure falls back to the sandbox — a forbidden key looks like a missing purchase.
	if _, err := AppleLines(c, "1"); len(Host.HTTPCalls) != 1 {
		t.Fatalf("a production 403 is not a reason to ask the sandbox: %v %+v", err, Host.HTTPCalls)
	}
}

func TestAppleConfigured_theEnvironmentIsSaidNeverGuessed(t *testing.T) {
	for _, v := range []string{"", "Sandbox", "prod"} {
		ResetHost()
		appleSecrets(t)
		Host.Secrets["APPLE_ENVIRONMENT"] = v
		// MUTATION: a missing or misspelt value defaults to an environment.
		if _, ok := AppleConfigured(); ok {
			t.Fatalf("%q: not configured", v)
		}
	}
}

func TestAppleLines_failuresAreNamed(t *testing.T) {
	c := func() AppleConfig { ResetHost(); appleSecrets(t); cfg, _ := AppleConfigured(); return cfg }
	cfg := c()
	// Production's 401 is asked again of the sandbox; both refusing is the key.
	Host.HTTPResults = []string{httpAnswer(401, ``), httpAnswer(401, ``)}
	_, err := AppleLines(cfg, "1")
	if ce, ok := err.(*StoreCallError); !ok || !ce.Unauthorized || ce.Retryable {
		t.Fatalf("401: the namespace's key refused: %#v", err)
	}
	cfg = c()
	b, _ := json.Marshal(HTTPResponse{Status: 429, Headers: map[string][]string{"Retry-After": {"30"}}})
	Host.HTTPResults = []string{string(b)}
	_, err = AppleLines(cfg, "1")
	if ce, ok := err.(*StoreCallError); !ok || !ce.Retryable || ce.RetryAfter != 30 {
		t.Fatalf("429: retryable with its wait: %#v", err)
	}
	cfg = c()
	Host.HTTPResults = []string{httpAnswer(0, ``)}
	if _, err = AppleLines(cfg, "1"); err.(*StoreCallError).Retryable != true {
		t.Fatal("no answer: retryable")
	}
	// MUTATION: another app's statuses taken (the API answers for the key's account).
	cfg = c()
	other := strings.Replace(appleStatuses(AppleStatusActive, appleTx(bundle+".vip.1m", t0+day), renewal(1, "")), `"bundleId":"com.example.anchat.dev"`, `"bundleId":"io.other"`, 1)
	Host.HTTPResults = []string{httpAnswer(200, other)}
	if _, err = AppleLines(cfg, "1"); !errors.Is(err, ErrStoreWrongApp) {
		t.Fatalf("another app: %v", err)
	}
	cfg = c()
	Host.HTTPResults = []string{httpAnswer(200, `{"bundleId":"com.example.anchat.dev","data":[{"lastTransactions":[{"status":1,"signedTransactionInfo":"x"}]}]}`)}
	if _, err = AppleLines(cfg, "1"); !errors.Is(err, ErrStoreMalformed) {
		t.Fatalf("a JWS that is not one: %v", err)
	}
	// The key unreadable: said, never shown.
	ResetHost()
	appleSecrets(t)
	Host.Secrets["APPLE_IAP_KEY_P8"] = "-----BEGIN PRIVATE KEY-----\nnotakey\n-----END PRIVATE KEY-----"
	cfg, _ = AppleConfigured()
	if _, err = AppleLines(cfg, "1"); !errors.Is(err, errStoreKey) || len(Host.HTTPCalls) != 0 {
		t.Fatalf("a key that is no key: %v", err)
	}
}

func TestAppleHistoryPage_readsEachNotification(t *testing.T) {
	ResetHost()
	appleSecrets(t)
	tx := appleTx(bundle+".premium.1m", t0+day)
	note := func(uuid, typ string, withTx bool) string {
		p := map[string]interface{}{"notificationType": typ, "notificationUUID": uuid,
			"data": map[string]interface{}{"bundleId": bundle, "environment": "Sandbox"}}
		if withTx {
			p["data"].(map[string]interface{})["signedTransactionInfo"] = jwsOf(tx)
		}
		return jwsOf(p)
	}
	b, _ := json.Marshal(map[string]interface{}{
		"notificationHistory": []interface{}{
			map[string]string{"signedPayload": note("u-1", "DID_RENEW", true)},
			map[string]string{"signedPayload": note("u-2", "TEST", false)},
		},
		"hasMore": true, "paginationToken": "page+2",
	})
	Host.HTTPResults = []string{httpAnswer(200, string(b))}
	c, _ := AppleConfigured()
	notes, next, err := AppleHistoryPage(c, AppleSandboxHost, t0-day, t0, "page/1")
	if err != nil || len(notes) != 2 || next != "page+2" {
		t.Fatalf("%v %q %v", notes, next, err)
	}
	if notes[0].UUID != "u-1" || notes[0].OriginalTransactionID != "2000000111" ||
		notes[0].AppAccountToken != "6f9619ff-8b86-d011-b42d-00c04fc964ff" || notes[1].Type != "TEST" {
		t.Fatalf("%+v", notes)
	}
	call := Host.HTTPCalls[0]
	if call.Method != "POST" || call.URL != AppleSandboxHost+"/inApps/v1/notifications/history?paginationToken="+url.QueryEscape("page/1") ||
		call.Body != `{"endDate":`+itoa64(t0)+`,"startDate":`+itoa64(t0-day)+`}` {
		t.Fatalf("the history request: %+v", call)
	}
}

func itoa64(v int64) string { return big.NewInt(v).String() }

func TestGoogle_tokenThenSubscription_withTheServiceAccountsKey(t *testing.T) {
	ResetHost()
	googleSecrets(t)
	Host.ClockMs = t0
	sub, _ := json.Marshal(googleSub(GoogleActive, "vip", "p1m", "2030-01-01T00:00:00Z"))
	Host.HTTPResults = []string{httpAnswer(200, `{"access_token":"ya29.test","expires_in":3599}`), httpAnswer(200, string(sub))}
	c, ok, err := GoogleConfigured()
	if !ok || err != nil {
		t.Fatalf("configured: %v", err)
	}
	l, err := GoogleLineOf(c, "tok-1234567890")
	if err != nil || l.Tier != "VIP" {
		t.Fatalf("%+v %v", l, err)
	}
	tok := Host.HTTPCalls[0]
	if tok.Method != "POST" || tok.URL != "https://oauth2.googleapis.com/token" {
		t.Fatalf("the token exchange: %+v", tok)
	}
	form, _ := url.ParseQuery(tok.Body)
	if form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
		t.Fatalf("form %v", form)
	}
	parts := strings.Split(form.Get("assertion"), ".")
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	// MUTATION: an assertion Google refuses — not RS256 under the service account's key.
	if err := rsa.VerifyPKCS1v15(&testRSAKey.PublicKey, crypto.SHA256, sum[:], sig); err != nil {
		t.Fatalf("the RS256 assertion does not verify: %v", err)
	}
	claims := decodeSeg(t, parts[1])
	if claims["iss"] != "example-play@p.iam.gserviceaccount.com" || claims["aud"] != "https://oauth2.googleapis.com/token" ||
		!strings.Contains(claims["scope"].(string), "androidpublisher") || !strings.Contains(claims["scope"].(string), "pubsub") {
		t.Fatalf("claims %v", claims)
	}
	get := Host.HTTPCalls[1]
	if get.URL != googlePublisherBase+bundle+"/purchases/subscriptionsv2/tokens/tok-1234567890" || bearerOf(t, get) != "ya29.test" {
		t.Fatalf("the subscription read: %+v", get)
	}
	// One token a run.
	Host.HTTPResults = []string{httpAnswer(200, string(sub))}
	if _, err := GoogleLineOf(c, "tok-1234567890"); err != nil || len(Host.HTTPCalls) != 3 {
		t.Fatalf("the token is reused: %d calls, %v", len(Host.HTTPCalls), err)
	}
}

func TestGoogle_failuresAreNamed(t *testing.T) {
	setup := func(answers ...string) GoogleConfig {
		ResetHost()
		googleSecrets(t)
		Host.HTTPResults = answers
		c, _, _ := GoogleConfigured()
		return c
	}
	c := setup(httpAnswer(400, `{"error":"invalid_grant"}`))
	if _, err := GoogleLineOf(c, "tok-1234567890"); err == nil || !err.(*StoreCallError).Unauthorized {
		t.Fatalf("a refused assertion is the namespace's credentials: %v", err)
	}
	c = setup(httpAnswer(200, `{"access_token":"a"}`), httpAnswer(410, `{"error":{"status":"GONE"}}`))
	if _, err := GoogleLineOf(c, "tok-1234567890"); !errors.Is(err, ErrStoreNotFound) {
		t.Fatalf("a token Play no longer knows: %v", err)
	}
	c = setup(httpAnswer(200, `{"access_token":"a"}`), httpAnswer(403, `{"error":{"status":"PERMISSION_DENIED"}}`))
	if _, err := GoogleLineOf(c, "tok-1234567890"); err == nil || !err.(*StoreCallError).Unauthorized || err.(*StoreCallError).Code != "PERMISSION_DENIED" {
		t.Fatalf("the Play permission not granted yet: %v", err)
	}
	c = setup(httpAnswer(200, `{"access_token":"a"}`), httpAnswer(503, ``))
	if _, err := GoogleLineOf(c, "tok-1234567890"); err == nil || !err.(*StoreCallError).Retryable {
		t.Fatalf("Play down: retryable: %v", err)
	}
	ResetHost()
	googleSecrets(t)
	Host.Secrets["GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"] = `{"type":"authorized_user"}`
	if _, ok, err := GoogleConfigured(); ok || err == nil || strings.Contains(err.Error(), "authorized_user") {
		t.Fatalf("not a service account: refused by name, its content never shown: %v", err)
	}
	ResetHost()
	googleSecrets(t)
	Host.Secrets["GOOGLE_RTDN_SUBSCRIPTION"] = "play-rtdn"
	if _, ok, err := GoogleConfigured(); ok || err == nil {
		t.Fatal("a subscription that is not a full path")
	}
	ResetHost()
	if _, ok, err := GoogleConfigured(); ok || err != nil {
		t.Fatal("no secrets: not configured, no error")
	}
}

func TestGoogle_acknowledgeVoidedAndRTDN(t *testing.T) {
	ResetHost()
	googleSecrets(t)
	rtdn := func(body string) string { return base64.StdEncoding.EncodeToString([]byte(body)) }
	pull, _ := json.Marshal(map[string]interface{}{"receivedMessages": []interface{}{
		map[string]interface{}{"ackId": "a1", "message": map[string]string{"messageId": "m1",
			"data": rtdn(`{"packageName":"com.example.anchat.dev","subscriptionNotification":{"notificationType":4,"purchaseToken":"tok-1234567890"}}`)}},
		map[string]interface{}{"ackId": "a2", "message": map[string]string{"messageId": "m2",
			"data": rtdn(`{"packageName":"com.example.anchat.dev","voidedPurchaseNotification":{"purchaseToken":"tok-2"}}`)}},
		map[string]interface{}{"ackId": "a3", "message": map[string]string{"messageId": "m3",
			"data": rtdn(`{"packageName":"com.example.anchat.dev","testNotification":{"version":"1.0"}}`)}},
	}})
	Host.HTTPResults = []string{
		httpAnswer(200, `{"access_token":"a"}`), httpAnswer(200, `{}`),
		httpAnswer(200, `{"voidedPurchases":[{"purchaseToken":"tok-2","orderId":"GPA.1","voidedTimeMillis":"1800000000000","voidedReason":7}],"tokenPagination":{"nextPageToken":"n2"}}`),
		httpAnswer(200, string(pull)), httpAnswer(200, `{}`),
	}
	c, _, _ := GoogleConfigured()
	if err := GoogleAcknowledge(c, "vip:p1m", "tok-1234567890"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the acknowledge sent to the base plan, or to subscriptionsv2 — Play refunds after 3 days.
	if u := Host.HTTPCalls[1].URL; u != googlePublisherBase+bundle+"/purchases/subscriptions/vip/tokens/tok-1234567890:acknowledge" {
		t.Fatalf("acknowledge: %s", u)
	}
	voided, next, err := GoogleVoidedPage(c, 1700000000000, "")
	if err != nil || next != "n2" || len(voided) != 1 || voided[0].VoidedTimeMs != 1800000000000 || voided[0].VoidedReason != 7 {
		t.Fatalf("voided: %+v %q %v", voided, next, err)
	}
	if u := Host.HTTPCalls[2].URL; !strings.Contains(u, "/purchases/voidedpurchases?type=1&startTime=1700000000000") {
		t.Fatalf("subscriptions included (type=1), from the cursor: %s", u)
	}
	msgs, err := GooglePullRTDN(c, 50)
	if err != nil || len(msgs) != 3 || msgs[0].PurchaseToken != "tok-1234567890" || msgs[0].NotificationType != 4 ||
		!msgs[1].Voided || !msgs[2].Test || msgs[0].MessageID != "m1" {
		t.Fatalf("rtdn: %+v %v", msgs, err)
	}
	if u := Host.HTTPCalls[3].URL; u != googlePubSubBase+"projects/example-project/subscriptions/play-rtdn-test:pull" ||
		Host.HTTPCalls[3].Body != `{"maxMessages":50}` {
		t.Fatalf("pull: %+v", Host.HTTPCalls[3])
	}
	if err := GoogleAckRTDN(c, []string{"a1", "a3"}); err != nil || Host.HTTPCalls[4].Body != `{"ackIds":["a1","a3"]}` {
		t.Fatalf("ack: %+v %v", Host.HTTPCalls[4], err)
	}
}

func TestJWSPayload_andRedaction(t *testing.T) {
	var out map[string]string
	if err := JWSPayload(jwsOf(map[string]string{"a": "b"}), &out); err != nil || out["a"] != "b" {
		t.Fatalf("%v %v", out, err)
	}
	for _, bad := range []string{"a.b", "a.!!.c", "a." + base64.RawURLEncoding.EncodeToString([]byte("[")) + ".c"} {
		if err := JWSPayload(bad, &out); !errors.Is(err, ErrStoreMalformed) {
			t.Errorf("%q: %v", bad, err)
		}
	}
	if r := RedactID("tok-1234567890"); len(r) != 12 || strings.Contains(r, "tok") {
		t.Fatalf("%q", r)
	}
	ref, err := NewStoreRef()
	if err != nil || !ValidStoreRef(ref) || ref[14] != '4' || !strings.ContainsAny(string(ref[19]), "89ab") {
		t.Fatalf("a v4 UUID: %q %v", ref, err)
	}
	if other, _ := NewStoreRef(); other == ref {
		t.Fatal("random")
	}
	for _, bad := range []string{"", "6F9619FF-8B86-D011-B42D-00C04FC964FF", "6f9619ff8b86d011b42d00c04fc964ff1234"} {
		if ValidStoreRef(bad) {
			t.Errorf("%q", bad)
		}
	}
}

// Seen once: store-sync logged "google answered 400 INVALID_ARGUMENT" every
// five minutes, and nothing in the line said which argument. The store's own
// sentence names it, and is now part of the error.
func TestStoreCallError_carriesTheStoresMessage(t *testing.T) {
	ResetHost()
	googleSecrets(t)
	Host.HTTPResults = []string{httpAnswer(200, `{"access_token":"a"}`),
		httpAnswer(400, `{"error":{"code":400,"message":"startTime is too old.","status":"INVALID_ARGUMENT"}}`)}
	c, _, _ := GoogleConfigured()
	_, _, err := GoogleVoidedPage(c, 1700000000000, "")
	ce, ok := err.(*StoreCallError)
	// MUTATION: the message dropped (only error.status kept) — the log cannot name the parameter.
	if !ok || ce.Code != "INVALID_ARGUMENT" || ce.Message != "startTime is too old." ||
		err.Error() != "google answered 400 INVALID_ARGUMENT: startTime is too old." {
		t.Fatalf("google: %v", err)
	}
	ResetHost()
	appleSecrets(t)
	Host.Secrets["APPLE_ENVIRONMENT"] = AppleEnvSandbox
	Host.HTTPResults = []string{httpAnswer(429, `{"errorCode":4290000,"errorMessage":"Rate limit exceeded."}`)}
	cfg, _ := AppleConfigured()
	_, err = AppleLines(cfg, "2000000222")
	if err == nil || err.Error() != "apple answered 429 4290000: Rate limit exceeded." {
		t.Fatalf("apple: %v", err)
	}
	// No message: the line is what it was.
	ResetHost()
	appleSecrets(t)
	Host.Secrets["APPLE_ENVIRONMENT"] = AppleEnvSandbox
	Host.HTTPResults = []string{httpAnswer(503, ``)}
	if _, err = AppleLines(cfg, "1"); err == nil || err.Error() != "apple answered 503 " {
		t.Fatalf("no message: %q", err)
	}
}

// The message is logged, so whatever the store echoes back must not carry a
// credential or a purchase token into the log, and a page of text is cut.
func TestStoreCallError_theMessageNeverCarriesATokenAndIsBounded(t *testing.T) {
	bearer := "ya29.a0AfB_byC4kX9q2Lm7NnP0rStUvWxYz1234567890abcdefGHIJ"
	purchase := "opaque-token-up-to-150-characters.AO-J1OxQzR2s3T4u5V6w7X8y9Z0aBcDeFgHiJkLmNoPqRsTuVwXyZ"
	ResetHost()
	googleSecrets(t)
	msg := "Request had invalid authentication credentials: Bearer " + bearer + " for token " + purchase +
		"\nsee\tstartTime"
	b, _ := json.Marshal(map[string]interface{}{"error": map[string]interface{}{"code": 401, "message": msg, "status": "UNAUTHENTICATED"}})
	Host.HTTPResults = []string{httpAnswer(200, `{"access_token":"a"}`), httpAnswer(401, string(b))}
	c, _, _ := GoogleConfigured()
	_, _, err := GoogleVoidedPage(c, 1700000000000, "")
	s := err.Error()
	// MUTATION: the message kept as sent — the bearer and the purchase token reach the log.
	if strings.Contains(s, "ya29") || strings.Contains(s, "a0AfB") || strings.Contains(s, "AO-J1Ox") ||
		strings.ContainsAny(s, "\n\t") || !strings.Contains(s, "Bearer [redacted] for token [redacted] see startTime") {
		t.Fatalf("redacted: %q", s)
	}
	long := strings.Repeat("too many words here ", 40)
	b, _ = json.Marshal(map[string]interface{}{"error": map[string]interface{}{"message": long, "status": "INVALID_ARGUMENT"}})
	ResetHost()
	googleSecrets(t)
	Host.HTTPResults = []string{httpAnswer(200, `{"access_token":"a"}`), httpAnswer(400, string(b))}
	c, _, _ = GoogleConfigured()
	_, _, err = GoogleVoidedPage(c, 1700000000000, "")
	// MUTATION: no bound — a store that answers a page puts the page in every log line.
	if m := err.(*StoreCallError).Message; len(m) > storeMessageMax+len("…") || !strings.HasSuffix(m, "…") {
		t.Fatalf("bounded: %d %q", len(m), m)
	}
}
