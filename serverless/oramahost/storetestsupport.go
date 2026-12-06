//go:build !wasip1

package oramahost

// Test support for the store functions: the namespace's store
// secrets with keys made for the test, the answers Apple and Google give, in
// their shapes. The keys are generated per test process; none is a real key.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"sync"
)

// TestBundle is the app the store tests are for (the development app).
const TestBundle = "com.example.anchat.dev"

// TestRef is a binding reference as store-begin mints them.
const TestRef = "6f9619ff-8b86-d011-b42d-00c04fc964ff"

var (
	testKeysOnce sync.Once
	testECKey    *ecdsa.PrivateKey
	testRSAKey   *rsa.PrivateKey
	testECPEM    string
	testRSAPEM   string
)

func makeTestKeys() {
	testKeysOnce.Do(func() {
		var err error
		if testECKey, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
			panic(err)
		}
		if testRSAKey, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
			panic(err)
		}
		ecDER, _ := x509.MarshalPKCS8PrivateKey(testECKey)
		rsaDER, _ := x509.MarshalPKCS8PrivateKey(testRSAKey)
		testECPEM = string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: ecDER}))
		testRSAPEM = string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: rsaDER}))
	})
}

// SetAppleTestSecrets sets the five Apple secrets, the .p8 a test key, for a
// released app (APPLE_ENVIRONMENT production: production, then the sandbox).
func SetAppleTestSecrets() {
	makeTestKeys()
	Host.Secrets["APPLE_IAP_ISSUER_ID"] = "57246542-96fe-1a63-e053-0824d011072a"
	Host.Secrets["APPLE_IAP_KEY_ID"] = "2X9R4HXF34"
	Host.Secrets["APPLE_IAP_KEY_P8"] = testECPEM
	Host.Secrets["APPLE_BUNDLE_ID"] = TestBundle
	Host.Secrets["APPLE_ENVIRONMENT"] = AppleEnvProduction
}

// SetGoogleTestSecrets sets the three Google secrets, the key file's key a test key.
func SetGoogleTestSecrets() {
	makeTestKeys()
	sa, _ := json.Marshal(map[string]string{
		"type": "service_account", "client_email": "example-play@p.iam.gserviceaccount.com",
		"private_key": testRSAPEM, "token_uri": "https://oauth2.googleapis.com/token",
	})
	Host.Secrets["GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"] = string(sa)
	Host.Secrets["GOOGLE_PLAY_PACKAGE"] = TestBundle
	Host.Secrets["GOOGLE_RTDN_SUBSCRIPTION"] = "projects/example-project/subscriptions/play-rtdn-test"
}

// HTTPAnswer is an http_fetch answer.
func HTTPAnswer(status int, body string) string {
	b, _ := json.Marshal(HTTPResponse{Status: status, Body: body})
	return string(b)
}

// JWSOf is an Apple-shaped JWS of `payload` (the server never reads its
// signature: it reads what Apple's own API answered it).
func JWSOf(payload interface{}) string {
	b, _ := json.Marshal(payload)
	return "eyJhbGciOiJFUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(b) + ".c2ln"
}

// AppleTestTx is a subscription transaction of `product` ending at `expires`.
func AppleTestTx(product string, expires int64) AppleTransaction {
	return AppleTransaction{
		OriginalTransactionID: "2000000111", TransactionID: "2000000222", ProductID: product,
		BundleID: TestBundle, PurchaseDate: expires - 30*86400000, OriginalPurchaseDate: expires - 60*86400000,
		ExpiresDate: expires, AppAccountToken: "6F9619FF-8B86-D011-B42D-00C04FC964FF", Environment: "Sandbox",
		Type: "Auto-Renewable Subscription",
	}
}

// AppleStatusesAnswer is Get All Subscription Statuses answering one subscription.
func AppleStatusesAnswer(status int, tx AppleTransaction, rn AppleRenewal) string {
	b, _ := json.Marshal(map[string]interface{}{
		"bundleId": tx.BundleID, "environment": tx.Environment,
		"data": []interface{}{map[string]interface{}{
			"subscriptionGroupIdentifier": "21000000",
			"lastTransactions": []interface{}{map[string]interface{}{
				"originalTransactionId": tx.OriginalTransactionID, "status": status,
				"signedTransactionInfo": JWSOf(tx), "signedRenewalInfo": JWSOf(rn),
			}},
		}},
	})
	return string(b)
}

// GoogleTestSub is a subscriptionsv2 answer for one auto-renewing item.
func GoogleTestSub(state, product, plan, expiry string) GoogleSubscription {
	var s GoogleSubscription
	s.SubscriptionState = state
	s.StartTime = "2026-11-01T10:00:00.000Z"
	s.AcknowledgementState = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
	s.ExternalAccountIdentifiers = &struct {
		ObfuscatedExternalAccountID string `json:"obfuscatedExternalAccountId"`
	}{"6F9619FF-8B86-D011-B42D-00C04FC964FF"}
	item := GoogleLineItem{ProductID: product, ExpiryTime: expiry}
	item.AutoRenewingPlan = &struct {
		AutoRenewEnabled bool `json:"autoRenewEnabled"`
	}{true}
	item.OfferDetails = &struct {
		BasePlanID string `json:"basePlanId"`
		OfferID    string `json:"offerId"`
	}{plan, ""}
	s.LineItems = []GoogleLineItem{item}
	return s
}

// GoogleTestSubAnswer is GoogleTestSub as Play answers it.
func GoogleTestSubAnswer(state, product, plan, expiry string) string {
	b, _ := json.Marshal(GoogleTestSub(state, product, plan, expiry))
	return string(b)
}
