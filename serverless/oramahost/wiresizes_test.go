//go:build !wasip1

package oramahost

import "testing"

// The facts file says how many statements a transaction holds; the host says it
// too (database.go). Two copies of one limit are two places for it to drift, so
// they are held equal here, and the archive's bound is shown to fit.
func TestWireSizes_theTransactionCapIsTheHosts(t *testing.T) {
	if WireMaxBatchOps != MaxBatchOps {
		t.Fatalf("wireSizes.json says a transaction holds %d statements, the host says %d",
			WireMaxBatchOps, MaxBatchOps)
	}
}

func TestWireSizes_aFullArchiveCallFitsOneTransaction(t *testing.T) {
	if got := ArchiveDistributeMaxEntries * WireArchiveOpsPerEntry; got > MaxBatchOps {
		t.Fatalf("%d entries x %d statements = %d, over the %d a transaction holds",
			ArchiveDistributeMaxEntries, WireArchiveOpsPerEntry, got, MaxBatchOps)
	}
}

// The device limit is at or below every per-call bound: a member (one roster) is
// never more than a call takes, so the archive's hand-over rows, which are whole
// members, never meet one that cannot be carried. A later rise of the limit that
// would break a fan-out fails here, and in tests/specs/fanout-bounds.test.ts.
func TestWireSizes_theDeviceLimitFitsEveryCall(t *testing.T) {
	if WireMaxDevicesPerAccount > ArchiveDistributeMaxEntries {
		t.Fatalf("%d devices an account, a call takes %d (archive)",
			WireMaxDevicesPerAccount, ArchiveDistributeMaxEntries)
	}
}

// A message carries an envelope for each device of the recipient and each OTHER
// device of the sender: at most twice the limit. The ceiling message-create
// accepts is that many of the largest envelope.
func TestWireSizes_theMessageCeilingCarriesTwiceTheDeviceLimit(t *testing.T) {
	envelopes := 2 * WireMaxDevicesPerAccount
	smallest := 4*((WireEnvelopeFramingBytes+WireSealedHeaderBytesSuite1+1024+WireAeadOverheadBytes+2)/3) + WirePayloadEntryOverheadBytes
	if envelopes*smallest > MessageCiphertextMaxBytes {
		t.Fatalf("%d envelopes of even the smallest message (%d) are over the ceiling %d", envelopes, smallest, MessageCiphertextMaxBytes)
	}
	if MessageCiphertextMaxBytes > WireRqliteBodyBytes {
		t.Fatalf("the ceiling %d is over the body the database takes (%d)", MessageCiphertextMaxBytes, WireRqliteBodyBytes)
	}
}
