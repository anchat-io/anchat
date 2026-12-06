package oramahost

// DeviceStanding — what the server knows about one of an account's devices.
//
// Six answers, and they must stay six:
//
//   - "registered": the device's credential is here (a roster made it active —
//     genesis, an approval or a completed recovery — and no revocation has
//     removed it), and its window has not run out;
//   - "expired": the credential is here and has lapsed by the database clock. No authority: refused like a removed device, except the
//     reads that tell it so and the revive a lapsed primary may still sign;
//   - "revoked": the account revoked it — recorded in `revoked_devices`
//     (migration 0065), which outlives the entry being dropped from the roster
//     later, or listed in the account's latest signed roster;
//   - "pending": it asked to join (`device_join_requests`) and no
//     device has answered — including a request that has since expired, which
//     the device must ask again: it is waiting, not refused — and one the
//     device withdrew by starting a recovery, which it now waits on;
//   - "denied": its request was denied. Final for that id: the denied screen's
//     only action is "Sign out";
//   - "unknown": none of these. A phone still onboarding — the first device of
//     a new account, before its genesis lands — or an id this account never
//     saw.
//
// "revoked" and "unknown" look alike from the credential table alone, and they
// call for opposite answers: one is final, the other heals in seconds. Folding
// them together either loses a new phone's first message or tells a removed
// one to keep retrying. "pending" and "denied" are the same distinction for a
// device that joined with the seed: one is waiting for its owner, the other
// was turned away.
//
// `device_credentials` IS THE DEVICE TABLE FOR v2, and `user_devices` is NOT.
// The latter is the legacy push/VoIP registration with its own id namespace —
// the ids never overlap, so asking it whether a roster device belongs to an
// account answers "no" for EVERY device of EVERY account. That mistake once
// refused the sender-key pull for everyone. This is the one place that asks,
// so the next caller cannot repeat it.
//
// `ok` is false when any lookup failed — a failed read is never an answer.
func DeviceStanding(userID, deviceID string) (standing string, ok bool) {
	return DeviceStandingConsistency(userID, deviceID, "")
}

// DeviceStandingConsistency — the same question at a stated read consistency.
// The rpc-router asks it before EVERY call and subscription, where a
// leader-routed read (~270ms) would sit in front of each one on a
// single-threaded reactor. It reads "none": a revocation seen a moment late
// costs a moment, and a follower that has fallen behind is promoted to the
// leader by the gateway's own gate.
func DeviceStandingConsistency(userID, deviceID, consistency string) (standing string, ok bool) {
	if deviceID == "" {
		return "unknown", true
	}
	result, err := DBQueryBatchConsistency(DeviceStandingQueries(userID, deviceID), consistency)
	if err != nil {
		return "", false
	}
	return DeviceStandingFrom(deviceID, result.Results)
}

// DeviceStandingQueries — the reads `DeviceStanding` makes, for a caller that
// batches its reads into one round trip (message-create). Pass their results,
// in this order, to `DeviceStandingFrom`.
func DeviceStandingQueries(userID, deviceID string) []DBOp {
	return []DBOp{
		// Lapsed is judged on the DATABASE clock: every time in a
		// credential has one fixed-width spelling, so the text compares as time.
		Query(
			`SELECT device_id,
			        (expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS lapsed
			   FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`,
			userID, deviceID,
		),
		Query(
			`SELECT device_id FROM revoked_devices WHERE user_id = ? AND device_id = ? LIMIT 1`,
			userID, deviceID,
		),
		Query(
			`SELECT roster_blob FROM device_rosters WHERE user_id = ?
			  ORDER BY roster_version DESC LIMIT 1`,
			userID,
		),
		// Keyed (user_id, device_id): one row per device, the latest request.
		Query(
			`SELECT status FROM device_join_requests WHERE user_id = ? AND device_id = ? LIMIT 1`,
			userID, deviceID,
		),
	}
}

// DeviceStandingFrom decides from the results of `DeviceStandingQueries`.
// Results, not rows: an error inside one query of a batch arrives in that
// result, not as a batch failure, and read as empty rows it would turn a
// storage fault into "not registered yet".
func DeviceStandingFrom(deviceID string, results []DBOpResult) (standing string, ok bool) {
	if deviceID == "" {
		return "unknown", true
	}
	if len(results) != 4 {
		return "", false
	}
	for _, r := range results {
		if r.Error != "" {
			return "", false
		}
	}
	// The revocation record FIRST: it is final, and a credential for an id it
	// names is one that should not exist — never evidence that the device is
	// back.
	if len(results[1].Rows) > 0 {
		return "revoked", true
	}
	// The latest roster's revoked list SECOND, before the credential: the
	// roster is committed before the purges that delete the credential (see
	// PurgeRevokedDevices), so for a moment — or, if the purge was lost, until
	// the healer runs — a revoked device still has one. Read in the other
	// order, that device answered "registered".
	if len(results[2].Rows) > 0 {
		blob, isString := results[2].Rows[0]["roster_blob"].(string)
		if !isString {
			return "", false
		}
		// Only the LATEST link's revoked ids are read here, not the chain's
		// cumulative set: this runs before every call on the router, and the
		// chain rule already judged the link when it was stored
		// (rosterchain.go). The latest link suffices because of the healer
		// (HealRevocations): every roster writer records and purges every
		// revocation the stored chain has made BEFORE it commits the next
		// link. An id can leave the latest link's revoked list only through a
		// link that "clears" it, and that link's writer had to load a head
		// listing the id — so the id's `revoked_devices` row (read first,
		// above) exists before the clearing link does.
		revoked, err := RevokedEntriesFromBlob(blob)
		if err != nil {
			return "", false
		}
		for _, r := range revoked {
			if r.DeviceID == deviceID {
				return "revoked", true
			}
		}
	}
	if len(results[0].Rows) > 0 {
		switch lapsed := results[0].Rows[0]["lapsed"].(type) {
		case float64:
			if lapsed != 0 {
				return "expired", true
			}
			return "registered", true
		default:
			// A comparison that did not come back as 0 or 1 is not an answer.
			return "", false
		}
	}
	// After the credential and the revocations, never before: an approved
	// device's request row stays behind as "approved", and a row can never
	// outrank the roster's own answer.
	if len(results[3].Rows) > 0 {
		status, isString := results[3].Rows[0]["status"].(string)
		if !isString {
			return "", false
		}
		switch status {
		case "pending", "expired", "withdrawn":
			// A withdrawn request (migration 0165) belongs to a phone
			// that started a recovery after asking to join: it is now waiting
			// on that recovery and is still pending at the gateway, which
			// recovery.complete admits. Read as anything but pending it would
			// answer a lookup fault to every call it makes, recovery.status
			// and recovery.complete included.
			return "pending", true
		case "denied":
			return "denied", true
		case "approved":
			// Approved, yet no credential and no revocation: the approval's
			// own commit writes the credential, so this row describes a state
			// that cannot exist. Not an answer.
			return "", false
		default:
			return "", false
		}
	}
	return "unknown", true
}

// RequireActiveDevice refuses a call made in the name of a device that may not
// make it, and reports whether the caller may go on. Used by every function
// that stores ciphertext a device sealed (messages, edits, sender-key and
// archive-key hand-overs) and by every one that serves or clears a device's
// key mailbox — one question, asked one way, answered the same everywhere.
//
// The device id is the caller's to state; the session is not (devicesession.go).
// A device is taken only from the session it bound itself to, so a removed
// phone whose session still works cannot name another device of the account
// and go on as it — an access control against a hostile client, not only the
// way an honest removed phone stops.
func RequireActiveDevice(caller, deviceID string) bool {
	standing, ok := CallerDeviceStanding(caller, deviceID, "")
	return AckUnlessDeviceStands(standing, ok)
}

// DeviceExpiredMessage — a device listed and lapsed. Not final: a
// primary revives, a companion is recorded lapsed by its next present pass. So
// never the words of the final state ("signed out after a long time without
// use"), which the client shows as permanent.
const DeviceExpiredMessage = "this device is inactive: its credential has lapsed"

// DeviceUnboundMessage — a device listed that has not bound its session yet.
const DeviceUnboundMessage = "this device has not bound its session yet"

// DeviceSessionMismatchMessage — a device named by a session it is not bound to.
const DeviceSessionMismatchMessage = "this session is not the device it names"

// DeviceSessionRequiredMessage — a session bound to no device names a device.
const DeviceSessionRequiredMessage = "this session is bound to no device"

// AckUnlessDeviceStands answers for a standing already decided — by a caller
// that read it in its own batch — and reports whether to go on.
func AckUnlessDeviceStands(standing string, ok bool) bool {
	if !ok {
		AckError("STORAGE_ERROR", "device standing lookup failed", true)
		return false
	}
	switch standing {
	case "registered":
		return true
	case "expired":
		AckError("DEVICE_EXPIRED", DeviceExpiredMessage, false)
	case "revoked":
		AckError("DEVICE_REVOKED", "this device was removed from your account", false)
	case "pending":
		AckError("DEVICE_PENDING", "this device is waiting for approval from another of your devices", false)
	case "denied":
		AckError("DEVICE_DENIED", "this device's request to join your account was denied", false)
	case StandingUnbound:
		// Retryable: the device binds its session (device.bind) and sends again.
		AckError("DEVICE_UNBOUND", DeviceUnboundMessage, true)
	case StandingForeignSession:
		// Retryable: the device itself binds this session again (its key, over
		// it) and sends again. A session that is not the device cannot.
		AckError("DEVICE_SESSION_MISMATCH", DeviceSessionMismatchMessage, true)
	case StandingSessionless:
		AckError("DEVICE_SESSION_REQUIRED", DeviceSessionRequiredMessage, false)
	default:
		// Retryable: a new device's registration is still on its way.
		AckError("DEVICE_NOT_REGISTERED", "this device is not registered yet", true)
	}
	return false
}

// DeviceBindOp is the call a device binds its session by (device-bind): the
// one call a listed device that is not bound yet may make.
const DeviceBindOp = "device.bind"

// ConnectionRefusal answers the rpc-router's question, which is narrower than
// `RequireActiveDevice`'s: may a connection that names this device use the
// account AT ALL? A removed device is refused, and so is a device named by a
// session other than the one it bound (`CallerDeviceStanding`). An unknown one is a phone
// still registering — its own roster link (`roster.publish`), and everything
// onboarding does before it, arrives through the same connection — and the functions that
// need a registered device already ask for one themselves.
//
// This is what makes a removed phone stop everywhere rather than only where a
// function remembered to check: settings, deletes, vanish, wallet reads, live
// subscriptions. The id is the caller's to state; the
// session it comes through is not, and the device is taken from its own only.
//
// `refused` with `retryable` is a lookup that failed — never an answer.
//
// ONE CALL IS NEVER REFUSED: the one a removed device learns it was removed
// by (`OpOpenToRemovedDevice`). Refused too, the device could never record its
// own removal, and it sat on an app where every call failed with nothing on
// screen to say why (security review of the removed-device batch).
//
// A DEVICE THAT JOINED WITH THE SEED is refused everything until a roster
// lists it: `DEVICE_PENDING` while it waits, `DEVICE_DENIED` once
// turned away — except the calls it needs to ask, to be answered, to read the
// chain that will list it, and to recover instead (`OpOpenToPendingDevice`).
// The cryptographic rule does not rest on this — no verified roster lists the
// device, so nothing is sealed to it — and a device not yet listed has no
// binding to be held to, so its id is the caller's to state. It is what keeps a
// seed-holding session from using the account's server-side state as though
// it were a device.
func ConnectionRefusal(op, standing string, ok bool) (code, message string, retryable, refused bool) {
	if OpOpenToRemovedDevice(op) {
		return "", "", false, false
	}
	if !ok {
		return "STORAGE_ERROR", "device standing lookup failed", true, true
	}
	switch standing {
	case "expired":
		// Lapsed: it may read its chain (the open ops above) and
		// reach the three roster writers, which judge it themselves on the
		// database clock (`LinkAuthorityHolds`): a lapsed primary's revive
		// passes, anything else it signed is refused for good
		// (`cosigner_expired`). Refused HERE instead, a roster change it queued
		// before it lapsed would wait forever — and, in flight, hold back the
		// revive itself. Nothing else.
		if op == "roster.publish" || op == "device.approve" || op == "device.revoke" {
			return "", "", false, false
		}
		return "DEVICE_EXPIRED", DeviceExpiredMessage, false, true
	case "revoked":
		return "DEVICE_REVOKED", "this device was removed from your account", false, true
	case StandingUnbound:
		// A device listed and not bound yet: it binds, and nothing else it
		// sends is taken until it has — the binding is what tells this device
		// from one its account removed naming it. Except what the device signs
		// with its own key, judged by its function against that key (a roster
		// change's co-signature, LinkAuthorityHolds; a vanish's device_sig):
		// a device removed cannot make those for another, and a build that
		// does not bind yet keeps its ways out (sentOnAnyBuild).
		// And whether a vanish landed, which a device that sent one asks; and
		// what a device waiting for approval asks — a device approved a moment
		// ago is listed and not bound yet, and learns its approval by asking
		// (`device.join-status`).
		if op == DeviceBindOp || op == "account.vanish-status" || OpSignedByTheDevice(op) ||
			OpOpenToPendingDevice(op) {
			return "", "", false, false
		}
		return "DEVICE_UNBOUND", DeviceUnboundMessage, true, true
	case StandingForeignSession:
		// The device binds this session again, if it is the device: binding
		// is open to it as to an unbound one (its key decides). And a new
		// install on a hardware key the Keychain kept from the old one asks to
		// join as a new device through the session the old one bound: what a
		// device waiting for approval may ask, anyone holding the seed may.
		if op == DeviceBindOp || OpOpenToPendingDevice(op) {
			return "", "", false, false
		}
		return "DEVICE_SESSION_MISMATCH", DeviceSessionMismatchMessage, true, true
	case StandingSessionless:
		return "DEVICE_SESSION_REQUIRED", DeviceSessionRequiredMessage, false, true
	case "pending":
		if OpOpenToPendingDevice(op) {
			return "", "", false, false
		}
		return "DEVICE_PENDING", "this device is waiting for approval from another of your devices", false, true
	case "denied":
		if OpOpenToPendingDevice(op) {
			return "", "", false, false
		}
		return "DEVICE_DENIED", "this device's request to join your account was denied", false, true
	}
	return "", "", false, false
}

// OpOpenToRemovedDevice — the calls a device its account removed may still
// make: `roster.fetch` and `roster.chain`, how it learns of its own removal.
// The client verifies its own roster by walking the chain, so the
// chain is the read that records the removal on the device; refusing it would
// leave the removed device unable to ever find out why every other call is
// refused. Both are the account's signed statements, readable by any
// signed-in user for any account, so serving them to a removed device tells it
// nothing it could not otherwise read — except the one thing it needs to know.
// Nothing else is here, and nothing that writes ever may be.
func OpOpenToRemovedDevice(op string) bool {
	return op == "roster.fetch" || op == "roster.chain"
}

// OpSignedByTheDevice — the calls whose effect the device signs with its own
// key, and whose function verifies that signature against the key the roster
// lists: the roster writers its link is co-signed for (LinkAuthorityHolds) and
// the vanish (its device_sig). A device named by a session it is not bound to
// can make none of them for that device.
func OpSignedByTheDevice(op string) bool {
	switch op {
	case "roster.publish", "device.approve", "device.revoke", "account.vanish":
		return true
	}
	return false
}

// OpOpenToPendingDevice — the calls a device that is waiting for approval, or
// was denied, may still make (phase-1b contracts): asking to join and
// following its own request, reading the roster chain that will list it, and
// the recovery path for an owner who has no other device to approve with.
// Nothing that acts on the account's conversations, keys or settings is here.
//
// The gateway asks the same question one door earlier (the
// namespace device policy `function`): a device the namespace
// has yet to admit holds a restricted session that reaches only the functions
// deployed with `open_to_pending_devices: true`. Those are exactly the functions
// these ops name, plus the router that carries them, and
// tests/specs/pending-device-open-functions.test.ts holds the two lists equal.
// A new op here needs the flag on its function; a flag on any other function
// needs an op here, or the router refuses what the gateway let through.
func OpOpenToPendingDevice(op string) bool {
	switch op {
	case "device.join-request", "device.join-status", "device.join-reveal",
		"roster.fetch", "roster.chain",
		"recovery.vault-status", "recovery.unlock", "recovery.start",
		"recovery.status", "recovery.complete":
		return true
	}
	return false
}

// PendingSessionMessage — the router's refusal of a socket whose session the
// gateway holds restricted.
const PendingSessionMessage = "this session belongs to a device the server has not opened your account to yet"

// PendingSessionRefusal is the router's own half of the gateway's door
// (the namespace device policy `function`).
//
// The router is open to a pending device — its socket carries the join and
// recovery calls — and the gateway checks every function the router invokes on
// its behalf. What the gateway cannot see is what the router does ITSELF: it
// bridges topics, so a restricted session that was only let onto the socket
// could subscribe to the account's own topics, and no function hop would be
// refused. So the router asks the question too, on every frame: a session the
// gateway holds pending is served the calls open to it (OpOpenToPendingDevice)
// and nothing else — no subscription, no other call — and told so by the
// gateway's own code, DEVICE_PENDING_APPROVAL. Not DEVICE_PENDING, which is
// the AnChat refusal that follows (no roster lists the device): the two facts
// are different and either may hold without the other.
//
// `op` is "" for a frame that is not a call (a subscription). The session's
// state is the gateway's word and follows the socket's refreshes, so the
// refusal ends the moment a refresh makes the session a full one.
func PendingSessionRefusal(op string) (code, message string, refused bool) {
	if CallerSessionDeviceState() != SessionDevicePending || OpOpenToPendingDevice(op) {
		return "", "", false
	}
	return "DEVICE_PENDING_APPROVAL", PendingSessionMessage, true
}
