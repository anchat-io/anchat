//go:build !wasip1

// keyring.publish stores an account's own-device keyring ciphertext. The gateway cannot read it; it holds what a gateway
// can hold — whose it is, from which device, at which version and epoch, under
// which suite — and every rule below traces to that contract. The commit's own SQL
// is executed in tests/specs/keyring-publish-sql.test.ts.
package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"user-1","is_active":1}]`
	// The device the session is bound to, and the standing batch of that device.
	sessionDevice  = `{"results":[{"rows":[{"device_id":"pixel-b"}]}]}`
	registeredDev  = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	pendingDev     = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"status":"pending"}]},{"rows":[]},{"rows":[{"device_id":"pixel-b"}]}]}`
	revokedDev     = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[{"device_id":"pixel-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	noSessionBound = `{"results":[{"rows":[]}]}`
)

type body map[string]interface{}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func sealed() string {
	raw := make([]byte, 64)
	for i := range raw {
		raw[i] = byte(i * 3)
	}
	return b64(raw)
}

func publishBody(over body) string {
	m := body{"user_id": "user-1", "nonce": "n-1", "expected_version": 0, "epoch": 1,
		"suite": oh.ProfileSuiteCurrent, "ciphertext": sealed()}
	for k, v := range over {
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return string(raw)
}

// stored: where the profile's epoch and the keyring's version stand.
func stored(profileEpoch, keyringVersion int) string {
	raw, _ := json.Marshal([]map[string]int{{"profile_epoch": profileEpoch, "version": keyringVersion}})
	return string(raw)
}

// script: a finished caller, no record of the write, the stored position, the
// session's device and its standing.
func script(standing, position string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, position}
	oh.Host.BatchResults = []string{sessionDevice, standing}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestKeyringPublish_isOneCommitHoldingTheKeyringItsEventAndItsRecord(t *testing.T) {
	script(registeredDev, stored(1, 0))

	out := oh.RunMain(t, main, publishBody(nil))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"version":1`) {
		t.Fatalf("published at version 1; got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO profile_keyrings", "INSERT INTO events", "INSERT INTO idempotency_log")
	args := oh.ArgsOf(ops, "INSERT INTO profile_keyrings")
	// MUTATION: the epoch of the keyring taken from the request, not the profile's — compared in the guard, but stored as sent.
	if !strings.HasPrefix(args, "[[user-1 1 1 1 ") {
		t.Fatalf("the account, epoch 1, version 1, suite 1 then the ciphertext; got %.60s", args)
	}
	// MUTATION: written where the guard refused it.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO profile_keyrings"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the keyring is written only where the guard held")
	}
	// MUTATION: no guard — two devices publishing at version 0 both land.
	seq := oh.SQLOf(ops, "UPDATE event_seq")
	if !strings.Contains(seq, "FROM profile_keyrings WHERE user_id = ?") || !strings.Contains(seq, "FROM profiles WHERE user_id = ?") {
		t.Fatalf("the seq is allocated where the keyring's version and the profile's epoch hold; got %s", seq)
	}
	if got := oh.ArgsOf(ops, "UPDATE event_seq"); !strings.Contains(got, "user-1 0 user-1 1") {
		t.Fatalf("the guard's arguments: account, expected 0, account, epoch 1; got %s", got)
	}
	events := oh.ArgsOf(ops, "INSERT INTO events")
	if !strings.Contains(events, "user/user-1/profile") || !strings.Contains(events, "keyring.updated") ||
		!strings.Contains(events, `"epoch":1`) || !strings.Contains(events, `"version":1`) {
		t.Fatalf("keyring.updated on the owner's profile topic; got %s", events)
	}
	for _, bad := range []string{"ciphertext", sealed()} {
		if strings.Contains(events, bad) {
			t.Fatalf("the event carries no content: %s", events)
		}
	}
	// And the record the retry is answered from keeps no ciphertext either.
	if rec := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); strings.Contains(rec, sealed()) {
		t.Fatalf("the write's record holds no keyring: %s", rec)
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/profile") {
		t.Fatalf("the commit owes the owner's topic its wake; ops %v", ops)
	}
}

func TestKeyringPublish_aStaleWriterIsToldWhereTheKeyringStandsAndWritesNothing(t *testing.T) {
	script(registeredDev, stored(3, 7))

	out := oh.RunMain(t, main, publishBody(body{"expected_version": 4, "epoch": 3}))

	// MUTATION: a conflict without the numbers — the writer cannot re-read and rebuild.
	for _, want := range []string{`"CONFLICT"`, `"reason":"keyring_version"`, `"current_version":7`, `"current_epoch":3`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if oh.Wrote() {
		t.Fatalf("nothing is written; %v", oh.Host.TxOps)
	}
}

func TestKeyringPublish_aKeyringForAnotherEpochIsItsOwnConflict(t *testing.T) {
	// Sealed under epoch 2's root while the profile has moved to 3.
	script(registeredDev, stored(3, 2))
	out := oh.RunMain(t, main, publishBody(body{"expected_version": 2, "epoch": 2}))
	// MUTATION: the epoch not compared — a keyring sealed under a retired root is stored.
	if !strings.Contains(out, `"reason":"keyring_epoch"`) || !strings.Contains(out, `"current_epoch":3`) || oh.Wrote() {
		t.Fatalf("an epoch the profile has left is refused by name; got %s", out)
	}
	// No profile at all: a keyring needs the profile whose root sealed it.
	script(registeredDev, stored(0, 0))
	out = oh.RunMain(t, main, publishBody(nil))
	if !strings.Contains(out, `"reason":"keyring_epoch"`) || !strings.Contains(out, `"current_epoch":0`) || oh.Wrote() {
		t.Fatalf("no profile, no keyring; got %s", out)
	}
}

func TestKeyringPublish_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, requestKey{UserID: "user-1", Nonce: "n-1"}, true, 4, `{"result":{"version":1}}`),
		oh.NothingOwed}

	// The retry rebuilt its ciphertext from the latest state: other bytes, same nonce.
	other := make([]byte, 64)
	other[0] = 9
	out := oh.RunMain(t, main, publishBody(body{"ciphertext": b64(other)}))

	// MUTATION: the digest over the whole request — the rebuilt retry is request_key_reused and the write is lost.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"version":1`) || oh.Wrote() {
		t.Fatalf("answered as it first was, writes nothing; got %s", out)
	}
}

func TestKeyringPublish_whatAGatewayCanSeeIsNotAKeyringIsRefusedByName(t *testing.T) {
	cases := []struct {
		name   string
		body   string
		reason string
	}{
		{"an unknown suite", publishBody(body{"suite": 9}), oh.ProfileRefusedUnsupportedSuite},
		{"a session suite", publishBody(body{"suite": 2}), oh.ReasonWrongScope},
		{"no suite", publishBody(body{"suite": 0}), oh.ProfileRefusedUnsupportedSuite},
		{"not base64", publishBody(body{"ciphertext": "!!!"}), oh.ReasonKeyringUnreadable},
		{"too short to be a box", publishBody(body{"ciphertext": b64([]byte("short"))}), oh.ReasonKeyringUnreadable},
		{"no nonce", publishBody(body{"nonce": ""}), "request_key_required"},
		{"epoch 0", publishBody(body{"epoch": 0}), oh.ProfileRefusedEpochOutOfRange},
		{"a negative expected version", publishBody(body{"expected_version": -1}), "expected_version_required"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(registeredDev, stored(1, 0))
			out := oh.RunMain(t, main, c.body)
			if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, c.reason) || oh.Wrote() {
				t.Fatalf("refused as %s and nothing written; got %s", c.reason, out)
			}
		})
	}
	// An absent expected version is not 0.
	script(registeredDev, stored(1, 0))
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(publishBody(nil)), &m)
	delete(m, "expected_version")
	raw, _ := json.Marshal(m)
	if out := oh.RunMain(t, main, string(raw)); !strings.Contains(out, "expected_version_required") || oh.Wrote() {
		t.Fatalf("expected_version is required; got %s", out)
	}
}

func TestKeyringPublish_onlyTheAccountItselfAFinishedOneFromADeviceThatStands(t *testing.T) {
	// Another account's keyring.
	script(registeredDev, stored(1, 0))
	if out := oh.RunMain(t, main, publishBody(body{"user_id": "user-2"})); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || oh.Wrote() {
		t.Fatalf("not the caller's account: %s", out)
	}
	// An unfinished signup.
	script(registeredDev, stored(1, 0))
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || oh.Wrote() {
		t.Fatalf("an unfinished account publishes nothing: %s", out)
	}
	// A device that is waiting for approval: the key material of the account it has not joined.
	script(pendingDev, stored(1, 0))
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"DEVICE_PENDING"`) || oh.Wrote() {
		t.Fatalf("a pending device writes nothing: %s", out)
	}
	// A removed device.
	script(revokedDev, stored(1, 0))
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"DEVICE_REVOKED"`) || oh.Wrote() {
		t.Fatalf("a removed device writes nothing: %s", out)
	}
	// A session bound to no device names none.
	script(registeredDev, stored(1, 0))
	oh.Host.BatchResults = []string{noSessionBound}
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"DEVICE_SESSION_REQUIRED"`) || oh.Wrote() {
		t.Fatalf("a sessionless caller writes nothing: %s", out)
	}
}

func TestKeyringPublish_aFailedCommitIsAnErrorNeverAPublishedKeyring(t *testing.T) {
	script(registeredDev, stored(1, 0))
	oh.Host.TxResults = []string{`{"error":"database is locked"}`}
	out := oh.RunMain(t, main, publishBody(nil))
	if strings.Contains(out, `"ok":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit publishes nothing; got %s %v", out, oh.Host.Publishes)
	}
}
