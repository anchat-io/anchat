//go:build !wasip1

// device.bind's commit as shared vectors (tests/vectors/device-bind-ops.json),
// RUN against a real SQLite by tests/specs/device-session-proof-sql.test.ts
// with the revocation's purge, device.sessions-owed and device.session-ended:
// a binding keeps the device's signature, and a session moved to another
// device takes the keys a removal kept for the one it leaves. The keys are fixed seeds, so the signatures are the same on every
// run. Regenerate after a deliberate change:
// WRITE_DEVICE_BIND_VECTORS=1 go test -count=1 -run TestDeviceBind_vectors .
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The sessions of the vectors: hardware keys from fixed seeds, whose `did`
// is each key's real RFC 7638 thumbprint (tests/helpers/sessionKey.ts derives
// the same three from the same seeds).
var (
	vectorSessionP  = oh.NewFakeSessionKey('P')
	vectorSessionI  = oh.NewFakeSessionKey('I')
	vectorSessionP2 = oh.NewFakeSessionKey('Q')
	vectorDidP      = vectorSessionP.Did
	vectorDidI      = vectorSessionI.Did
	vectorDidP2     = vectorSessionP2.Did
)

// vectorKey is a device key of the vectors: its seed is 32 bytes of `b`.
func vectorKey(b byte) ed25519.PrivateKey {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = b
	}
	return ed25519.NewKeyFromSeed(seed)
}

func TestDeviceBind_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct {
		name, device, did string
		key               ed25519.PrivateKey
		session           oh.FakeSessionKey
	}{
		{"pixel-carol binds did-p", "pixel-carol", vectorDidP, vectorKey(1), vectorSessionP},
		{"ios-carol binds did-i", "ios-carol", vectorDidI, vectorKey(2), vectorSessionI},
		{"ios-carol binds did-p", "ios-carol", vectorDidP, vectorKey(2), vectorSessionP},
		{"pixel-carol binds did-p2", "pixel-carol", vectorDidP2, vectorKey(1), vectorSessionP2},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-carol"
		oh.Host.CallerDeviceID = c.did
		pub := c.key.Public().(ed25519.PublicKey)
		oh.Host.QueryResults = []string{finished, credential(pub)}
		oh.Host.BatchResults = []string{listed}
		oh.Host.TxResults = []string{committed(c.did)}
		message := oh.DeviceSessionMessage("carol", c.device, c.did)
		sig := ed25519.Sign(c.key, message)
		out := oh.RunMain(t, main, `{"device_id":"`+c.device+`","session_device_id":"`+c.did+
			`","signature":"`+base64.StdEncoding.EncodeToString(sig)+`","session_key_sig":"`+
			c.session.SignRaw(message)+`","session_key_jwk":`+strconv.Quote(c.session.Jwk)+`}`)
		if len(oh.Host.TxOps) != 2 {
			t.Fatalf("%s: the standing read and one commit, got %d (%s)", c.name, len(oh.Host.TxOps), out)
		}
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[1]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "device-bind-ops.json")
	if os.Getenv("WRITE_DEVICE_BIND_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("device.bind's statements changed: run tests/specs/device-session-proof-sql against the new ones — " +
			"WRITE_DEVICE_BIND_VECTORS=1 go test -count=1 -run TestDeviceBind_vectors .")
	}
}
