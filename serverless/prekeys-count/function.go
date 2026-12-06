// prekeys-count — handler for `prekeys.count`.
//
// A device asks this how many unused one-time prekeys the SERVER still holds
// for it per pool, and tops the pool up from THAT figure (msg 100/20,
// call 30/10). It is the only count that can decide, because the server spends
// a key at the FETCH, not at the handshake: a fetch that no first
// message follows spends a key the device never hears of, so the private halves
// it still holds say nothing about what peers can be served. The client asks at
// launch, at every connect, when the app comes to the foreground and when a
// handshake used a key up.
//
// SELF ONLY. A device may count its OWN pools and nobody else's. The depth of
// a pool is exactly the signal an attacker draining it wants: it turns
// blind exhaustion into a measurable operation, telling them when the victim
// has been pushed onto the SPK-only path. Reading the count is not
// dangerous — knowing it precisely, about someone else, is.
//
// The count is approximate by the time the caller acts on it, and that is
// fine: replenishment is idempotent (`INSERT OR IGNORE`, see prekeys-publish)
// and the pool ceiling absorbs an overlap. Nothing here needs to be exact,
// which is why this reads at default consistency rather than paying for a
// leader round-trip on a polling endpoint.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID string `json:"device_id"`
}

type poolRow struct {
	Pool string `json:"pool"`
	N    int    `json:"n"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "device_id is required", false)
		return
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	var rows []poolRow
	if !oh.DBQueryInto(
		`SELECT pool, COUNT(*) AS n
		   FROM user_one_time_prekeys
		  WHERE user_id = ? AND device_id = ? AND used = 0
		  GROUP BY pool`,
		[]interface{}{caller, req.DeviceID},
		&rows,
	) {
		oh.AckError("STORAGE_ERROR", "prekey count failed", true)
		return
	}

	msg, call := poolCounts(rows)

	oh.AckOk(map[string]interface{}{
		"device_id": req.DeviceID,
		"msg":       msg,
		"call":      call,
	})
}

// poolCounts reports both pools always, including zero. A pool missing from the
// response because it has no rows reads as "no information" at the client, and
// the replenishment decision would skip it — which is precisely the pool that
// most needs refilling. (Zero here is a fact: no unused row. A client that
// could not ask holds null, never 0.) A row for a pool nobody defined is not
// reported.
func poolCounts(rows []poolRow) (msg, call int) {
	for _, r := range rows {
		switch r.Pool {
		case "msg":
			msg = r.N
		case "call":
			call = r.N
		}
	}
	return msg, call
}
