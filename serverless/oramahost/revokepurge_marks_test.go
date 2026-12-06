//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// A device's rotation mark (migration 0149) goes with the device, in
// the one purge every removal of a device runs, and a batch of devices still
// fits the host's statement cap with the extra statement.
func TestRevokePurgeOps_removesTheDevicesRotationMark(t *testing.T) {
	ops := RevokePurgeOps("user-1", "ios-a", "2026-10-30T00:00:00.000Z")

	var found bool
	for _, op := range ops {
		if strings.Contains(op.SQL, "DELETE FROM signed_prekey_marks") {
			found = true
		}
	}
	// MUTATION: dropping the statement leaves a mark for a device that is gone.
	if !found {
		t.Fatalf("a revoked device's mark must be deleted with its pair; ops %v", ops)
	}
}

func TestRevokePurgeOps_aFullChunkStaysUnderTheStatementCap(t *testing.T) {
	per := len(RevokePurgeOps("u", "d", "t"))
	if per*purgeDevicesPerCommit > MaxBatchOps {
		t.Fatalf("%d statements a device x %d devices a commit is over the host's %d",
			per, purgeDevicesPerCommit, MaxBatchOps)
	}
}
