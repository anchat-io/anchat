package oramahost

import "unicode/utf8"

// THE GATEWAY'S SESSION OF A DEVICE, AND ITS ADMISSION.
//
// Under the namespace's device policy `function`, a device beyond an account's
// first signs in to a RESTRICTED session at the gateway: it reaches its own
// session and the functions deployed with `open_to_pending_devices: true`
// (the join and recovery functions, and the router that carries them), and
// nothing else — not another function, not the account's device list, not a
// revoke. It leaves that state only when one of the namespace's functions
// says so (`approve_device`), and that function must have run AnChat's own
// proof first: an open function that approves without one admits any holder
// of the seed.
//
// Two facts, kept apart everywhere:
//
//   - AnChat's admission: a signed roster lists the device.
//     The cryptographic rule. Without it nothing is sealed to the device.
//   - The gateway's admission: the session may use the namespace at all. The
//     door in front of every function, HTTP-invoked ones included.
//
// They are made by different code at different moments — the roster by an
// approving device or by a completed recovery, the session's state by a host
// call — so the device that asked is NAMED when it asks, from the gateway's
// own word (`get_caller_device_id`, `get_caller_device_state`: the client
// cannot state either), and the roster writer approves exactly that session
// once its roster has committed. Never the caller of the writer: an approving
// device is itself admitted, and approving "the caller" there would approve
// the wrong session.

// The states `get_caller_device_state` answers with.
const (
	// SessionDevicePending: the restricted session of a device the namespace
	// has yet to admit.
	SessionDevicePending = "pending"
	// SessionDeviceActive: an admitted device.
	SessionDeviceActive = "active"
)

// CallerSessionDeviceState is the state of the device the caller's session is
// bound to, as the gateway minted its token: "pending", "active", or "" for a
// session bound to no device (or no caller). Set by the gateway; nothing in the
// request reaches it.
func CallerSessionDeviceState() string { return readGuestBuffer(rawGetCallerDeviceState()) }

// ApproveSessionDevice makes `subject`'s pending device `deviceID` (the
// gateway's `did`) active, so that its next refresh is a full session. True
// when the device is active afterwards — approving an active one changes
// nothing; false when it is not the account's, was revoked, or the namespace's
// policy is not `function`.
//
// Call it only after AnChat's own proof (GatewaySession.Admit is the way): see
// the note at the top of this file.
func ApproveSessionDevice(subject, deviceID string) bool {
	return rawApproveDevice(strPtr(subject), uint32(len(subject)), strPtr(deviceID), uint32(len(deviceID))) == 1
}

// DenySessionDevice revokes `subject`'s pending device `deviceID`: its session,
// sockets and tokens stop on every gateway within ten seconds, and its key can
// never sign in again. False for an active or unknown device, or a policy other
// than `function`.
func DenySessionDevice(subject, deviceID string) bool {
	return rawDenyDevice(strPtr(subject), uint32(len(subject)), strPtr(deviceID), uint32(len(deviceID))) == 1
}

// MaxRevocationEvidenceBytes is what the gateway keeps with a revoked device's
// tombstone, at most: 16 KiB of UTF-8 (Orama auth.MaxRevocationEvidenceBytes).
// The host answers 0 past it, with the reason only in its own log; refusing
// here first names it in ours.
const MaxRevocationEvidenceBytes = 16 << 10

// RevokeDevice revokes `subject`'s device `deviceID` (the gateway's `did`),
// active or pending, in this namespace: its session, sockets and tokens end and
// its key never signs in again (`revoke_device`). `evidence`
// is kept verbatim with the tombstone and shown in the device's DEVICE_REVOKED
// refusals. Repeating it changes nothing and answers true. False when the
// gateway refused it (not the account's device, the invocation's admission
// budget spent, a store failure: the reason is in the gateway's log), and —
// with no host call — when the evidence is over MaxRevocationEvidenceBytes or
// not UTF-8, or no subject or device is named.
//
// It ends ANOTHER device of the account, which under the policy `function` no
// session may do (a session revokes only its own device): the function that
// calls it must have proved first that the device is the account's to end.
func RevokeDevice(subject, deviceID, evidence string) bool {
	if subject == "" || deviceID == "" || len(evidence) > MaxRevocationEvidenceBytes || !utf8.ValidString(evidence) {
		return false
	}
	return rawRevokeDevice(strPtr(subject), uint32(len(subject)), strPtr(deviceID), uint32(len(deviceID)),
		strPtr(evidence), uint32(len(evidence))) == 1
}

// GatewaySession is one session of a device at the gateway, as the gateway
// proved it when the device asked to be admitted: whose, which device (the
// `did`), and whether the gateway held it pending then. What a join request
// and a recovery record, so the writer that later admits the device in AnChat
// can admit that very session at the gateway.
type GatewaySession struct {
	// Subject is the JWT subject, as `approve_device` takes it.
	Subject string
	// DeviceID is the gateway's id of the device (`did`).
	DeviceID string
	// Pending: the gateway held the session pending when it was recorded. An
	// admitted one (a reinstall over a hardware key the Keychain kept, a
	// namespace not on the `function` policy yet) has nothing to approve.
	Pending bool
}

// CallerGatewaySession is the session the caller is calling through. `ok` is
// false, with the answer already given, when it is bound to no device: a
// request to be admitted names a device, and a session bound to none is no
// device's (DEVICE_SESSION_REQUIRED, as everywhere else a device is named).
func CallerGatewaySession() (GatewaySession, bool) {
	id := CallerDeviceID()
	if id == "" {
		AckError("DEVICE_SESSION_REQUIRED", DeviceSessionRequiredMessage, false)
		return GatewaySession{}, false
	}
	subject := GetCallerJwtSubject()
	if subject == "" {
		AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return GatewaySession{}, false
	}
	// Anything but "pending" is not held back: an answer the gateway did not
	// give as pending never makes a session approvable here, so a state read
	// wrongly fails closed (the device stays restricted), never open.
	return GatewaySession{
		Subject:  subject,
		DeviceID: id,
		Pending:  CallerSessionDeviceState() == SessionDevicePending,
	}, true
}

// RecordedGatewaySession is a session as a row stored it. The pending flag is
// an INTEGER column (0 or 1).
func RecordedGatewaySession(subject, deviceID string, pending int64) GatewaySession {
	return GatewaySession{Subject: subject, DeviceID: deviceID, Pending: pending != 0}
}

// PendingColumn is the pending flag as the INTEGER column stores it.
func (g GatewaySession) PendingColumn() int {
	if g.Pending {
		return 1
	}
	return 0
}

// IsCaller reports whether this recorded session is the one the caller is
// calling through.
func (g GatewaySession) IsCaller() bool {
	return g.DeviceID != "" && g.DeviceID == CallerDeviceID() && g.Subject == GetCallerJwtSubject()
}

// Admit makes the recorded session an admitted one at the gateway, and reports
// whether it is. A session recorded as already admitted needs nothing and no
// host call is made; one with no device or no subject on record cannot be
// admitted (a row that predates the recording is closed by its migration, so
// this is a state no writer produces).
//
// AnChat's own admission must have COMMITTED before this is called.
func (g GatewaySession) Admit() bool {
	if !g.Pending {
		return true
	}
	if g.DeviceID == "" || g.Subject == "" {
		return false
	}
	return ApproveSessionDevice(g.Subject, g.DeviceID)
}

// Deny turns the recorded session away at the gateway and reports whether the
// gateway did. False is not always a fault: the gateway refuses to deny an
// active device, which a session recorded as already admitted is, so no host
// call is made for one — the AnChat refusal stands and the session is as it
// was. Callers say which of the two they got.
func (g GatewaySession) Deny() bool {
	if !g.Pending || g.DeviceID == "" || g.Subject == "" {
		return false
	}
	return DenySessionDevice(g.Subject, g.DeviceID)
}

// GatewayAdmissionRefusedReason — the reason of the answer a writer gives when
// AnChat's admission committed and the gateway would not admit the session.
// Retryable: the writer's own retry finds its roster stored and tries the
// gateway again, and the device's next poll (join-status, recovery-status)
// does the same from its side.
const GatewayAdmissionRefusedReason = "gateway_admission_refused"

// AckGatewayAdmissionRefused answers a writer whose roster committed and whose
// session the gateway would not admit.
func AckGatewayAdmissionRefused() {
	AckReason("CONFLICT", GatewayAdmissionRefusedReason, true, nil)
}
