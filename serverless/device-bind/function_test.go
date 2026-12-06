//go:build !wasip1

// device-bind binds the caller's session to one of the account's own devices,
// on that device's signature over the session — the binding every call naming
// the device is then held to (oramahost/devicesession.go).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`

var devicePub, deviceKey, _ = ed25519.GenerateKey(rand.Reader)
var otherPub, otherKey, _ = ed25519.GenerateKey(rand.Reader)

var listed = oh.BatchOf(
	[]map[string]interface{}{{"device_id": "ios-carol", "lapsed": 0}}, []map[string]interface{}{},
	[]map[string]interface{}{}, []map[string]interface{}{},
)
var revoked = oh.BatchOf(
	[]map[string]interface{}{}, []map[string]interface{}{{"device_id": "ios-carol"}},
	[]map[string]interface{}{}, []map[string]interface{}{},
)

// committed is the bind's commit: both writes, then the read-back of what it
// left — the device bound to `bound` ("" for no row: removed meanwhile).
// A read-back naming another session is a later bind of the device through
// its other session.
func committed(bound string) string {
	rows := `[]`
	if bound != "" {
		rows = `[{"session_device_id":"` + bound + `"}]`
	}
	return `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1},` +
		`{"kind":"exec","rows_affected":1},{"kind":"query","rows":` + rows + `}]}`
}

func credential(pub ed25519.PublicKey) string {
	return `[{"ed25519_pub":"` + base64.StdEncoding.EncodeToString(pub) + `"}]`
}

// The hardware keys of the sessions the tests call through, by name: each
// session's `did` is its key's real thumbprint (migration 0163).
var sessions = map[string]oh.FakeSessionKey{
	"did-1": oh.NewFakeSessionKey(1), "did-2": oh.NewFakeSessionKey(2),
	"did-old": oh.NewFakeSessionKey(3), "did-new": oh.NewFakeSessionKey(4),
}

// did is the `did` of the named session ("" for none).
func did(name string) string {
	if name == "" {
		return ""
	}
	return sessions[name].Did
}

// binding is carol's ios-carol, through the session `through`, signed by key —
// and by the hardware key of the session `signedFor` — over that session.
func binding(through, signedFor string, key ed25519.PrivateKey, standing string) string {
	return bindingBy(through, signedFor, key, sessions[signedFor], standing)
}

// bindingBy is binding with the session key's signature made by `sessionKey`.
func bindingBy(through, signedFor string, key ed25519.PrivateKey, sessionKey oh.FakeSessionKey, standing string) string {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.CallerDeviceID = did(through)
	oh.Host.QueryResults = []string{finished, credential(devicePub)}
	oh.Host.BatchResults = []string{standing}
	oh.Host.TxResults = []string{committed(did(through))}
	message := oh.DeviceSessionMessage("carol", "ios-carol", did(signedFor))
	sig := ed25519.Sign(key, message)
	return `{"device_id":"ios-carol","session_device_id":"` + did(signedFor) + `","signature":"` +
		base64.StdEncoding.EncodeToString(sig) + `","session_key_sig":"` + sessionKey.SignRaw(message) +
		`","session_key_jwk":` + strconvQuote(sessionKey.Jwk) + `}`
}

func strconvQuote(s string) string { return strconv.Quote(s) }

func TestBind_theDevicesSignatureOverTheSession_bindsIt_movingTheSessionFromAnyOtherDevice(t *testing.T) {
	out := oh.RunMain(t, main, binding("did-1", "did-1", deviceKey, listed))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"session_device_id":"`+did("did-1")+`"`) {
		t.Fatalf("want bound, got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM device_session_bindings", "INSERT INTO device_session_bindings")
	message := oh.DeviceSessionMessage("carol", "ios-carol", did("did-1"))
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(deviceKey, message))
	keySig, jwk := sessions["did-1"].SignRaw(message), sessions["did-1"].Jwk
	// MUTATION: the session bound as the request names it — the request
	// carries no session; it is the gateway's.
	// MUTATION: the signature not kept — the pairing is the server's word
	// once the device is removed, and a hostile server names a healthy
	// phone's session under it.
	// MUTATION: the session key's proof not kept — the device ending the
	// session later has only the device's word that the session is its own.
	if got := oh.ArgsOf(ops, "INSERT INTO device_session_bindings"); got != "[[carol ios-carol "+did("did-1")+" "+sig+" "+keySig+" "+jwk+" carol ios-carol carol ios-carol]]" {
		t.Fatalf("the caller's own session, for the device it proved, with its proof: %s", got)
	}
	// MUTATION: the proof not replaced with the session — a binding moved to a
	// new hardware key keeps a signature over the old one, which no longer
	// proves the session on file.
	if sql := oh.SQLOf(ops, "INSERT INTO device_session_bindings"); !strings.Contains(sql, "binding_sig = excluded.binding_sig") {
		t.Fatalf("a new session replaces the proof with it: %s", sql)
	}
	// MUTATION: only a new session updates the row — one bound without a
	// proof (by the device-bind deployed before migration 0157's) keeps none
	// for good, and its end can never be proved.
	if sql := oh.SQLOf(ops, "INSERT INTO device_session_bindings"); !strings.Contains(sql, "OR device_session_bindings.binding_sig <> excluded.binding_sig") {
		t.Fatalf("the same session with another proof takes the one verified: %s", sql)
	}
	// MUTATION: the moved-from device's kept keys left — a removed device's
	// keys outlive the one session they were kept to prove.
	if got := oh.ArgsOf(ops, "DELETE FROM revoked_device_keys"); got != "[[carol carol "+did("did-1")+" ios-carol carol ios-carol carol ios-carol]]" {
		t.Fatalf("the keys kept for the device the session moves from go with it: %s", got)
	}
	// MUTATION: no move — a session left bound to the account's old device
	// as well, two devices answering for one hardware key.
	if got := oh.ArgsOf(ops, "DELETE FROM device_session_bindings"); got != "[[carol "+did("did-1")+" ios-carol carol ios-carol carol ios-carol]]" {
		t.Fatalf("one device per session: %s", got)
	}
}

func TestBind_aSignatureByAnotherKey_orOverAnotherSession_bindsNothing(t *testing.T) {
	for name, script := range map[string]func() string{
		// A removed device holds no other device's key.
		"another key": func() string { return binding("did-1", "did-1", otherKey, listed) },
		// MUTATION: the session not in what is signed — a signature lifted off
		// one session binds any other (its request naming this session).
		"another session": func() string {
			body := binding("did-2", "did-1", deviceKey, listed)
			return strings.Replace(body, `"session_device_id":"`+did("did-1")+`"`, `"session_device_id":"`+did("did-2")+`"`, 1)
		},
	} {
		out := oh.RunMain(t, main, script())
		if !strings.Contains(out, `"DEVICE_SIGNATURE_INVALID"`) || len(oh.Host.TxOps) != 1 { // the standing batch only
			t.Fatalf("%s: want DEVICE_SIGNATURE_INVALID and nothing written, got %s", name, out)
		}
	}
	_ = otherPub
}

func TestBind_theDevicesOwnKeyOverASessionItDoesNotHold_bindsNothing(t *testing.T) {
	// The scripted attacker holds a removed device's Ed25519 key (here: the
	// device's key, which signs whatever it is handed) and calls through the
	// victim's session id in the request — but holds no hardware key of it.
	// MUTATION: the session key's signature not checked — the device's word
	// alone binds any session, and the account later ends that session and
	// signs its erasure.
	for name, body := range map[string]func() string{
		"its own hardware key over the session": func() string {
			return bindingBy("did-1", "did-1", deviceKey, sessions["did-2"], listed)
		},
		"no session key signature": func() string {
			return strings.Replace(binding("did-1", "did-1", deviceKey, listed),
				`"session_key_sig":"`, `"session_key_sig":"x`, 1)
		},
	} {
		out := oh.RunMain(t, main, body())
		if !strings.Contains(out, `"DEVICE_SIGNATURE_INVALID"`) || len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: want DEVICE_SIGNATURE_INVALID and nothing written, got %s", name, out)
		}
	}
	// MUTATION: the proof optional — a request without it binds on the
	// device's word, as before migration 0163.
	body := binding("did-1", "did-1", deviceKey, listed)
	for _, field := range []string{"session_key_sig", "session_key_jwk"} {
		var m map[string]interface{}
		_ = json.Unmarshal([]byte(body), &m)
		delete(m, field)
		without, _ := json.Marshal(m)
		if out := oh.RunMain(t, main, string(without)); !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("without %s: want VALIDATION_FAILED, got %s", field, out)
		}
	}
}

func TestBind_aSessionBoundToNoDevice_canBeNoDevices(t *testing.T) {
	out := oh.RunMain(t, main, binding("", "did-1", deviceKey, listed))
	if !strings.Contains(out, `"DEVICE_SESSION_REQUIRED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want DEVICE_SESSION_REQUIRED, got %s", out)
	}
}

func TestBind_aDeviceTheRosterDoesNotList_bindsNothing(t *testing.T) {
	out := oh.RunMain(t, main, binding("did-1", "did-1", deviceKey, revoked))
	// MUTATION: no standing check — a removed device, its key still on file
	// until the purge, binds a session again.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
}

func TestBind_aCredentialGoneSinceTheStanding_isARemoval(t *testing.T) {
	body := binding("did-1", "did-1", deviceKey, listed)
	oh.Host.QueryResults = []string{finished, `[]`}
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
}

func TestBind_theKeyIsTheStoredCredentials_neverTheRequests(t *testing.T) {
	body := binding("did-1", "did-1", otherKey, listed)
	// The request cannot name a key: only the signature. A forger signing with
	// its own key is refused against the one on file.
	if strings.Contains(body, "pub") {
		t.Fatalf("the request carries no key: %s", body)
	}
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"DEVICE_SIGNATURE_INVALID"`) {
		t.Fatalf("want DEVICE_SIGNATURE_INVALID, got %s", out)
	}
}

func TestBind_aDeviceRemovedBetweenItsStandingAndTheWrite_bindsNothing(t *testing.T) {
	body := binding("did-1", "did-1", deviceKey, listed)
	// The removal committed after the standing was read: the guarded writes
	// changed nothing, and the read-back finds no binding of this session.
	oh.Host.TxResults = []string{committed("")}
	out := oh.RunMain(t, main, body)
	// MUTATION: the answer taken from the standing read — "bound", and the
	// removed device's session moved off its binding, never to be ended.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM device_session_bindings", "INSERT INTO device_session_bindings")
	for _, frag := range []string{"DELETE FROM revoked_device_keys", "DELETE FROM device_session_bindings", "INSERT INTO device_session_bindings"} {
		// MUTATION: an unguarded write — a removal landing between the read
		// and the write is undone by it.
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "NOT EXISTS (SELECT 1 FROM revoked_devices") ||
			!strings.Contains(sql, "EXISTS (SELECT 1 FROM device_credentials") {
			t.Fatalf("%s is guarded on the device still listed: %s", frag, sql)
		}
	}
}

func TestBind_signedOverAnotherSessionThanTheCallsOwn_isAskedAgain_notABadSignature(t *testing.T) {
	// The device's token moved to a new hardware key before the socket took it.
	out := oh.RunMain(t, main, binding("did-old", "did-new", deviceKey, listed))
	// MUTATION: verified as is — DEVICE_SIGNATURE_INVALID, final, and logged
	// as this app's bug for a race of two tokens.
	if !strings.Contains(out, `"DEVICE_SESSION_CHANGED"`) || !strings.Contains(out, `"retryable":true`) ||
		len(oh.Host.TxOps) != 0 {
		t.Fatalf("want a retryable DEVICE_SESSION_CHANGED and nothing read or written, got %s", out)
	}
}

func TestBind_aLaterBindThroughTheDevicesOtherSession_isAMismatch_notARemoval(t *testing.T) {
	body := binding("did-1", "did-1", deviceKey, listed)
	oh.Host.TxResults = []string{committed(did("did-2"))}
	// MUTATION: answered DEVICE_REVOKED — a device that stands is told it was
	// removed, for a race of its own two sessions.
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"DEVICE_SESSION_MISMATCH"`) {
		t.Fatalf("want DEVICE_SESSION_MISMATCH, got %s", out)
	}
}
