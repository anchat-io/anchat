package oramahost

// THE SESSION A DEVICE ACTS THROUGH.
//
// A device of the account is named on the wire by its AnChat id — the key-set
// id its roster lists — which is the client's to state. The session it calls
// with is bound by the gateway to a hardware key (`did`), which the client
// cannot state: the gateway proved it. A binding ties the two, made by the
// device itself — its own signing key over the session (`DeviceSessionMessage`,
// device-bind) — and from then on a call naming the device is taken only from
// that session.
//
// Without it, a device the account removed, whose session the gateway still
// honours until it expires, could name another device of the account and act
// as that device everywhere a function asks only whether the device it is told
// of stands.
//
// One binding per device, one device per session: a device bound again (its
// hardware key replaced) replaces its binding, and a session bound to another
// device of the account — an install whose AnChat keys were made again over a
// hardware key the Keychain kept — is moved to the device that proves it now.

// DeviceSessionDomain tags what a device signs to bind its session, so the
// signature can be nothing else the device signs.
const DeviceSessionDomain = "anchat-device-session-v1"

// DeviceSessionMessage is the bytes a device signs, with its Ed25519 key, to
// bind the session `sessionDeviceID` (the gateway's `did`) to itself.
func DeviceSessionMessage(userID, deviceID, sessionDeviceID string) []byte {
	return []byte(DeviceSessionDomain + "\n" + userID + "\n" + deviceID + "\n" + sessionDeviceID)
}

// DeviceSessionEndedDomain tags what a device signs to record a removed
// device's session ended.
const DeviceSessionEndedDomain = "anchat-device-session-ended-v1"

// DeviceSessionEndedMessage is the bytes the device `enderDeviceID` signs, with
// its Ed25519 key, to record that it ended the session `sessionDeviceID` of the
// removed device `revokedDeviceID` at the gateway (device-session-ended). A
// lifted access token carries no device key, so it cannot record one ended
// that was not.
func DeviceSessionEndedMessage(userID, enderDeviceID, revokedDeviceID, sessionDeviceID string) []byte {
	return []byte(DeviceSessionEndedDomain + "\n" + userID + "\n" + enderDeviceID + "\n" +
		revokedDeviceID + "\n" + sessionDeviceID)
}

// CallerDeviceID is the device the caller's session is bound to (the
// gateway's `did`), "" for a session bound to none (a cron, a trigger, an
// operator's key).
func CallerDeviceID() string { return readGuestBuffer(rawGetCallerDeviceID()) }

// The standings a caller's own device adds to DeviceStanding's.
const (
	// StandingUnbound: listed, and no session bound to it yet. It binds first
	// (device.bind); nothing else it sends is taken until it has.
	StandingUnbound = "unbound"
	// StandingForeignSession: listed, and bound to a session other than the
	// caller's. Final for this session: the device it names is not this one.
	StandingForeignSession = "foreign_session"
	// StandingSessionless: the caller's session is bound to no device, so it
	// can be no device's.
	StandingSessionless = "sessionless"
)

// CallerDeviceQueries — the reads `CallerDeviceStanding` makes, for a caller
// that batches its reads (message-create): DeviceStandingQueries, the named
// device's binding, then the device the caller's session is bound to. Pass
// their results, in this order, to `CallerDeviceStandingFrom`.
func CallerDeviceQueries(userID, deviceID string) []DBOp {
	return append(DeviceStandingQueries(userID, deviceID),
		Query(
			`SELECT session_device_id FROM device_session_bindings
			  WHERE user_id = ? AND device_id = ? LIMIT 1`,
			userID, deviceID,
		),
		Query(
			`SELECT device_id FROM device_session_bindings
			  WHERE user_id = ? AND session_device_id = ? LIMIT 1`,
			userID, CallerDeviceID(),
		),
	)
}

// CallerDeviceStandingFrom decides the standing of the device a caller names
// as its own, from the results of `CallerDeviceQueries`. The SESSION first: a
// session bound to one device of the account names no other, whatever that
// one's standing — a removed device's session stays its own (its binding is
// kept), so it can name no device that stands. Then DeviceStanding's, and for
// a listed device — registered or lapsed — whether it is bound to the caller's
// session.
func CallerDeviceStandingFrom(deviceID string, results []DBOpResult) (standing string, ok bool) {
	if len(results) != 6 {
		return "", false
	}
	if results[4].Error != "" || results[5].Error != "" {
		return "", false
	}
	session := CallerDeviceID()
	if session != "" && len(results[5].Rows) > 0 {
		own, isString := results[5].Rows[0]["device_id"].(string)
		if !isString || own == "" {
			return "", false
		}
		if own != deviceID {
			return StandingForeignSession, true
		}
	}
	standing, ok = DeviceStandingFrom(deviceID, results[:4])
	if !ok {
		return "", false
	}
	if standing != "registered" && standing != "expired" {
		return standing, true
	}
	if session == "" {
		return StandingSessionless, true
	}
	if len(results[4].Rows) == 0 {
		return StandingUnbound, true
	}
	bound, isString := results[4].Rows[0]["session_device_id"].(string)
	if !isString || bound == "" {
		return "", false
	}
	if bound != session {
		return StandingForeignSession, true
	}
	return standing, true
}

// SessionDeviceOf is the device of userID the caller's session is bound to, ""
// for none (or a session bound to no device). For a frame that names no
// device: what it is sent from is the session's device all the same.
func SessionDeviceOf(userID, consistency string) (deviceID string, ok bool) {
	session := CallerDeviceID()
	if session == "" {
		return "", true
	}
	result, err := DBQueryBatchConsistency([]DBOp{Query(
		`SELECT device_id FROM device_session_bindings
		  WHERE user_id = ? AND session_device_id = ? LIMIT 1`,
		userID, session,
	)}, consistency)
	if err != nil || len(result.Results) != 1 || result.Results[0].Error != "" {
		return "", false
	}
	if len(result.Results[0].Rows) == 0 {
		return "", true
	}
	own, isString := result.Results[0].Rows[0]["device_id"].(string)
	if !isString || own == "" {
		return "", false
	}
	return own, true
}

// CallerDeviceStanding — the standing of the device the caller names as its
// own, at a stated read consistency (the rpc-router reads "none").
func CallerDeviceStanding(userID, deviceID, consistency string) (standing string, ok bool) {
	if deviceID == "" {
		return "unknown", true
	}
	result, err := DBQueryBatchConsistency(CallerDeviceQueries(userID, deviceID), consistency)
	if err != nil {
		return "", false
	}
	return CallerDeviceStandingFrom(deviceID, result.Results)
}
