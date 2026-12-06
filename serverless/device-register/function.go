// device-register — handler for `device.register`.
// Upsert a user's device row (platform, fingerprint, device info). Idempotent
// on (user_id, platform). No push token: a wake goes to the topic a device
// named on its mailbox row, and the row's push columns are gone (migration
// 0314). A request that still names one is refused by name, never
// stored and never dropped without a word.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID     string `json:"device_id"`
	UserID       string `json:"user_id"`
	Platform     string `json:"platform"`
	Fingerprint  string `json:"fingerprint,omitempty"`
	DeviceInfo   string `json:"device_info,omitempty"`
	RegisteredAt string `json:"registered_at"`
	// PushToken and PushEnvironment are read only to refuse them: a token
	// beside an account is no longer kept (ReasonPushTokenRetired).
	PushToken       *string `json:"push_token"`
	PushEnvironment *string `json:"push_environment"`
}

// reasonPushTokenRetired names a registration that carries a push token: the
// server keeps none. A null is no token.
const reasonPushTokenRetired = "push_token_retired"

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.UserID == "" || req.Platform == "" {
		oh.AckError("VALIDATION_FAILED", "device_id, user_id, platform required", false)
		return
	}
	if req.RegisteredAt == "" {
		oh.AckError("VALIDATION_FAILED", "registered_at required", false)
		return
	}
	if (req.PushToken != nil && *req.PushToken != "") || (req.PushEnvironment != nil && *req.PushEnvironment != "") {
		oh.AckReason("VALIDATION_FAILED", reasonPushTokenRetired, false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Right after auth. The device id is the request's key; scoped
	// by the caller, an install shared by two accounts never answers one
	// account's registration with the other's record. A check that could not
	// be made is said, never taken for "not registered".
	//
	// The digest is the registration's identity — the device, its account and
	// platform — and not the rest of the body: the client calls this directly
	// (useDeviceRegistration, not the outbox) and stamps registered_at afresh
	// on every send, so a retry after a dropped answer, or the next launch,
	// is the same registration and is answered as done; a body digested whole
	// would refuse each of them CONFLICT. What a device first registered with
	// is what its row keeps, as it always was.
	w, done := oh.BeginWrite("device.register", caller, req.DeviceID, registration{
		DeviceID: req.DeviceID, UserID: req.UserID, Platform: req.Platform,
	})
	if done {
		return
	}

	// One commit: the registration and its record land together or
	// not at all, so a retry of an older registration can never take the
	// (user, platform) row back from a device registered since. A registration
	// announces nothing: no home topic, no seq, no event. The upsert is on
	// (user, platform), the row's identity by design (one device a platform);
	// the device id itself is the table's key, so an id another account's row
	// holds fails the commit at the change, and Commit refuses it CONFLICT
	// taken — never moved onto this account.
	w.Commit(oh.Write{
		Change: []oh.DBOp{oh.Exec(
			`INSERT INTO user_devices
			   (device_id, user_id, platform,
			    fingerprint, device_info, registered_at, last_seen_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(user_id, platform) DO UPDATE SET
			   device_id = excluded.device_id,
			   fingerprint = excluded.fingerprint,
			   device_info = excluded.device_info,
			   last_seen_at = excluded.last_seen_at`,
			req.DeviceID, req.UserID, req.Platform,
			nullIfEmpty(req.Fingerprint), nullIfEmpty(req.DeviceInfo),
			req.RegisteredAt, req.RegisteredAt,
		)},
	}, oh.Done(map[string]interface{}{"device_id": req.DeviceID}), oh.Unguarded())
}

// registration is what makes two sends one registration: the fields its
// record's digest is taken over.
type registration struct {
	DeviceID string `json:"device_id"`
	UserID   string `json:"user_id"`
	Platform string `json:"platform"`
}

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}
