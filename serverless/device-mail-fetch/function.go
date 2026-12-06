// device-mail-fetch — handler for `device-mail.fetch`. A device's own mail,
// oldest first (migration 0113).
//
// Fetched on the `device-mail.new` wake and on every connect: the wake is
// ephemeral, the mail is not. Only the caller's own device's mail, and only a
// device that stands — the envelopes are sealed to that device's sessions,
// and who has mail waiting for whom is worth denying anyone else on its own.
// Mail older than the 30-day keep is not served, whether or not the prune ran.
//
//	Request:  { device_id, limit? }
//	Response: { mail: [{mail_id, sender_user_id, sender_device_id, kind, envelope, created_at}], has_more }
package main

import oh "anchat/serverless/oramahost"

const (
	defaultLimit = 50
	maxLimit     = 100
)

type request struct {
	DeviceID string `json:"device_id"`
	Limit    int    `json:"limit"`
}

type mailRow struct {
	MailID         string `json:"mail_id"`
	SenderUserID   string `json:"sender_user_id"`
	SenderDeviceID string `json:"sender_device_id"`
	Kind           string `json:"kind"`
	Envelope       string `json:"envelope"`
	CreatedAt      int64  `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "device_id required", false)
		return
	}
	if req.Limit <= 0 {
		req.Limit = defaultLimit
	}
	if req.Limit > maxLimit {
		req.Limit = maxLimit
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}

	var rows []mailRow
	if !oh.DBQueryInto(
		`SELECT mail_id, sender_user_id, sender_device_id, kind, envelope, created_at
		   FROM device_mail
		  WHERE recipient_user_id = ? AND recipient_device_id = ?
		    AND created_at >= (unixepoch('now') * 1000 - 30 * 86400000)
		  ORDER BY created_at, mail_id
		  LIMIT ?`,
		[]interface{}{caller, req.DeviceID, req.Limit + 1}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the mail", true)
		return
	}
	hasMore := len(rows) > req.Limit
	if hasMore {
		rows = rows[:req.Limit]
	}
	if rows == nil {
		rows = []mailRow{}
	}
	oh.AckOk(map[string]interface{}{"mail": rows, "has_more": hasMore})
}
