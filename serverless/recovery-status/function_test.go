//go:build !wasip1

// A recovery recovery.complete closed as stale is reported as over, and as
// stale.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func script(cancelledBy interface{}) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"roster_version": 2, "device_id": "ios-new", "pending_hash": "h", "execute_after_ms": 1,
		"cancelled_at_ms": 5, "cancelled_by": cancelledBy, "completed_at_ms": nil,
	}})}
}

func TestStatus_reportsARecoveryClosedAsStale(t *testing.T) {
	script("stale")
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"cancelled":true`) || !strings.Contains(out, `"stale":true`) {
		t.Fatalf("want cancelled and stale, got %s", out)
	}
}

func TestStatus_aCancelByADeviceIsNotStale(t *testing.T) {
	script("ios-phone")
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"cancelled":true`) || !strings.Contains(out, `"stale":false`) {
		t.Fatalf("want cancelled, not stale, got %s", out)
	}
}

func scriptCompleted(sessionDevice string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"roster_version": 2, "device_id": "ios-new", "pending_hash": "h", "execute_after_ms": 1,
		"cancelled_at_ms": nil, "cancelled_by": nil, "completed_at_ms": 7,
		"session_subject": "wallet-1", "session_device_id": sessionDevice, "session_device_pending": 1,
	}})}
}

// The recovering device is told "completed" once the gateway has
// admitted ITS session, so the refresh it makes next is a full one.
func TestStatus_aCompletedRecoveryIsReportedToItsOwnSessionOnceTheGatewayAdmittedIt(t *testing.T) {
	scriptCompleted(oh.TestSessionDeviceID)

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"completed":true`) || !strings.Contains(out, `"gateway_approved":true`) ||
		len(oh.Host.DeviceAdmissions) != 1 || oh.Host.DeviceAdmissions[0].Device != oh.TestSessionDeviceID {
		t.Fatalf("want completed and admitted; got %s / %v", out, oh.Host.DeviceAdmissions)
	}

	scriptCompleted(oh.TestSessionDeviceID)
	oh.Host.RejectDeviceAdmissions = true
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, "gateway_admission_refused") ||
		strings.Contains(out, `"completed":true`) {
		t.Fatalf("a refusing gateway is a retryable refusal, not a completion; got %s", out)
	}
}

// The account's other devices read this status to decide whether to cancel:
// they are told it and admitted to nothing, and neither is a pending recovery.
func TestStatus_anotherSessionIsToldTheStatusAndAdmittedToNothing(t *testing.T) {
	scriptCompleted("did-someone-else")
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"completed":true`) || !strings.Contains(out, `"gateway_approved":false`) ||
		len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("want the status and no admission; got %s / %v", out, oh.Host.DeviceAdmissions)
	}
	script("stale")
	oh.RunMain(t, main, `{}`)
	if len(oh.Host.DeviceAdmissions) != 0 {
		t.Fatalf("a recovery that is not completed admits nothing; got %v", oh.Host.DeviceAdmissions)
	}
}
