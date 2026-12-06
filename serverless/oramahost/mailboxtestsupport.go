//go:build !wasip1

package oramahost

// Test support for the delivery plane's functions.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// OpsVectorEntry is one statement of a function's `-ops.json` vector: what
// tests/specs/delivery-plane-no-pair.test.ts reads to hold the statements to
// the invariant (no statement of the delivery plane reaches a relation table).
type OpsVectorEntry struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
	SQL  string `json:"sql"`
}

// CheckOpsVector holds `entries` to tests/vectors/<file>, or writes it when
// WRITE_DELIVERY_VECTORS=1 (after a change to a statement).
func CheckOpsVector(t *testing.T, file string, entries []OpsVectorEntry) {
	t.Helper()
	out, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", file)
	if os.Getenv("WRITE_DELIVERY_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatalf("a statement changed: WRITE_DELIVERY_VECTORS=1 go test -run _vector . (%s)", file)
	}
}

// CallerOfDevice scripts a finished caller `user-1` whose session is bound to
// the device `ios-a`, which stands (registered, bound to this session): the
// reads RequireFinishedCaller and RequireOwnActiveDevice make, in order.
func CallerOfDevice() {
	ResetHost()
	Host.CallerJWT = "wallet-1"
	Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	Host.BatchResults = []string{
		`{"results":[{"rows":[{"device_id":"ios-a"}]}]}`,
		`{"results":[{"rows":[{"device_id":"ios-a","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`,
	}
}

// CallerOfSessionDevice is CallerOfDevice without the standing read: for a
// function that finds the caller's device and asks nothing of its standing.
func CallerOfSessionDevice() {
	ResetHost()
	Host.CallerJWT = "wallet-1"
	Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"ios-a"}]}]}`}
}

// WroteNothing reports whether the function sent no statement that writes:
// its batches of reads aside, no transaction holds an exec.
func WroteNothing() bool {
	for _, raw := range Host.TxOps {
		var batch struct {
			Ops []DBOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			return false
		}
		for _, op := range batch.Ops {
			if op.Kind == DBOpExec {
				return false
			}
		}
	}
	return len(Host.Executes) == 0
}

// RevokedDeviceStanding is the standing read of `ios-a` as a removed device.
const RevokedDeviceStanding = `{"results":[{"rows":[]},{"rows":[{"device_id":"ios-a"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
