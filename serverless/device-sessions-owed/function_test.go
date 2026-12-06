//go:build !wasip1

// device-sessions-owed answers the sessions of this account's removed devices
// that the gateway still honours, to a device of the account that stands.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`
const standing = `{"results":[{"rows":[{"device_id":"ios-carol","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`
const removed = `{"results":[{"rows":[]},{"rows":[{"device_id":"ios-carol"}]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`

func asking(standingBatch string, owed string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished, owed}
	oh.Host.BatchResults = []string{standingBatch}
}

// owedRow is a removed device's binding as the read returns it: its proof,
// and the keys its revocation kept (null when none were).
func owedRow(keys bool) string {
	k := `"suite":null,"ed25519_pub":null,"x25519_pub":null,"mlkem_pub":null`
	if keys {
		k = `"suite":1,"ed25519_pub":"ED","x25519_pub":"XX","mlkem_pub":"ML"`
	}
	return `[{"device_id":"pixel-gone","session_device_id":"did-gone","binding_sig":"SIG",` +
		`"session_key_sig":"KSIG","session_key_jwk":"JWK",` + k + `}]`
}

func TestOwed_namesEachRemovedDevicesSessionNotEndedYet_withWhatProvesItIsThatDevices(t *testing.T) {
	asking(standing, owedRow(true))
	out := oh.RunMain(t, main, `{"device_id":"ios-carol"}`)
	// MUTATION: the pairing alone — the device ending the session has only
	// the server's word that the session is the removed device's, and a
	// hostile server names a healthy phone's.
	// MUTATION: the session key's proof not served — the device's own key
	// signs a binding over any did, so the ender could only take its word
	// (migration 0163).
	if !strings.Contains(out, `"sessions":[{"binding_sig":"SIG","device_id":"pixel-gone",`+
		`"device_keys":{"ed25519_pub":"ED","mlkem_pub":"ML","suite":1,"x25519_pub":"XX"},"session_device_id":"did-gone",`+
		`"session_key_jwk":"JWK","session_key_sig":"KSIG"}]`) {
		t.Fatalf("want the session owed with its proof, got %s", out)
	}
	var q oh.SQLCall
	for _, c := range oh.Host.Queries {
		if strings.Contains(c.Query, "device_session_bindings") {
			q = c
		}
	}
	// MUTATION: no join on the revocation — a device that stands is offered
	// for its session to be ended, and the account signs itself out.
	// MUTATION: no session_ended_at — every session ended asked again for good.
	if !strings.Contains(q.Query, "JOIN revoked_devices") || !strings.Contains(q.Query, "session_ended_at IS NULL") ||
		!strings.Contains(q.Args, `"carol"`) {
		t.Fatalf("the account's removed devices, not ended yet: %+v", q)
	}
	// MUTATION: an inner join on the kept keys — a session whose keys were not
	// kept vanishes from the answer, read as nothing owed (two facts, one shape).
	if !strings.Contains(q.Query, "LEFT JOIN revoked_device_keys") || !strings.Contains(q.Query, "b.binding_sig") {
		t.Fatalf("each session with its proof, kept keys or none: %+v", q)
	}
}

func TestOwed_aSessionWhoseKeysWereNotKept_isServedWithNone_neverDropped(t *testing.T) {
	asking(standing, owedRow(false))
	out := oh.RunMain(t, main, `{"device_id":"ios-carol"}`)
	// MUTATION: keys of "" served — the device reads a malformed key, not the
	// fact that none was kept.
	if !strings.Contains(out, `"device_keys":null`) || !strings.Contains(out, `"session_device_id":"did-gone"`) {
		t.Fatalf("want the session with device_keys null, got %s", out)
	}
}

func TestOwed_nothingOwedIsAnEmptyList_andAFailedReadIsSaid(t *testing.T) {
	asking(standing, `[]`)
	if out := oh.RunMain(t, main, `{"device_id":"ios-carol"}`); !strings.Contains(out, `"sessions":[]`) {
		t.Fatalf("want an empty list, got %s", out)
	}
	asking(standing, "")
	// MUTATION: a failed read answered as nothing owed — a removed device's
	// session is never ended.
	if out := oh.RunMain(t, main, `{"device_id":"ios-carol"}`); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestOwed_aDeviceThatDoesNotStandIsToldSo(t *testing.T) {
	asking(removed, owedRow(true))
	// MUTATION: no device check — a removed phone learns which of the
	// account's sessions are being ended.
	if out := oh.RunMain(t, main, `{"device_id":"ios-carol"}`); !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
}
