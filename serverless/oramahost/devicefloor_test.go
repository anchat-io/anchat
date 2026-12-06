//go:build !wasip1

// Whether a device was removed from its account.
// The history floor that shared its read left the server with
// the private groups: a lookup that failed must still not read as "not
// removed", or a removed phone is served on the error path.
package oramahost

import (
	"strings"
	"testing"
)

func TestDeviceSyncFloor_aLiveDeviceIsNotRevoked(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"revoked":0}]`}

	got, ok := DeviceSyncFloor("user-1", "ios-new")

	if !ok || got.Revoked {
		t.Fatalf("want not revoked, got %+v (ok=%v)", got, ok)
	}
	if !strings.Contains(Host.Queries[0].Args, `"user-1"`) ||
		!strings.Contains(Host.Queries[0].Args, `"ios-new"`) {
		t.Fatalf("lookup must be scoped to the caller AND the device: %s", Host.Queries[0].Args)
	}
	// MUTATION: the registration floor back - history of an archive withheld
	// from a member's new device.
	if strings.Contains(Host.Queries[0].Query, "registered_at_ms") {
		t.Fatalf("no device floor is read any more: %s", Host.Queries[0].Query)
	}
}

func TestDeviceSyncFloor_unprovisionedInstallAsksNothing(t *testing.T) {
	ResetHost()

	got, ok := DeviceSyncFloor("user-1", "")

	if !ok || got.Revoked {
		t.Fatalf("an install with no device has none removed, got %+v", got)
	}
	if len(Host.Queries) != 0 {
		t.Fatalf("an install with no device has nothing to look up, ran %d queries", len(Host.Queries))
	}
}

func TestDeviceSyncFloor_failedLookupRefusesRatherThanServing(t *testing.T) {
	ResetHost()
	// No scripted result: the host call fails.

	_, ok := DeviceSyncFloor("user-1", "ios-new")

	// MUTATION: a failed read taken as "not removed".
	if ok {
		t.Fatal("a lookup that failed must not read as an answer")
	}
}

func TestDeviceSyncFloor_aRemovedDeviceIsToldSo(t *testing.T) {
	// A phone removed from its account has no credential left —
	// and it went on syncing every new conversation. The read says it was removed.
	ResetHost()
	Host.QueryResults = []string{`[{"revoked":1}]`}

	got, ok := DeviceSyncFloor("user-1", "ios-removed")

	if !ok || !got.Revoked {
		t.Fatalf("a revoked device must read as revoked, got %+v (ok=%v)", got, ok)
	}
	if !strings.Contains(Host.Queries[0].Query, "revoked_devices") {
		t.Fatalf("revocation is read from revoked_devices: %s", Host.Queries[0].Query)
	}
}
