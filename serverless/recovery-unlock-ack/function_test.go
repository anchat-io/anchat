//go:build !wasip1

// The owner's dismissal of the wrong-recovery-words warning is an account
// event: one commit holds the event and its record, only a
// device that stands may make it, and only for a seq the topic has reached.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The commit's
// own SQL (the seq, the event, the record) is the builder's, executed in
// tests/specs/client-write-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const ack = `{"nonce":"user-1:recovery-unlock-ack:5","through_seq":5}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// The device the session is bound to, and the standing batch of that device:
// registered (a credential, not lapsed), or waiting for approval.
const (
	sessionDevice  = `{"results":[{"rows":[{"device_id":"pixel-b"}]}]}`
	registeredDev  = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	pendingDev     = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"status":"pending"}]},{"rows":[]},{"rows":[{"device_id":"pixel-b"}]}]}`
	revokedDev     = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[{"device_id":"pixel-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[{"device_id":"pixel-b"}]}]}`
	noSessionBound = `{"results":[{"rows":[]}]}`
)

func tipOf(n int) string {
	if n < 0 {
		return `[]`
	}
	b, _ := json.Marshal([]map[string]interface{}{{"next_seq": n}})
	return string(b)
}

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: a finished caller, no record of the request, the session's device,
// its standing, and the account topic's tip.
func script(standing string, tip int) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, tipOf(tip)}
	oh.Host.BatchResults = []string{sessionDevice, standing}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestAck_isOneCommitHoldingTheEventAndItsRecord(t *testing.T) {
	script(registeredDev, 12)

	out := oh.RunMain(t, main, ack)

	// MUTATION: the event written apart from the record — a retry between the
	// two writes a second one.
	ops := oh.CommitWith(t, "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(got, "user/user-1/account") ||
		!strings.Contains(got, "recovery.unlock_acknowledged") || !strings.Contains(got, `"through_seq":5`) {
		t.Fatalf("the event goes to the caller's account topic with the seq it acknowledges; got %s", got)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("recovery.unlock-ack", "user-1", "user-1:recovery-unlock-ack:5")) {
		t.Fatalf("the record is the caller's own key for this acknowledgement; got %s", got)
	}
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"through_seq":5`) {
		t.Fatalf("answered with the seq acknowledged; got %s", out)
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/account") {
		t.Fatalf("the commit owes the account topic its wake; ops %v", ops)
	}
}

// A request made already is answered as it was and writes nothing: a second
// event for it would be a second acknowledgement of the same failures.
func TestAck_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, ack), true, 4, `{"result":{"through_seq":5}}`),
		oh.NothingOwed,
	}

	out := oh.RunMain(t, main, ack)

	// MUTATION: BeginWrite removed — the retry acknowledges again.
	if oh.Wrote() || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"through_seq":5`) {
		t.Fatalf("a replay is answered as it first was; got %s", out)
	}
}

func TestAck_withoutARequestKeyIsRefusedAndWritesNothing(t *testing.T) {
	script(registeredDev, 12)

	out := oh.RunMain(t, main, `{"through_seq":5}`)

	if !strings.Contains(out, "request_key_required") || oh.Wrote() {
		t.Fatalf("an acknowledgement with no key is refused; got %s", out)
	}
}

// The seq is a position on the topic: a positive integer, one the topic has
// reached.
func TestAck_aSeqThatIsNotAPositiveIntegerIsRefusedBeforeAnythingIsRead(t *testing.T) {
	for _, body := range []string{
		`{"nonce":"k"}`,
		`{"nonce":"k","through_seq":null}`,
		`{"nonce":"k","through_seq":0}`,
		`{"nonce":"k","through_seq":-3}`,
		`{"nonce":"k","through_seq":2.5}`,
		`{"nonce":"k","through_seq":"5"}`,
	} {
		script(registeredDev, 12)

		out := oh.RunMain(t, main, body)

		// MUTATION: `<= 0` relaxed to `< 0`, or the pointer replaced by a value
		// (an absent seq read as 0).
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%s: want VALIDATION_FAILED and no write; got %s", body, out)
		}
	}
}

func TestAck_aSeqAboveTheTopicsTipIsRefusedAndWritesNothing(t *testing.T) {
	script(registeredDev, 4)

	out := oh.RunMain(t, main, ack)

	// MUTATION: `through > tip` weakened to `>=`, or the bound dropped — an
	// acknowledgement of seqs not yet written silences the failures numbered
	// after it.
	if !strings.Contains(out, "through_seq_beyond_the_account_topic") || !strings.Contains(out, `"VALIDATION_FAILED"`) ||
		oh.Wrote() {
		t.Fatalf("a seq above the tip is refused and writes nothing; got %s", out)
	}
}

func TestAck_theTipItselfIsAcknowledged(t *testing.T) {
	script(registeredDev, 5)

	out := oh.RunMain(t, main, ack)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the last seq the topic holds can be acknowledged; got %s", out)
	}
	oh.CommitWith(t, "INSERT INTO events")
}

func TestAck_aTopicWithNoEventAcknowledgesNothing(t *testing.T) {
	script(registeredDev, -1)

	out := oh.RunMain(t, main, ack)

	if !strings.Contains(out, "through_seq_beyond_the_account_topic") || oh.Wrote() {
		t.Fatalf("a topic with no row has no seq to acknowledge; got %s", out)
	}
}

// A device the account has not admitted does not speak for the owner.
func TestAck_aDeviceWaitingForApprovalIsRefusedAndWritesNothing(t *testing.T) {
	script(pendingDev, 12)

	out := oh.RunMain(t, main, ack)

	// MUTATION: RequireActiveDevice removed.
	if !strings.Contains(out, `"DEVICE_PENDING"`) || oh.Wrote() {
		t.Fatalf("a pending device is refused; got %s", out)
	}
}

func TestAck_aRemovedDeviceIsRefusedAndWritesNothing(t *testing.T) {
	script(revokedDev, 12)

	out := oh.RunMain(t, main, ack)

	if !strings.Contains(out, `"DEVICE_REVOKED"`) || oh.Wrote() {
		t.Fatalf("a removed device is refused; got %s", out)
	}
}

func TestAck_aSessionBoundToNoDeviceIsRefusedAndWritesNothing(t *testing.T) {
	script(registeredDev, 12)
	oh.Host.BatchResults = []string{noSessionBound}

	out := oh.RunMain(t, main, ack)

	if !strings.Contains(out, `"DEVICE_SESSION_REQUIRED"`) || oh.Wrote() {
		t.Fatalf("a session that names no device acknowledges nothing; got %s", out)
	}
}

func TestAck_aFailedTipReadIsSaidNotTakenForAnEmptyTopic(t *testing.T) {
	script(registeredDev, 12)
	oh.Host.QueryResults = []string{finished, oh.NoRecord, ""}

	out := oh.RunMain(t, main, ack)

	// MUTATION: the read's failure ignored — an unreadable topic taken as one
	// with no events, refused for good as "beyond".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("an unread tip is a retryable storage error; got %s", out)
	}
}
