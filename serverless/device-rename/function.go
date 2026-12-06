// device-rename — handler for `device.rename`.
//
// Sets the label a device carries in its OWNER'S device list. Nothing else.
//
// WHY THIS IS NOT PART OF `roster.publish`
//
// The name is deliberately outside the signed credential: it is a mutable
// convenience, and a structure whose entire value is that it does not change
// is the wrong place to keep one. But `roster.publish` can only change a
// credential by RENEWING it — same keys, new validity window, fresh signature.
// Routing a label edit through that path would mean re-signing a credential
// and extending its lifetime as a side effect of fixing a typo, which is a
// security-relevant act performed for a cosmetic reason.
//
// So a name is set here, on its own, and the credential is left alone.
//
// It also gives the name a way to be set AFTER provisioning, which the publish
// path structurally cannot. A device publishes its credential exactly once, at
// provisioning; every device that existed before this column did — and every
// device whose model string later changes — would otherwise carry whatever
// label it happened to have at install time, forever. A name that can only be
// set once is a name that can never be corrected.
//
// THE ACCOUNT CAN ONLY RENAME ITS OWN DEVICES. The row is matched on the JWT
// subject as well as the device id, so there is no request shape that reaches
// another account's credential. That is the whole authorisation story: naming
// is not delegable, and nothing about it is worth signing.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID   string `json:"device_id"`
	DeviceName string `json:"device_name"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.DeviceName == "" {
		oh.AckError("VALIDATION_FAILED", "device_id and device_name are required", false)
		return
	}
	// A label, not a document. Bounded so a device cannot write an essay into
	// the account's device list.
	if len(req.DeviceName) > 64 {
		oh.AckError("VALIDATION_FAILED", "device_name must be 64 characters or fewer", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Matching on caller AND device_id is the authorisation. An UPDATE that
	// names no row is not an error worth failing on — the device may have been
	// revoked between the client deciding to send this and it arriving, and a
	// name for a device that is gone is nothing to report.
	if _, err := oh.DBExecuteV2(
		`UPDATE device_credentials SET device_name = ?
		  WHERE user_id = ? AND device_id = ?`,
		[]interface{}{req.DeviceName, caller, req.DeviceID},
	); err != nil {
		oh.AckDBError("rename failed", err)
		return
	}

	oh.AckOk(map[string]interface{}{"device_id": req.DeviceID})
}
