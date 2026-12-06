// recovery-status — handler for `recovery.status`.
//
// The account's recovery, if one exists: which device, which roster, when it
// may complete, and whether it was cancelled or completed. Read by the
// recovering device (waiting out its 24 hours) and by the account's other
// devices (deciding whether to cancel). "Cancelled" and "completed" are
// reported as themselves — a recovery that is over is not "none" — and a
// recovery closed as stale is reported cancelled AND stale.
//
// "COMPLETED" IS REPORTED TO THE RECOVERING SESSION ONLY ONCE THE GATEWAY HAS
// ADMITTED IT. The recovering device learns it is in from this
// answer and refreshes its session next; recovery.complete stores the roster
// and then admits the session (`approve_device`), and a poll between the two
// would see "completed" while the session was still restricted. So when the
// completed recovery is the one this very session started, the poll asks the
// gateway itself (idempotent: it is also what heals a completion whose own call
// failed). Every other reader — the account's devices deciding whether to
// cancel — is told the status and admitted to nothing.
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	p, err := oh.LoadPendingRecovery(caller)
	if err != nil {
		oh.AckDBError("recovery.status: lookup failed", err)
		return
	}
	if p == nil {
		oh.AckOk(map[string]interface{}{"pending": nil})
		return
	}
	admitted := false
	if p.CompletedAtMs != nil && p.GatewaySession().IsCaller() {
		session := p.GatewaySession()
		if !session.Admit() {
			oh.AckGatewayAdmissionRefused()
			return
		}
		admitted = session.Pending
	}
	oh.AckOk(map[string]interface{}{"pending": map[string]interface{}{
		"device_id":        p.DeviceID,
		"roster_version":   p.RosterVersion,
		"pending_hash":     p.PendingHash,
		"execute_after_ms": p.ExecuteAfterMs,
		"cancelled":        p.CancelledAtMs != nil,
		"completed":        p.CompletedAtMs != nil,
		// Closed by recovery.complete because its roster no longer extends
		// the chain. Also `cancelled`: it is over,
		// and a new recovery.start replaces it.
		"stale": p.Stale(),
		// Whether THIS poll admitted its session at the gateway.
		"gateway_approved": admitted,
	}})
}
