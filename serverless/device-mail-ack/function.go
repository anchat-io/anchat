// device-mail-ack — handler for `device-mail.ack`. A device saying it took
// these envelopes; they are deleted (migration 0113).
//
// Only the caller's own device's mail goes: the delete is scoped to the
// caller's account and the device it names, so a device can only ever clear
// its own mailbox. Acking an id already gone changes nothing.
//
//	Request:  { device_id, mail_ids: [≤100] }
//	Response: { deleted }
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const maxIDs = 100

type request struct {
	DeviceID string   `json:"device_id"`
	MailIDs  []string `json:"mail_ids"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || len(req.MailIDs) == 0 {
		oh.AckError("VALIDATION_FAILED", "device_id and mail_ids required", false)
		return
	}
	if len(req.MailIDs) > maxIDs {
		oh.AckError("VALIDATION_FAILED", "too many mail ids", false)
		return
	}
	for _, id := range req.MailIDs {
		if id == "" {
			oh.AckError("VALIDATION_FAILED", "empty mail id", false)
			return
		}
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	ids, _ := json.Marshal(req.MailIDs)
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM device_mail
		          WHERE recipient_user_id = ? AND recipient_device_id = ?
		            AND mail_id IN (SELECT value FROM json_each(?))`,
			caller, req.DeviceID, string(ids)),
	})
	if err != nil {
		oh.AckDBError("could not delete the mail", err)
		return
	}
	var deleted int64
	if len(res.Results) == 1 {
		deleted = res.Results[0].RowsAffected
	}
	oh.AckOk(map[string]interface{}{"deleted": deleted})
}
