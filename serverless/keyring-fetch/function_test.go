//go:build !wasip1

// keyring.fetch serves the account's own-device keyring ciphertext to the
// account's own devices and to nobody else. Every rule below traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished       = `[{"user_id":"user-1","is_active":1}]`
	sessionDevice  = `{"results":[{"rows":[{"device_id":"pixel-b"}]}]}`
	registeredDev  = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	pendingDev     = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"status":"pending"}]},{"rows":[]},{"rows":[{"device_id":"pixel-b"}]}]}`
	revokedDev     = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[{"device_id":"pixel-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	noSessionBound = `{"results":[{"rows":[]}]}`
	stored         = `[{"epoch":2,"version":5,"suite":1,"ciphertext":"c2VhbGVk"}]`
)

func script(standing, row string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, row}
	oh.Host.BatchResults = []string{sessionDevice, standing}
}

func ask(t *testing.T, over map[string]interface{}) string {
	t.Helper()
	m := map[string]interface{}{"user_id": "user-1"}
	for k, v := range over {
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return oh.RunMain(t, main, string(raw))
}

func TestKeyringFetch_servesTheCiphertextWithItsNumbersAndTheSuiteInTheClear(t *testing.T) {
	script(registeredDev, stored)
	out := ask(t, nil)
	for _, want := range []string{`"status":"ok"`, `"epoch":2`, `"version":5`, `"suite":1`, `"ciphertext":"c2VhbGVk"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if oh.Wrote() {
		t.Fatal("a read writes nothing")
	}
}

func TestKeyringFetch_aCallerThatHoldsTheVersionIsToldSoWithoutTheCiphertext(t *testing.T) {
	script(registeredDev, stored)
	out := ask(t, map[string]interface{}{"have_version": 5})
	// MUTATION: the body re-sent — a megabyte on every foreground.
	if !strings.Contains(out, `"status":"up_to_date"`) || !strings.Contains(out, `"version":5`) || strings.Contains(out, "ciphertext") {
		t.Fatalf("up to date carries the numbers and no body; got %s", out)
	}
	// An older version is served.
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"have_version": 4}); !strings.Contains(out, `"status":"ok"`) {
		t.Fatalf("a caller behind is served; got %s", out)
	}
	// Version 0 is not "none": a keyring that exists is served to a caller that holds nothing.
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"have_version": 0}); !strings.Contains(out, `"status":"ok"`) {
		t.Fatalf("have_version 0 is not up to date; got %s", out)
	}
}

func TestKeyringFetch_noKeyringIsItsOwnAnswerNotAnError(t *testing.T) {
	script(registeredDev, `[]`)
	out := ask(t, nil)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"status":"none"`) || strings.Contains(out, "version") {
		t.Fatalf("none; got %s", out)
	}
	// And a caller that holds version 3 of a keyring that is gone is told none, not up to date.
	script(registeredDev, `[]`)
	if out := ask(t, map[string]interface{}{"have_version": 3}); !strings.Contains(out, `"status":"none"`) {
		t.Fatalf("none; got %s", out)
	}
}

func TestKeyringFetch_onlyTheAccountItselfAFinishedOneFromADeviceThatStands(t *testing.T) {
	// Another account's keyring: refused, not "none" — an owner-only call has no relation path.
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"user_id": "user-2"}); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("not the caller's account: %s", out)
	}
	// MUTATION: the owner check dropped — a contact reads the keyring ciphertext of a stranger.
	script(registeredDev, stored)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := ask(t, nil); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) {
		t.Fatalf("an unfinished account reads nothing: %s", out)
	}
	// A device waiting for approval: the key material of the account it has not joined.
	script(pendingDev, stored)
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_PENDING"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("a pending device reads nothing: %s", out)
	}
	script(revokedDev, stored)
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_REVOKED"`) || strings.Contains(out, "c2VhbGVk") {
		t.Fatalf("a removed device reads nothing: %s", out)
	}
	script(registeredDev, stored)
	oh.Host.BatchResults = []string{noSessionBound}
	if out := ask(t, nil); !strings.Contains(out, `"DEVICE_SESSION_REQUIRED"`) {
		t.Fatalf("a sessionless caller reads nothing: %s", out)
	}
	// Malformed.
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"user_id": ""}); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("user_id required: %s", out)
	}
	script(registeredDev, stored)
	if out := ask(t, map[string]interface{}{"have_version": -1}); !strings.Contains(out, "have_version_negative") {
		t.Fatalf("a negative version is refused: %s", out)
	}
}

func TestKeyringFetch_aFailedReadIsAnErrorNeverNone(t *testing.T) {
	script(registeredDev, stored)
	oh.Host.QueryResults = []string{finished, `{"error":"database is locked"}`}
	out := ask(t, nil)
	// MUTATION: a failed read answered "none" — a new device builds an empty keyring over a real one.
	if strings.Contains(out, `"status":"none"`) || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a failed read is not 'no keyring'; got %s", out)
	}
}
