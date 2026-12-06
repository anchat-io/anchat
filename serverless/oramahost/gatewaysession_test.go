//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The gateway's session of a device and its admission (gatewaysession.go).

func scriptCaller(subject, did, state string) {
	ResetHost()
	Host.CallerJWT = subject
	Host.CallerDeviceID = did
	Host.CallerDeviceState = state
}

func TestCallerGatewaySession_isTheGatewaysWordNeverTheClients(t *testing.T) {
	scriptCaller("wallet-1", "did-new", SessionDevicePending)
	got, ok := CallerGatewaySession()
	if !ok || got != (GatewaySession{Subject: "wallet-1", DeviceID: "did-new", Pending: true}) {
		t.Fatalf("a pending session is recorded as pending; got %+v ok=%v", got, ok)
	}

	// MUTATION: "pending" read as anything but an exact answer — a state the
	// gateway did not give as pending makes a session approvable.
	for _, state := range []string{SessionDeviceActive, "", "PENDING", "unknown"} {
		scriptCaller("wallet-1", "did-new", state)
		got, ok = CallerGatewaySession()
		if !ok || got.Pending {
			t.Fatalf("state %q must not be recorded as pending; got %+v ok=%v", state, got, ok)
		}
	}
}

func TestCallerGatewaySession_aSessionBoundToNoDeviceIsNoDevicesAndAnswersForIt(t *testing.T) {
	scriptCaller("wallet-1", "", SessionDevicePending)
	if _, ok := CallerGatewaySession(); ok {
		t.Fatal("a session bound to no device cannot ask to be admitted")
	}
	if got := Host.Queries; len(got) != 0 {
		t.Fatalf("nothing is read: %v", got)
	}
	scriptCaller("", "did-new", SessionDevicePending)
	if _, ok := CallerGatewaySession(); ok {
		t.Fatal("a session with no subject cannot ask to be admitted")
	}
}

func TestGatewaySession_admitsExactlyTheRecordedSessionOfAPendingDevice(t *testing.T) {
	ResetHost()
	s := RecordedGatewaySession("wallet-1", "did-new", 1)
	if !s.Admit() {
		t.Fatal("a pending session is admitted")
	}
	if len(Host.DeviceAdmissions) != 1 ||
		Host.DeviceAdmissions[0] != (DeviceAdmissionCall{Op: "approve", Subject: "wallet-1", Device: "did-new"}) {
		t.Fatalf("approve_device is called for the recorded subject and device; got %v", Host.DeviceAdmissions)
	}

	Host.RejectDeviceAdmissions = true
	if s.Admit() {
		t.Fatal("a gateway that answers 0 has not admitted the session")
	}
}

func TestGatewaySession_aSessionRecordedAsAdmittedMakesNoHostCall(t *testing.T) {
	ResetHost()
	Host.RejectDeviceAdmissions = true // the gateway would refuse; it is never asked
	s := RecordedGatewaySession("wallet-1", "did-old", 0)
	if !s.Admit() || len(Host.DeviceAdmissions) != 0 {
		t.Fatalf("nothing to approve; got %v", Host.DeviceAdmissions)
	}
	if s.Deny() || len(Host.DeviceAdmissions) != 0 {
		t.Fatalf("the gateway refuses to deny an active device, so it is not asked; got %v", Host.DeviceAdmissions)
	}
}

// A row that predates the recording (or a fault) has a pending flag and no
// session. Admitting it must fail, never approve an empty id.
func TestGatewaySession_aPendingFlagWithNoSessionOnRecordCannotBeAdmittedOrDenied(t *testing.T) {
	ResetHost()
	for _, s := range []GatewaySession{
		RecordedGatewaySession("", "did-new", 1),
		RecordedGatewaySession("wallet-1", "", 1),
	} {
		if s.Admit() || s.Deny() {
			t.Fatalf("%+v must be neither admitted nor denied", s)
		}
	}
	if len(Host.DeviceAdmissions) != 0 {
		t.Fatalf("no host call without a subject and a device; got %v", Host.DeviceAdmissions)
	}
}

func TestGatewaySession_deniesTheRecordedSession(t *testing.T) {
	ResetHost()
	s := RecordedGatewaySession("wallet-1", "did-new", 1)
	if !s.Deny() {
		t.Fatal("a pending session is denied")
	}
	if len(Host.DeviceAdmissions) != 1 ||
		Host.DeviceAdmissions[0] != (DeviceAdmissionCall{Op: "deny", Subject: "wallet-1", Device: "did-new"}) {
		t.Fatalf("deny_device is called for the recorded subject and device; got %v", Host.DeviceAdmissions)
	}
}

// IsCaller is how a poll knows the request it reads is its own: the device id
// in the payload is the client's to state, the session is not.
func TestGatewaySession_isCallerComparesTheSessionNotAStatedId(t *testing.T) {
	scriptCaller("wallet-1", "did-new", SessionDevicePending)
	if !RecordedGatewaySession("wallet-1", "did-new", 1).IsCaller() {
		t.Fatal("the recorded session is the caller's")
	}
	if RecordedGatewaySession("wallet-1", "did-other", 1).IsCaller() {
		t.Fatal("another device's session is not the caller's")
	}
	if RecordedGatewaySession("wallet-2", "did-new", 1).IsCaller() {
		t.Fatal("another subject's is not either")
	}
	if RecordedGatewaySession("wallet-1", "", 1).IsCaller() {
		t.Fatal("an empty id is nobody's")
	}
	scriptCaller("wallet-1", "", SessionDevicePending)
	if RecordedGatewaySession("wallet-1", "", 1).IsCaller() {
		t.Fatal("a caller bound to no device is nobody")
	}
}

func TestAckGatewayAdmissionRefused_isRetryableAndNamed(t *testing.T) {
	ResetHost()
	out := RunMain(t, func() { AckGatewayAdmissionRefused() }, "")
	if !strings.Contains(out, GatewayAdmissionRefusedReason) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("got %s", out)
	}
}

// The router's half of the gateway's door: a session the gateway holds pending
// is served the calls open to it and nothing else — and a subscription is not
// a call (op ""), so it is refused too.
func TestPendingSessionRefusal_servesAPendingSessionOnlyTheOpenCalls(t *testing.T) {
	scriptCaller("wallet-1", "did-new", SessionDevicePending)
	for _, op := range []string{"message.create", "sync.deltas", "device.approve", "roster.publish", ""} {
		code, message, refused := PendingSessionRefusal(op)
		if !refused || code != "DEVICE_PENDING_APPROVAL" || message != PendingSessionMessage {
			t.Fatalf("%q from a pending session is refused by the gateway's name; got %q %q %v", op, code, message, refused)
		}
	}
	for _, op := range []string{"device.join-request", "device.join-status", "recovery.complete", "roster.chain"} {
		if _, _, refused := PendingSessionRefusal(op); refused {
			t.Fatalf("%s is open to a pending session", op)
		}
	}
	// An admitted session, and one the gateway names no state for, are not
	// asked about here: the account's rules judge them.
	for _, state := range []string{SessionDeviceActive, ""} {
		scriptCaller("wallet-1", "did-new", state)
		if _, _, refused := PendingSessionRefusal("message.create"); refused {
			t.Fatalf("state %q is not refused here", state)
		}
	}
}

// revoke_device: another device of the account, ended by a
// function, with the evidence the gateway keeps beside its tombstone.
func TestRevokeDevice_revokesTheNamedDeviceWithItsEvidence(t *testing.T) {
	ResetHost()
	if !RevokeDevice("wallet-1", "did-gone", `{"kind":"anchat-device-removal-v2"}`) {
		t.Fatal("a revoke the gateway took is true")
	}
	want := DeviceAdmissionCall{Op: "revoke", Subject: "wallet-1", Device: "did-gone", Evidence: `{"kind":"anchat-device-removal-v2"}`}
	if len(Host.DeviceAdmissions) != 1 || Host.DeviceAdmissions[0] != want {
		t.Fatalf("revoke_device is called for the subject, device and evidence; got %v", Host.DeviceAdmissions)
	}

	Host.RejectDeviceAdmissions = true
	if RevokeDevice("wallet-1", "did-gone", "e") {
		t.Fatal("a gateway that answers 0 has not revoked the device")
	}
}

func TestRevokeDevice_evidenceTheGatewayWouldRefuseMakesNoHostCall(t *testing.T) {
	ResetHost()
	// At the limit is kept; MUTATION: `>=` refuses the 16 KiB the gateway keeps.
	if !RevokeDevice("wallet-1", "did-gone", strings.Repeat("e", MaxRevocationEvidenceBytes)) {
		t.Fatal("16 KiB of evidence is kept")
	}
	ResetHost()
	for name, evidence := range map[string]string{
		"over 16 KiB": strings.Repeat("e", MaxRevocationEvidenceBytes+1),
		"not UTF-8":   "\xff\xfe",
	} {
		if RevokeDevice("wallet-1", "did-gone", evidence) {
			t.Fatalf("%s: refused before the gateway", name)
		}
	}
	if RevokeDevice("", "did-gone", "e") || RevokeDevice("wallet-1", "", "e") {
		t.Fatal("no subject or no device: nothing to revoke")
	}
	if len(Host.DeviceAdmissions) != 0 {
		t.Fatalf("no host call for a revoke the gateway would refuse; got %v", Host.DeviceAdmissions)
	}
}
