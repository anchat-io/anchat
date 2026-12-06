//go:build !wasip1

package oramahost

import (
	"errors"
	"strings"
	"testing"
)

// A production namespace whose app Apple has not released yet:
// with the same JWT production answered 401 and the sandbox 400 "Invalid
// transaction id", so every TestFlight and App Review purchase failed (BUY-004)
// until APPLE_ENVIRONMENT was set to sandbox by hand. Production's 401 now goes
// on to the sandbox, which tells a bad key from an app not released yet.

const appleRefusedAnswer = `{"errorCode":4010001,"errorMessage":"Unauthorized"}`

func productionNamespace(t *testing.T) AppleConfig {
	t.Helper()
	ResetHost()
	appleSecrets(t)
	c, ok := AppleConfigured()
	if !ok || c.Environment != AppleEnvProduction {
		t.Fatalf("a production namespace: %+v", c)
	}
	return c
}

func TestAppleLines_production401_sandboxTakesTheKey_isTheSandboxsAnswer(t *testing.T) {
	c := productionNamespace(t)
	Host.HTTPResults = []string{httpAnswer(401, appleRefusedAnswer),
		httpAnswer(200, appleStatuses(AppleStatusActive, appleTx(bundle+".premium.1m", NowMillis()+day), renewal(1, "")))}
	lines, err := AppleLines(c, "2000000222")
	// MUTATION: production's 401 final — the purchase refused as NAMESPACE_MISCONFIGURED.
	if err != nil || len(lines) != 1 || lines[0].Environment != "Sandbox" || len(Host.HTTPCalls) != 2 ||
		!strings.HasPrefix(Host.HTTPCalls[0].URL, AppleProductionHost) || !strings.HasPrefix(Host.HTTPCalls[1].URL, AppleSandboxHost) {
		t.Fatalf("the sandbox's purchase, recorded as the sandbox's: %v %v %+v", lines, err, Host.HTTPCalls)
	}
	// MUTATION: the sandbox asked without the key — its answer would tell nothing.
	if bearerOf(t, Host.HTTPCalls[0]) == "" || bearerOf(t, Host.HTTPCalls[1]) == "" {
		t.Fatal("the sandbox is asked with the namespace's key")
	}

	// The sandbox takes the key and does not know the id (the answer described above).
	c = productionNamespace(t)
	Host.HTTPResults = []string{httpAnswer(401, appleRefusedAnswer),
		httpAnswer(400, `{"errorCode":4000006,"errorMessage":"Invalid transaction id."}`)}
	// MUTATION: the sandbox's not-found read as the key refused.
	if _, err := AppleLines(c, "1"); !errors.Is(err, ErrStoreNotFound) {
		t.Fatalf("not found, not refused: %v", err)
	}
}

func TestAppleLines_production401_sandbox401_isTheKeyRefused(t *testing.T) {
	c := productionNamespace(t)
	Host.HTTPResults = []string{httpAnswer(401, appleRefusedAnswer), httpAnswer(401, appleRefusedAnswer)}
	_, err := AppleLines(c, "2000000222")
	// MUTATION: every 401 excused — a bad key answers "not found" for ever.
	if ce, ok := err.(*StoreCallError); !ok || !ce.Unauthorized || ce.Status != 401 || len(Host.HTTPCalls) != 2 {
		t.Fatalf("the key refused: %#v %+v", err, Host.HTTPCalls)
	}
}

func TestAppleLines_productionFindsIt_theSandboxIsNeverAsked(t *testing.T) {
	c := productionNamespace(t)
	tx := appleTx(bundle+".premium.1m", NowMillis()+day)
	tx.Environment = "Production"
	Host.HTTPResults = []string{httpAnswer(200, appleStatuses(AppleStatusActive, tx, renewal(1, "")))}
	lines, err := AppleLines(c, "2000000222")
	// MUTATION: the sandbox asked after production answered.
	if err != nil || len(lines) != 1 || lines[0].Environment != "Production" || len(Host.HTTPCalls) != 1 ||
		!strings.HasPrefix(Host.HTTPCalls[0].URL, AppleProductionHost) {
		t.Fatalf("production's answer alone: %v %v %+v", lines, err, Host.HTTPCalls)
	}
}

func TestAppleLines_aSandboxNamespace_neverAsksProduction_evenOnA401(t *testing.T) {
	ResetHost()
	appleSecrets(t)
	Host.Secrets["APPLE_ENVIRONMENT"] = AppleEnvSandbox
	c, _ := AppleConfigured()
	Host.HTTPResults = []string{httpAnswer(401, appleRefusedAnswer), httpAnswer(200, `{}`)}
	_, err := AppleLines(c, "1")
	// MUTATION: the 401 fallback runs both ways — a sandbox namespace asks production.
	if ce, ok := err.(*StoreCallError); !ok || !ce.Unauthorized || len(Host.HTTPCalls) != 1 ||
		!strings.HasPrefix(Host.HTTPCalls[0].URL, AppleSandboxHost) {
		t.Fatalf("the sandbox alone, its 401 the key: %#v %+v", err, Host.HTTPCalls)
	}
}

// What store-sync and the probe judge production's history 401 by.
func TestAppleProductionUnreleased_onlyWhenTheSandboxTookTheKey(t *testing.T) {
	refused := &StoreCallError{Store: "apple", Status: 401, Unauthorized: true}
	cases := []struct {
		name          string
		prod, sandbox error
		want          bool
	}{
		{"sandbox answered", refused, nil, true},
		{"sandbox does not know the id", refused, &StoreCallError{Store: "apple", Status: 400, Code: "4000006"}, true},
		{"sandbox not found", refused, ErrStoreNotFound, true},
		// MUTATION: a sandbox that refused too, or did not answer, excuses production.
		{"sandbox refused too", refused, &StoreCallError{Store: "apple", Status: 401, Unauthorized: true}, false},
		{"sandbox did not answer", refused, &StoreCallError{Store: "apple", Status: 503, Retryable: true}, false},
		{"sandbox rate limited", refused, &StoreCallError{Store: "apple", Status: 429, Retryable: true}, false},
		{"sandbox's cursor unreadable", refused, errStoreRead, false},
		// MUTATION: another production failure excused because the sandbox answered.
		{"production 403", &StoreCallError{Store: "apple", Status: 403, Unauthorized: true}, nil, false},
		{"production 500", &StoreCallError{Store: "apple", Status: 500, Retryable: true}, nil, false},
		{"production fine", nil, nil, false},
	}
	for _, tc := range cases {
		if got := AppleProductionUnreleased(tc.prod, tc.sandbox); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
