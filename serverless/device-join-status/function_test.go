//go:build !wasip1

// "Still waiting" and "must ask again" are two answers.
package main

import (
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

func script(expires int64, nonceD interface{}) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"device_id": "ios-new", "status": "pending", "nonce_a": "YQ==", "nonce_d": nonceD, "expires_at_ms": expires,
	}})}
}

func TestStatus_reportsAPendingRequestPastItsWindowAsExpired(t *testing.T) {
	script(time.Now().UnixMilli()-1, nil)
	out := oh.RunMain(t, main, `{"device_id":"ios-new"}`)
	if !strings.Contains(out, `"status":"expired"`) || !strings.Contains(out, `"revealed":false`) {
		t.Fatalf("want expired, got %s", out)
	}
	script(time.Now().UnixMilli()+60000, "Yg==")
	out = oh.RunMain(t, main, `{"device_id":"ios-new"}`)
	if !strings.Contains(out, `"status":"pending"`) || !strings.Contains(out, `"nonce_a":"YQ=="`) || !strings.Contains(out, `"revealed":true`) {
		t.Fatalf("want pending with the approver's nonce, got %s", out)
	}
}

func TestStatus_noRequestIsNotFound(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{})}
	if out := oh.RunMain(t, main, `{"device_id":"ios-new"}`); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

// approvedRow is the request as device-approve leaves it, with the gateway
// session the new phone asked through.
func approvedRow(sessionDevice string, pending int) map[string]interface{} {
	return map[string]interface{}{
		"device_id": "ios-new", "status": "approved", "nonce_a": "YQ==", "nonce_d": "Yg==",
		"expires_at_ms":   time.Now().UnixMilli() + 60000,
		"session_subject": "wallet-1", "session_device_id": sessionDevice, "session_device_pending": pending,
	}
}

func scriptApproved(sessionDevice string, pending int) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{approvedRow(sessionDevice, pending)})}
}

// The new phone is told it is approved only once the gateway has admitted ITS
// session: the poll admits the session on record when that is the session
// asking, so an answer of "approved" is never ahead of the gateway.
func TestStatus_anApprovedAnswerIsGivenOnceTheGatewayHasAdmittedTheCallersSession(t *testing.T) {
	scriptApproved(oh.TestSessionDeviceID, 1)
	oh.Host.CallerDeviceState = oh.SessionDevicePending

	out := oh.RunMain(t, main, `{"device_id":"ios-new"}`)

	if !strings.Contains(out, `"status":"approved"`) || !strings.Contains(out, `"gateway_approved":true`) {
		t.Fatalf("want approved, admitted at the gateway; got %s", out)
	}
	if len(oh.Host.DeviceAdmissions) != 1 || oh.Host.DeviceAdmissions[0].Device != oh.TestSessionDeviceID {
		t.Fatalf("the caller's recorded session is admitted; got %v", oh.Host.DeviceAdmissions)
	}
}

func TestStatus_anApprovedAnswerIsNotGivenWhileTheGatewayRefuses(t *testing.T) {
	scriptApproved(oh.TestSessionDeviceID, 1)
	oh.Host.RejectDeviceAdmissions = true

	out := oh.RunMain(t, main, `{"device_id":"ios-new"}`)

	if !strings.Contains(out, "gateway_admission_refused") || strings.Contains(out, `"status":"approved"`) {
		t.Fatalf("want a retryable refusal, not an approval; got %s", out)
	}
}

// The request's device id is the client's to state; the session is not. A poll
// from a session other than the one on record is told the status and admitted
// to nothing — it cannot borrow another device's approval.
func TestStatus_aPollFromAnotherSessionIsAdmittedToNothing(t *testing.T) {
	scriptApproved("did-someone-else", 1)

	out := oh.RunMain(t, main, `{"device_id":"ios-new"}`)

	if !strings.Contains(out, `"status":"approved"`) || !strings.Contains(out, `"gateway_approved":false`) ||
		len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want the status and no admission; got %s / %v", out, oh.Host.DeviceAdmissions)
	}
}

// Only an approved request admits anything: a pending or denied one never does.
func TestStatus_aRequestThatIsNotApprovedAdmitsNothing(t *testing.T) {
	for _, status := range []string{"pending", "denied", "expired"} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
		row := approvedRow(oh.TestSessionDeviceID, 1)
		row["status"] = status
		oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{row})}
		oh.RunMain(t, main, `{"device_id":"ios-new"}`)
		if len(oh.Host.DeviceAdmissions) != 0 {
			t.Fatalf("%s: nothing is admitted; got %v", status, oh.Host.DeviceAdmissions)
		}
	}
}

// A request its device withdrew by starting a recovery is its own
// answer — not "expired" (the phone would ask again, reopening the way in the
// recovery closed) and not "pending" (it is not waiting for an approver).
func TestStatus_aWithdrawnRequestIsReportedByName(t *testing.T) {
	for name, expires := range map[string]int64{
		"inside its window": time.Now().UnixMilli() + 60000,
		"past its window":   time.Now().UnixMilli() - 60000,
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
		oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
			"device_id": "ios-new", "status": "withdrawn", "nonce_a": nil, "nonce_d": nil, "expires_at_ms": expires,
		}})}

		out := oh.RunMain(t, main, `{"device_id":"ios-new"}`)

		if !strings.Contains(out, `"status":"withdrawn"`) || len(oh.Host.DeviceAdmissions) != 0 {
			t.Fatalf("%s: want withdrawn and no admission, got %s", name, out)
		}
	}
}
