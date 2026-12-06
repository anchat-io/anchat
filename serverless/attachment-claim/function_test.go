//go:build !wasip1

// attachment.claim: one commit that claims the file for
// its uploader and consumes the reservation, kept for the uploader's tier
// retention; nothing of a message or a conversation.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	fileID  = "0123456789abcdef0123456789abcdef"
	thumbID = "fedcba9876543210fedcba9876543210"
	clock   = int64(1790000000000)
	// The sealed size of a 10-byte file: 65 + Padme(18) + 16 (oh.SealedFileBytes(10)), Padme(18)
	// the 1 KiB floor.
	claimReq = `{"attachment_id":"att-1","file_id":"` + fileID + `","sealed_bytes":1105}`
	// liveReservation: the caller's reservation of att-1 at 1105 bytes, live at `clock`.
	liveReservation = `[{"sealed_bytes":1105,"expires_at":1790000600000}]`
)

func TestClaim_theRequestsSizeIsAV2Size(t *testing.T) {
	if oh.SealedFileBytes(10) != 1105 {
		t.Fatalf("the fixture's size is no longer a 10-byte file's: %d", oh.SealedFileBytes(10))
	}
}

func TestClaim_oneCommitClaimsAndConsumes(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord, liveReservation, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"PREMIUM"}]}`)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.FileStoredAs(fileID, "complete", 1105)
	out := oh.RunMain(t, main, claimReq)
	expires := clock/60000 + 90*24*60
	if !strings.Contains(out, `"expires_min":`) || !strings.Contains(out, `"attachment_id":"att-1"`) {
		t.Fatalf("claimed: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO file_claims", "DELETE FROM attachment_reservations", "INSERT INTO idempotency_log")
	args := oh.ArgsOf(ops, "INSERT INTO file_claims")
	// MUTATION: a FREE window for a PREMIUM uploader, or the plaintext size
	// stored in place of the sealed one.
	claim := ops[0]
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO file_claims") {
			claim = op
		}
	}
	if !strings.Contains(args, fileID+" user-1 att-1 1105 ") || claim.Args[5] != float64(expires) {
		t.Fatalf("the claim, its retention the uploader's tier's: %s", args)
	}
	// MUTATION: the claim held to no reservation — a quota skipped by a DM.
	joined := strings.Join(oh.Host.TxOps, " ")
	if !strings.Contains(joined, "FROM attachment_reservations") || !strings.Contains(joined, "FROM attachment_files WHERE file_id = ?") {
		t.Fatal("guarded by the reservation and by no group message holding the file")
	}
	if strings.Contains(joined, "conversation") || strings.Contains(joined, "message_id") {
		t.Fatal("a claim names no message or conversation")
	}
	// MUTATION: the kind kept — the server told what the file is.
	if strings.Contains(claim.SQL, "kind") || strings.Contains(args, "VIDEO") {
		t.Fatalf("a claim stores no kind: %s", claim.SQL)
	}
	// MUTATION: the thumbnail linked to its file's claim.
	if strings.Contains(claim.SQL, "thumbnail") {
		t.Fatalf("a claim names one object: %s", claim.SQL)
	}
	if !strings.Contains(joined, "sealed_bytes = ?") {
		t.Fatal("the reservation is matched on its sealed size")
	}
}

func TestClaim_shapes(t *testing.T) {
	for b, reason := range map[string]string{
		strings.Replace(claimReq, fileID, "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", 1):             "file_id",
		strings.Replace(claimReq, fileID, "x?y", 1):                                                        "file_id",
		strings.Replace(claimReq, `"sealed_bytes"`, `"thumbnail_file_id":"`+thumbID+`","sealed_bytes"`, 1): "thumbnail_file_id",
		strings.Replace(claimReq, `"sealed_bytes":1105`, `"sealed_bytes":0`, 1):                            "sealed_bytes",
		strings.Replace(claimReq, `"sealed_bytes":1105`, `"sealed_bytes":1106`, 1):                         "sealed_bytes",
		strings.Replace(claimReq, `"sealed_bytes":1105`, `"size_bytes":10`, 1):                             "sealed_bytes",
	} {
		oh.ResetHost()
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", reason, out)
		}
	}
}

func TestClaim_vector(t *testing.T) {
	oh.CheckOpsVector(t, "attachment-claim-ops.json", []oh.OpsVectorEntry{
		{Name: "reserved", Kind: "guard", SQL: reservedSQL},
		{Name: "not a group file", Kind: "guard", SQL: notAGroupFileSQL},
		{Name: "refusal", Kind: "answer", SQL: refusalSQL},
		{Name: "claim", Kind: "exec", SQL: claimSQL},
		{Name: "consume", Kind: "exec", SQL: consumeSQL},
	})
}

// The stored object is measured before the commit and must be exactly
// the sealed size reserved. A larger object under the reserved content id is
// refused by name, nothing written and the reservation kept for an honest
// retry; an object the namespace does not hold likewise; one not seen stored
// yet, or a stat that failed, is retried — never taken for a match.
func TestClaim_bug925_theStoredObjectMustBeTheReservedSize(t *testing.T) {
	for name, c := range map[string]struct {
		script    func()
		want      string
		retryable bool
	}{
		"a larger file":       {func() { oh.FileStoredAs(fileID, "complete", 1105+1024) }, `"reason":"stored_size_differs"`, false},
		"a smaller file":      {func() { oh.FileStoredAs(fileID, "complete", 1024) }, `"reason":"stored_size_differs"`, false},
		"not completed":       {func() { oh.FileStoredAs(fileID, "uploading", 1105) }, `"reason":"stored_file_incomplete"`, true},
		"not held here":       {func() { oh.FileStatRefusedAs(fileID, "NOT_FOUND") }, `"reason":"file_not_stored"`, false},
		"unknown code":        {func() { oh.FileStatRefusedAs(fileID, "FILE_NOT_VISIBLE") }, `"retryable":true`, true},
		"the stat failed":     {func() {}, `"STORAGE_ERROR"`, true},
		"storage unavailable": {func() { oh.FileStatRefusedAs(fileID, "SERVICE_UNAVAILABLE") }, `"STORAGE_ERROR"`, true},
	} {
		oh.CallerOfDevice()
		oh.Host.ClockMs = clock
		oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord, liveReservation, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"PREMIUM"}]}`)
		oh.Host.TxResults = []string{oh.TxAuto}
		c.script()
		out := oh.RunMain(t, main, claimReq)
		// MUTATION: the stat dropped, or its answer ignored — the quota counts
		// 1105 bytes while a larger object is pinned.
		if !strings.Contains(out, c.want) || strings.Contains(out, `"retryable":true`) != c.retryable {
			t.Fatalf("%s: %s", name, out)
		}
		// Nothing written: no claim, the reservation not consumed.
		for _, tx := range oh.Host.TxOps {
			if strings.Contains(tx, "INSERT INTO file_claims") || strings.Contains(tx, "DELETE FROM attachment_reservations") {
				t.Fatalf("%s: nothing written, got %s", name, tx)
			}
		}
		if len(oh.FileStatCalls) != 1 || oh.FileStatCalls[0] != fileID {
			t.Fatalf("%s: the claimed file is measured, got %v", name, oh.FileStatCalls)
		}
	}
}

func TestClaim_bug925_aClaimThatLandedIsAnsweredFromItsRecordUnmeasured(t *testing.T) {
	oh.CallerOfDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults,
		oh.RecordedRow(t, request{AttachmentID: "att-1", FileID: fileID, SealedBytes: 1105}, true, 0,
			`{"result":{"attachment_id":"att-1","expires_min":1}}`), oh.NothingOwed)
	out := oh.RunMain(t, main, claimReq)
	// MUTATION: the stat before the record — a replay of a claim whose file was
	// released since is refused file_not_stored instead of answered as done.
	if !strings.Contains(out, `"deduped":true`) || len(oh.FileStatCalls) != 0 {
		t.Fatalf("answered from the record, nothing measured: %s %v", out, oh.FileStatCalls)
	}
}

// The stat is an existence and size oracle for any content id,
// so it answers only a caller holding a live reservation of the attachment at
// that size. Without one the claim is refused by the guard's names BEFORE any
// stat, nothing written.
func TestClaim_sv4_noLiveReservationOfThatSizeIsRefusedBeforeTheStat(t *testing.T) {
	for name, c := range map[string]struct {
		reservation string
		want        string
		retryable   bool
	}{
		"no reservation":  {`[]`, `"reason":"reservation_missing"`, false},
		"expired":         {`[{"sealed_bytes":1105,"expires_at":1790000000000}]`, `"reason":"reservation_expired"`, false},
		"another size":    {`[{"sealed_bytes":2129,"expires_at":1790000600000}]`, `"reason":"size_differs_from_reservation"`, false},
		"the read failed": {`{"error":"disk I/O error","code":"SQLITE_IOERR"}`, `"STORAGE_ERROR"`, true},
	} {
		oh.CallerOfDevice()
		oh.Host.ClockMs = clock
		oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord, c.reservation)
		oh.FileStoredAs(fileID, "complete", 1105)
		out := oh.RunMain(t, main, claimReq)
		if !strings.Contains(out, c.want) || strings.Contains(out, `"retryable":true`) != c.retryable {
			t.Fatalf("%s: %s", name, out)
		}
		// MUTATION: the stat before the reservation — any content id measured for free.
		if len(oh.FileStatCalls) != 0 {
			t.Fatalf("%s: no stat, got %v", name, oh.FileStatCalls)
		}
		for _, tx := range oh.Host.TxOps {
			if strings.Contains(tx, "INSERT INTO file_claims") {
				t.Fatalf("%s: nothing written, got %s", name, tx)
			}
		}
	}
}

// An avatar's file is never a DM file — by shape
// since migration 0309: a claim names a stored file id, an avatar is a content
// id, so a content id is refused before anything is read, and the commit reads
// no avatar table.
func TestClaim_sv5_anAvatarsContentIDIsNoFileAndTheCommitReadsNoAvatar(t *testing.T) {
	oh.CallerOfDevice()
	out := oh.RunMain(t, main, strings.Replace(claimReq, fileID, "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", 1))
	if !strings.Contains(out, `"reason":"file_id"`) || len(oh.FileStatCalls) != 0 {
		t.Fatalf("a content id is refused unasked: %s", out)
	}
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord, liveReservation, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"PREMIUM"}]}`)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.FileStoredAs(fileID, "complete", 1105)
	oh.RunMain(t, main, claimReq)
	for _, op := range oh.CommitWith(t, "INSERT INTO file_claims") {
		if strings.Contains(op.SQL, "avatar_files") {
			t.Fatalf("no avatar check is left to make: %s", op.SQL)
		}
	}
}

// failedAt is a commit the host rolled back at statement `i` on a constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}
