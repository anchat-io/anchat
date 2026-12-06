package oramahost

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
)

// THE MAILBOX OF A DEVICE.
//
// One mailbox per (account, device): the device a session is bound to
// (device_session_bindings), never the gateway's own `did`, which changes with
// a new hardware key while the AnChat device stays the same. So a device's
// mailbox outlives a rebind and goes with the device's removal
// (MailboxDevicePurgeOps, beside RevokePurgeOps).
//
// LOGGING. The delivery plane's functions log a failure by function and step
// only: no mailbox id, door id, capability id, deposit id, token or device id
// ever reaches a log line, because two of them side by side would link a pair.

// IsHex32 reports whether s is 32 lowercase hexadecimal characters: the form
// of every id of the delivery plane (mailbox, door, deposit, capability).
func IsHex32(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// NewHex32 draws a random id of the delivery plane: 16 random bytes as hex,
// derived from nothing (an id computed from an account or a device would let
// whoever holds one map it to the other). false: the system's randomness
// failed, which no caller may paper over with a weaker id.
func NewHex32() (string, bool) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", false
	}
	return hex.EncodeToString(b[:]), true
}

// NowMinute is the host's clock as a unix minute: the bucket every time of
// the delivery plane is kept at rest in.
func NowMinute() int64 { return NowMillis() / 60000 }

// RequireOwnDevice is the AnChat device the caller's session is bound to. On
// failure it has answered — DEVICE_SESSION_REQUIRED (a session bound to no
// device has no mailbox and issues no door), STORAGE_ERROR (the read failed,
// retryable) — and the caller returns.
func RequireOwnDevice(caller string) (string, bool) {
	deviceID, ok := SessionDeviceOf(caller, "")
	if !ok {
		AckError("STORAGE_ERROR", "device lookup failed", true)
		return "", false
	}
	if deviceID == "" {
		AckError("DEVICE_SESSION_REQUIRED", DeviceSessionRequiredMessage, false)
		return "", false
	}
	return deviceID, true
}

// RequireOwnActiveDevice is RequireOwnDevice for a device that must stand:
// registered and bound to this session (RequireActiveDevice answers every
// other standing by its own name).
func RequireOwnActiveDevice(caller string) (string, bool) {
	deviceID, ok := RequireOwnDevice(caller)
	if !ok {
		return "", false
	}
	if !RequireActiveDevice(caller, deviceID) {
		return "", false
	}
	return deviceID, true
}

// OwnMailboxSQL reads the mailbox of one device of one account.
const OwnMailboxSQL = `SELECT mailbox_id FROM mailboxes WHERE user_id = ? AND device_id = ?`

// RequireOwnMailbox is the mailbox of the device the caller's session is bound
// to. On failure it has answered — the device's own refusals
// (RequireOwnDevice), MAILBOX_NOT_REGISTERED (the device registers first,
// `mailbox.register`; final until it has), STORAGE_ERROR — and the caller
// returns.
func RequireOwnMailbox(caller string) (string, bool) {
	deviceID, ok := RequireOwnDevice(caller)
	if !ok {
		return "", false
	}
	var rows []struct {
		MailboxID string `json:"mailbox_id"`
	}
	if err := DBQueryV2(OwnMailboxSQL, []interface{}{caller, deviceID}, &rows); err != nil {
		AckDBError("mailbox: step:own_mailbox", err)
		return "", false
	}
	if len(rows) == 0 {
		AckError("MAILBOX_NOT_REGISTERED", "this device has no mailbox yet", false)
		return "", false
	}
	if !IsHex32(rows[0].MailboxID) {
		LogError("mailbox: step:own_mailbox malformed row")
		AckError("SERVER_ERROR", "the mailbox row is malformed", false)
		return "", false
	}
	return rows[0].MailboxID, true
}

// DecodeRows decodes the rows a transaction's read returned into `out` (a
// pointer to a slice of a struct with json tags). false when they do not
// decode: a read the commit made and the caller cannot read is a failure, said
// by the caller, never an empty answer.
func DecodeRows(r DBOpResult, out interface{}) bool {
	raw, err := json.Marshal(r.Rows)
	if err != nil {
		return false
	}
	if len(r.Rows) == 0 {
		raw = []byte("[]")
	}
	return json.Unmarshal(raw, out) == nil
}
