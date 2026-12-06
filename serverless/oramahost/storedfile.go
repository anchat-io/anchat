package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// AN ATTACHMENT IS A STORED FILE (migration 0309).
//
// The sealed ANCHFILE v2 object of an attachment goes up to Orama's stored files in parts
// (/v1/storage/files), and is named by the FILE ID the gateway issued at its
// creation: 32 lowercase hex characters (Orama `newFileID`), never a content id. Three things the
// server does with it, each through the host or the gateway, never on the client's word:
//
//   - MEASURED: `storage_file_stat` answers the file's state and stored
//     size, for a file this namespace holds. A reservation, a claim and a group's registration
//     require the file COMPLETE and exactly the reserved sealed size (AckStoredFile). Each answer
//     is a fact apart, as StorageStat keeps them:
//       - measured: the namespace holds the file; its state and size;
//       - NOT_FOUND: the namespace holds no file of that id (none was created here, or it was
//         deleted) — final for the request that names it. Orama keeps stored files in the
//         namespace's database, so a file is never "held but not visible here";
//       - anything else, or no answer: the host failed — retried.
//     The answer is Orama 0.4.10's (`hostfunctions.FileStat`): {"file_id","state","size"}, or
//     {"error","code"}. The first build read "size_bytes" and FILE_NOT_HELD, the names first
//     asked for, and measured nothing (every photo stuck).
//   - CAPABILITIES: `storage_fetch_cap_mint_file` mints, for a member the server can judge (a
//     public group's), capabilities that read the file for as long as it is kept (`lifetime:
//     "file"`): no expiry, revoked with the file.
//   - DELETED: DELETE /v1/storage/files/{id} on the namespace gateway (DeleteStoredFile), the
//     storage key's session, never on the send path: the release of a claim, a clearing, a vanish.
//
// The two host functions are asked of Orama with this change: until the gateways run them, a
// function built against them is not deployed.

// ValidFileID: `s` is shaped as a stored file's id — what Orama issues, 16 random bytes in
// lower-case hex — and nothing else. A file id a client names is pasted into the delete's URL and
// written into rows the release reads: no other shape is ever an AnChat file. Disjoint from
// ValidCID (a content id is at least 46 characters), so no attachment file is an avatar.
func ValidFileID(s string) bool {
	return len(s) == 32 && allIn(s, isHexLower)
}

// The states of a stored file storage_file_stat names.
const (
	// FileComplete: every part stored and the upload completed: readable.
	FileComplete = "complete"
	// FileUploading: created, parts still being sent.
	FileUploading = "uploading"
)

// StoredFileStat is a stat's answer.
type StoredFileStat struct {
	Outcome StatOutcome
	// State and Bytes when Outcome is StatMeasured.
	State string
	Bytes int64
}

// StorageFileStat measures the stored file `fileID` of this namespace.
func StorageFileStat(fileID string) StoredFileStat {
	if !ValidFileID(fileID) {
		return StoredFileStat{Outcome: StatNotHeld}
	}
	raw := readGuestBuffer(rawStorageFileStat(strPtr(fileID), uint32(len(fileID))))
	if raw == "" {
		return StoredFileStat{Outcome: StatFailed}
	}
	var out struct {
		FileID string `json:"file_id"`
		State  string `json:"state"`
		Size   *int64 `json:"size"`
		Code   string `json:"code"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return StoredFileStat{Outcome: StatFailed}
	}
	switch out.Code {
	case "":
	case "NOT_FOUND":
		return StoredFileStat{Outcome: StatNotHeld}
	default:
		return StoredFileStat{Outcome: StatFailed}
	}
	// A stat of another file, of no size, or of a state the gateway does not name, is no
	// measurement.
	if out.FileID != fileID || out.Size == nil || *out.Size < 1 ||
		(out.State != FileComplete && out.State != FileUploading) {
		return StoredFileStat{Outcome: StatFailed}
	}
	return StoredFileStat{Outcome: StatMeasured, State: out.State, Bytes: *out.Size}
}

// ReasonFileIncomplete: the file is held and its upload not completed. Retryable: the client
// completes before it claims, so this is a completion this node does not show yet.
const ReasonFileIncomplete = "stored_file_incomplete"

// AckStoredFile measures `fileID` and reports its stored size when it is held and complete;
// otherwise it has answered by name: CONFLICT file_not_stored (final), STORAGE_ERROR
// stored_file_incomplete (retryable), STORAGE_ERROR on a host failure (retryable). `what` names the object in the messages.
func AckStoredFile(fileID, what string) (int64, bool) {
	stored := StorageFileStat(fileID)
	switch stored.Outcome {
	case StatMeasured:
		if stored.State != FileComplete {
			AckReason("STORAGE_ERROR", ReasonFileIncomplete, true, map[string]interface{}{"object": what})
			return 0, false
		}
		return stored.Bytes, true
	case StatNotHeld:
		AckReason("CONFLICT", ReasonFileNotStored, false, map[string]interface{}{"object": what})
	default:
		AckError("STORAGE_ERROR", "the stored "+what+" could not be measured", true)
	}
	return 0, false
}

// AckStoredFileSizeIs is AckStoredFile that also holds the stored size to `want` (the reserved
// sealed size): another is refused VALIDATION_FAILED stored_size_differs, final — a stored file's
// size is fixed at its creation.
func AckStoredFileSizeIs(fileID string, want int64, what string) bool {
	got, ok := AckStoredFile(fileID, what)
	if !ok {
		return false
	}
	if got != want {
		AckReason("VALIDATION_FAILED", ReasonStoredSizeDiffers, false, map[string]interface{}{"object": what})
		return false
	}
	return true
}

// FileCapLifetime is the one lifetime this app mints a file's capabilities for: the file's own. There is no expiry to renew; a device holding none asks again.
const FileCapLifetime = "file"

// FileFetchCap is one capability minted for a stored file: the token a reader presents, its id
// and revoke key (which only the minter holds). It has no expiry.
type FileFetchCap struct {
	ID        string `json:"id"`
	Token     string `json:"token"`
	RevokeKey string `json:"revoke_key"`
}

// StorageFileFetchCapMint mints `count` capabilities to read the stored file `fileID` for as long
// as it is kept. ok=false when the host refused (a file the namespace does not hold or that is not
// complete, a caller whose session is bound to no device, an unattested device where attestation
// is enforced, no cluster secret) or answered anything but `count` file-bound caps of that file:
// never a cap of another file, never one that expires.
func StorageFileFetchCapMint(fileID string, count int) ([]FileFetchCap, bool) {
	if !ValidFileID(fileID) || count < 1 {
		return nil, false
	}
	raw := readGuestBuffer(rawStorageFetchCapMintFile(strPtr(fileID), uint32(len(fileID)), int32(count),
		strPtr(FileCapLifetime), uint32(len(FileCapLifetime))))
	return fileCapsOf(fileID, count, raw)
}

// fileCapsOf reads the host's answer to a mint of `count` caps of `fileID`.
func fileCapsOf(fileID string, count int, raw string) ([]FileFetchCap, bool) {
	if raw == "" {
		return nil, false
	}
	var out struct {
		FileID   string `json:"file_id"`
		Lifetime string `json:"lifetime"`
		Caps     []struct {
			FileFetchCap
			ExpiresAt *int64 `json:"expires_at"`
		} `json:"caps"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out.FileID != fileID ||
		out.Lifetime != FileCapLifetime || len(out.Caps) != count {
		return nil, false
	}
	caps := make([]FileFetchCap, len(out.Caps))
	for i, c := range out.Caps {
		if c.Token == "" || c.ExpiresAt != nil {
			return nil, false
		}
		caps[i] = c.FileFetchCap
	}
	return caps, true
}

// DeleteStoredFile deletes the stored file `fileID` through the namespace gateway's
// DELETE /v1/storage/files/{id} (immediate=true evicts its blocks: a privacy delete; otherwise the
// gateway drops it and its blocks go with the cluster's collection). Under the storage key's
// session (STORAGE_NS_API_KEY, the key the functions release storage with), never on a send.
//
// nil only when the file is gone: 200 (deleted), 202 (a large file being deleted by the gateway's
// sweep, already unreadable), or the answer that NAMES the file as gone (StoredFileGoneAnswer).
// Anything else is an error, and the claim that named it stays for the next run — a bare 404
// above all (ErrStoredFileNotFoundUnnamed): whether a gateway can answer 404 for a file it holds
// is not settled (node-local reads), and a claim row deleted on such an answer
// leaves a stored file that nothing will ever delete.
func DeleteStoredFile(fileID string, immediate bool) error {
	if !ValidFileID(fileID) {
		// Pasted into the URL below: anything but a file id could reshape the request.
		return fmt.Errorf("delete: not a stored file id: %q", fileID)
	}
	base := GetSecret("STORAGE_GATEWAY_URL")
	key := GetSecret("STORAGE_NS_API_KEY")
	if base == "" || key == "" {
		return fmt.Errorf("delete: missing STORAGE_GATEWAY_URL / STORAGE_NS_API_KEY secret")
	}
	jwt, err := storageJwt()
	if err != nil {
		return fmt.Errorf("delete %s: %w", fileID, err)
	}
	url := base + "/v1/storage/files/" + fileID
	if immediate {
		url += "?immediate=true"
	}
	resp := HTTPFetch("DELETE", url, map[string]string{"X-API-Key": key, "Authorization": "Bearer " + jwt}, "")
	body := resp.Body
	if len(body) > 200 {
		body = body[:200]
	}
	switch {
	case resp.Status == 200 || resp.Status == 202 || StoredFileGoneAnswer(resp.Status, resp.Body):
		LogInfo(fmt.Sprintf("stored file deleted file=%s immediate=%t status=%d body=%q",
			fileID, immediate, resp.Status, strings.TrimSpace(body)))
		return nil
	case resp.Status == 404:
		// MUTATION: any 404 read as gone — the claim row goes on an answer that says nothing of
		// the file, and the file stays stored for good.
		LogError(fmt.Sprintf("stored_file_404_unnamed file=%s body=%q (claim kept, retried)",
			fileID, strings.TrimSpace(body)))
		return fmt.Errorf("delete %s: %w: %s", fileID, ErrStoredFileNotFoundUnnamed, body)
	default:
		return fmt.Errorf("delete %s: status %d: %s", fileID, resp.Status, body)
	}
}

// ErrStoredFileNotFoundUnnamed: the delete was answered 404 without the words that name the
// file as gone (a route the node lacks, a proxy, an envelope of another shape). Not done.
var ErrStoredFileNotFoundUnnamed = errors.New("404 that does not name the file as gone")

// StoredFileGoneMessage is the gateway's message for a file its registry holds no row of in the
// namespace (Orama 0.4.7, files_handler.go writeFileError(ErrFileNotFound): 404 NOT_FOUND "no such
// file"), which it also gives for a file being deleted or past its retention. The code alone does
// not tell it from "no such stored-file route" (also 404 NOT_FOUND): Orama has no code of its own
// for it, so the message is read (a code is asked of Orama).
const StoredFileGoneMessage = "no such file"

// StoredFileGoneAnswer: the gateway's answer names the stored file as gone, and nothing else does
// — 404 with the envelope {"error":{"code":"NOT_FOUND","message":"no such file"}}.
func StoredFileGoneAnswer(status int, body string) bool {
	if status != 404 {
		return false
	}
	var env struct {
		Error *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(body), &env) != nil || env.Error == nil {
		return false
	}
	return env.Error.Code == "NOT_FOUND" && env.Error.Message == StoredFileGoneMessage
}
