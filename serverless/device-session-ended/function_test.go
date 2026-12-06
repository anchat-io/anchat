//go:build !wasip1

// device-session-ended records that a removed device's session was ended at
// the gateway, by a device of the account that stands.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var enderPub, enderKey, _ = ed25519.GenerateKey(rand.Reader)
var _, otherKey, _ = ed25519.GenerateKey(rand.Reader)

// The removal statement the gateway keeps with the tombstone. Its content is
// the removed phone's to check, not this function's.
const evidence = `{"kind":"anchat-device-removal-v2","did":"did-gone"}`

func signedBodyWith(key ed25519.PrivateKey, evidence string) string {
	sig := ed25519.Sign(key, oh.DeviceSessionEndedMessage("carol", "ios-carol", "pixel-gone", "did-gone"))
	ev, _ := json.Marshal(evidence)
	return `{"device_id":"ios-carol","revoked_device_id":"pixel-gone","session_device_id":"did-gone","signature":"` +
		base64.StdEncoding.EncodeToString(sig) + `","evidence":` + string(ev) + `}`
}

func signedBody(key ed25519.PrivateKey) string { return signedBodyWith(key, evidence) }

const finished = `[{"user_id":"carol","is_active":1}]`
const standing = `{"results":[{"rows":[{"device_id":"ios-carol","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`
const removed = `{"results":[{"rows":[]},{"rows":[{"device_id":"ios-carol"}]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`

// marked is the commit's answer: the binding marked (1) or found marked
// before (0), then the kept keys' delete.
func marked(n int) string {
	return `{"committed":true,"results":[{"kind":"exec","rows_affected":` + strconv.Itoa(n) + `},` +
		`{"kind":"exec","rows_affected":1}]}`
}

// boundRemoved: the session named is a removed device's binding.
const boundRemoved = `[{"device_id":"pixel-gone"}]`

func ending(standingBatch string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished, `[{"ed25519_pub":"` + base64.StdEncoding.EncodeToString(enderPub) + `"}]`,
		boundRemoved}
	oh.Host.BatchResults = []string{standingBatch}
	oh.Host.TxResults = []string{marked(1)}
}

var body = signedBody(enderKey)

func TestEnded_marksOnlyARemovedDevicesSession_once(t *testing.T) {
	ending(standing)
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"ended":true`) {
		t.Fatalf("want ended, got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE device_session_bindings SET session_ended_at")
	sql := oh.SQLOf(ops, "UPDATE device_session_bindings")
	// MUTATION: no revocation check — a device that stands marked ended, and
	// its session is never ended when it is removed later. MUTATION: no
	// IS NULL — the moment it was ended rewritten on every retry.
	if !strings.Contains(sql, "EXISTS (SELECT 1 FROM revoked_devices") || !strings.Contains(sql, "session_ended_at IS NULL") ||
		oh.ArgsOf(ops, "UPDATE device_session_bindings") != "[[carol pixel-gone did-gone carol pixel-gone]]" {
		t.Fatalf("this account's removed device, not ended yet: %s %s", sql, oh.ArgsOf(ops, "UPDATE device_session_bindings"))
	}
}

func TestEnded_theKeysKeptToProveTheSession_goWithIt_inTheSameCommit(t *testing.T) {
	ending(standing)
	oh.RunMain(t, main, body)
	ops := oh.CommitWith(t, "UPDATE device_session_bindings SET session_ended_at", "DELETE FROM revoked_device_keys")
	sql := oh.SQLOf(ops, "DELETE FROM revoked_device_keys")
	// MUTATION: the keys left — a removed device's public keys outlive the one
	// session they were kept to prove. MUTATION: deleted
	// while a session of it is still owed — its end can no longer be proved.
	if !strings.Contains(sql, "NOT EXISTS (SELECT 1 FROM device_session_bindings") ||
		!strings.Contains(sql, "session_ended_at IS NULL") ||
		oh.ArgsOf(ops, "DELETE FROM revoked_device_keys") != "[[carol pixel-gone carol pixel-gone]]" {
		t.Fatalf("this removed device's keys, once nothing of it is owed: %s", sql)
	}
}

func TestEnded_aDeviceThatDoesNotStandMarksNothing(t *testing.T) {
	ending(removed)
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"DEVICE_REVOKED"`) || oh.Wrote() {
		t.Fatalf("want DEVICE_REVOKED and nothing written, got %s", out)
	}
}

func TestEnded_markedBeforeIsSaid_notAFailure(t *testing.T) {
	ending(standing)
	oh.Host.TxResults = []string{marked(0)}
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ended":false`) || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, ended false, got %s", out)
	}
}

func TestEnded_aRecordTheEndingDeviceDidNotSign_marksNothing(t *testing.T) {
	ending(standing)
	// A lifted access token carries no device key: it signs with its own.
	// MUTATION: no signature — every removed session recorded ended before
	// any device ended it, and none is ever ended.
	if out := oh.RunMain(t, main, signedBody(otherKey)); !strings.Contains(out, `"DEVICE_SIGNATURE_INVALID"`) ||
		oh.Wrote() {
		t.Fatalf("want DEVICE_SIGNATURE_INVALID and nothing written, got %s", out)
	}
}

func TestEnded_onlyTheSessionItNames(t *testing.T) {
	ending(standing)
	oh.RunMain(t, main, body)
	// MUTATION: keyed on the device alone — a session bound since the list
	// was read is recorded ended, and never ended.
	ops := oh.CommitWith(t, "UPDATE device_session_bindings SET session_ended_at")
	if q := oh.SQLOf(ops, "UPDATE device_session_bindings"); !strings.Contains(q, "session_device_id = ?") {
		t.Fatalf("the session named: %s", q)
	}
}

// Another device's session is ended by this function, through
// revoke_device — no session may revoke it under the policy `function`.
func TestEnded_revokesTheSessionAtTheGateway_beforeItIsRecorded(t *testing.T) {
	ending(standing)
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ended":true`) {
		t.Fatalf("want ended, got %s", out)
	}
	// MUTATION: the ender's own device, or the AnChat device id, revoked — or
	// the subject read from the request: another device, or another account's.
	want := oh.DeviceAdmissionCall{Op: "revoke", Subject: "wallet-carol", Device: "did-gone", Evidence: evidence}
	if len(oh.Host.DeviceAdmissions) != 1 || oh.Host.DeviceAdmissions[0] != want {
		t.Fatalf("revoke_device of the caller's subject, the session's device, the evidence; got %v", oh.Host.DeviceAdmissions)
	}
	// The binding read names this account's removed device and that session.
	read := oh.Host.Queries[len(oh.Host.Queries)-1]
	if !strings.Contains(read.Query, "FROM device_session_bindings") || !strings.Contains(read.Query, "FROM revoked_devices") ||
		read.Args != `["carol","pixel-gone","did-gone"]` {
		t.Fatalf("the session is read as this account's removed device's before the revoke: %+v", read)
	}
}

func TestEnded_aRevokeTheGatewayRefused_recordsNothing_andIsAskedAgain(t *testing.T) {
	ending(standing)
	oh.Host.RejectDeviceAdmissions = true
	out := oh.RunMain(t, main, body)
	// MUTATION: recorded ended anyway — the session is owed no more and is
	// never ended. MUTATION: final — the ender gives the session up.
	if !strings.Contains(out, `"DEVICE_REVOKE_FAILED"`) || !strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("want a retryable DEVICE_REVOKE_FAILED and nothing written, got %s", out)
	}
}

func TestEnded_aSessionThatIsNoRemovedDevicesBinding_isNeitherRevokedNorRecorded(t *testing.T) {
	ending(standing)
	oh.Host.QueryResults[2] = `[]`
	out := oh.RunMain(t, main, body)
	// MUTATION: the read skipped — the gateway asked to revoke a device that
	// stands, or another account's session.
	if !strings.Contains(out, `"ended":false`) || len(oh.Host.DeviceAdmissions) != 0 || oh.Wrote() {
		t.Fatalf("want ended false, no revoke, nothing written; got %s %v", out, oh.Host.DeviceAdmissions)
	}
}

func TestEnded_evidenceIsRequired_andAtMost16KiB(t *testing.T) {
	for name, ev := range map[string]string{
		"missing":     "",
		"over 16 KiB": strings.Repeat("e", oh.MaxRevocationEvidenceBytes+1),
	} {
		ending(standing)
		out := oh.RunMain(t, main, signedBodyWith(enderKey, ev))
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.DeviceAdmissions) != 0 || oh.Wrote() {
			t.Fatalf("%s: want VALIDATION_FAILED, no revoke, nothing written; got %s", name, out)
		}
	}
}

func TestEnded_refusalsBeforeTheRevoke_revokeNothing(t *testing.T) {
	ending(removed)
	oh.RunMain(t, main, body)
	ending(standing)
	removedAgain := len(oh.Host.DeviceAdmissions)
	oh.RunMain(t, main, signedBody(otherKey))
	if removedAgain != 0 || len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("an ender that does not stand, or a signature not its own, revokes nothing; got %v", oh.Host.DeviceAdmissions)
	}
}
