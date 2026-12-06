//go:build !wasip1

// device.register runs once, however often it is sent: one commit holds the registration and its record,
// under the caller's own key — an install shared by two accounts sends the same
// device id for both — and a registration found recorded is answered as it was
// without writing again. It announces nothing.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The upsert
// itself is executed in tests/specs/device-register-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const register = `{"device_id":"dev-1","user_id":"user-1","platform":"ios","fingerprint":"Apple-iPhone","registered_at":"2026-10-23T10:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) registration {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return registration{DeviceID: r.DeviceID, UserID: r.UserID, Platform: r.Platform}
}

// failedAt is a commit the host rolled back at statement `i`, which broke a
// constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

func TestRegister_isOneCommitThatAnnouncesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, register)

	// MUTATION: the registration written apart, before the commit — a failure
	// in between leaves it without its record, and a retry of it takes the
	// (user, platform) row back from a device registered since.
	ops := oh.CommitWith(t, "INSERT INTO user_devices", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("device.register", "user-1", "dev-1")) {
		t.Fatalf("the record is the caller's own key for this device, got %s", got)
	}
	// MUTATION: a home topic given — the registration allocates a seq and
	// answers one that no event carries.
	if oh.SQLOf(ops, "INSERT INTO event_seq (topic, next_seq) SELECT ?") != "" ||
		oh.SQLOf(ops, "UPDATE event_seq SET next_seq = next_seq + 1") != "" ||
		oh.SQLOf(ops, "INSERT INTO fanout_owed") != "" || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a registration allocates no seq, appends no event and wakes nothing; ops %v", ops)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"device_id":"dev-1"`) || strings.Contains(ack, "server_seq") {
		t.Fatalf("the registration is answered with its device id alone, got %s", ack)
	}
}

func TestRegister_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, register), true, 0, `{"result":{"device_id":"dev-1"}}`), oh.NothingOwed}

	// The next launch: the same registration, stamped afresh by the client.
	ack := oh.RunMain(t, main, strings.Replace(register, "2026-10-23T10:00:00.000Z", "2026-10-24T08:00:00.000Z", 1))

	// MUTATION: the whole body digested — every send after the first is
	// refused CONFLICT, since the client stamps registered_at on each.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a registration made already writes nothing; tx=%v", oh.Host.TxOps)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"device_id":"dev-1"`) {
		t.Fatalf("it is answered as it first was, got %s", ack)
	}
}

func TestRegister_anotherDeviceOrPlatformUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, register)
	other.Platform = "android"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 0, `{"result":{"device_id":"dev-1"}}`)}

	ack := oh.RunMain(t, main, register)

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded) — an id first registered for one platform is
	// answered as registered for another, and its row never written.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different registration under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestRegister_aDeviceIdAnotherAccountHoldsIsRefusedTaken(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	// The record, then the upsert: its device id is another account's row's.
	oh.Host.TxResults = []string{failedAt(1)}

	ack := oh.RunMain(t, main, register)

	// MUTATION: the upsert keyed on device_id — another account's device row is
	// moved onto this one.
	if !strings.Contains(oh.SQLOf(oh.CommitWith(t, "INSERT INTO user_devices"), "INSERT INTO user_devices"), "ON CONFLICT(user_id, platform) DO UPDATE") {
		t.Fatal("the upsert is on (user, platform), the row's identity by design")
	}
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("an id another account holds is refused CONFLICT taken, got %s", ack)
	}
}

func TestRegister_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, register)

	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestRegister_aFailedCommitIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}

	ack := oh.RunMain(t, main, register)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a registration that did not commit is refused retryably, got %s", ack)
	}
}

func TestRegister_anotherAccountsNameIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(register, `"user_id":"user-1"`, `"user_id":"user-2"`, 1))

	// MUTATION: the user_id == caller check removed — a caller registers a
	// device into another account's roster of push devices.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused and nothing written; got %s", ack)
	}
}

// The server keeps no push token beside an account. A registration
// that carries one is refused by name, before anything is read or written —
// never stored, never dropped without a word. A null is no token (an older
// build's shape).
func TestRegister_aPushTokenIsRefusedByName(t *testing.T) {
	for _, body := range []string{
		strings.Replace(register, `"platform":"ios",`, `"platform":"ios","push_token":"abc",`, 1),
		strings.Replace(register, `"platform":"ios",`, `"platform":"ios","push_environment":"production",`, 1),
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		ack := oh.RunMain(t, main, body)
		// MUTATION: the token stored again, or taken without a word.
		if !strings.Contains(ack, "push_token_retired") || len(oh.Host.TxOps) != 0 || len(oh.Host.Queries) != 0 {
			t.Fatalf("refused by name, nothing read or written: %s", ack)
		}
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	ack := oh.RunMain(t, main, strings.Replace(register, `"platform":"ios",`, `"platform":"ios","push_token":null,"push_environment":null,`, 1))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a null is no token: %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO user_devices")
	if strings.Contains(oh.SQLOf(ops, "INSERT INTO user_devices"), "push_") {
		t.Fatalf("no push column is written: %v", ops)
	}
}
