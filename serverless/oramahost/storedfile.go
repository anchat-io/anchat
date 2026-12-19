package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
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
//   - DELETED: `storage_file_delete` (DeleteStoredFile), the namespace's own authority, never on the
//     send path: the release of a claim, a clearing, a vanish.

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

// ErrStorageCallsSpent: the invocation made all the storage calls the host allows one invocation
// (Orama: 128 calls on stored files, shared by storage_file_delete, storage_file_stat and the
// capability mint; 128 storage_delete calls of their own). The host answers RATE_LIMITED, and the
// call was not made. It is a stop, like a run out of time: the caller leaves the rest for the next
// run and counts no failure — never a row backed off, nor a job's attempt counted, for a delete
// that was never tried.
var ErrStorageCallsSpent = errors.New("the invocation's storage calls are spent")

// storageCallsSpentCode is the host's code for a call past the invocation's cap.
const storageCallsSpentCode = "RATE_LIMITED"

// MaxFilesPerDelete is the most file ids one storage_file_delete_many call takes.
const MaxFilesPerDelete = 50

// EraseOutcome is what the storage network answered for one file of a bulk delete.
type EraseOutcome int

const (
	// EraseFailed: not deleted (refused, or an answer that does not say it is):
	// the file waits its back-off and is asked again.
	EraseFailed EraseOutcome = iota
	// Erased: its rows are gone, and for a privacy delete its blocks' removal from
	// the nodes was started; or the namespace holds no such file (NOT_FOUND).
	Erased
	// ErasedUnevicted: a privacy delete whose rows are gone but whose blocks the
	// gateway did not start to remove (`evicted: skipped`): unreadable, its
	// ciphertext left to the network's own collection. Nothing can ask again —
	// the file is no longer the namespace's to name.
	ErasedUnevicted
	// ErasedShared: a privacy delete whose blocks another namespace also holds
	// (`evicted: shared`), so they were not removed.
	ErasedShared
	// EraseAgain: a privacy delete still being deleted (`status: deleting`),
	// usually an earlier call still at work: asked again soon, so it ends only on
	// an answer that says it is gone.
	EraseAgain
)

// FileErased is one file's outcome in a bulk delete.
type FileErased struct {
	FileID  string
	Outcome EraseOutcome
}

// DeleteStoredFiles deletes up to MaxFilesPerDelete stored files in one host call
// (`storage_file_delete_many`), each judged on its own, and answers one outcome a
// file in the order of `ids`. `immediate` asks the gateway to remove each file's
// blocks from the nodes as well (a privacy delete). An error is the whole call:
// no answer, not JSON, the host's refusal of the call (ErrStorageCallsSpent when
// the invocation's storage calls are spent), or an answer whose files are not
// `ids`, in order — then no file is taken as deleted.
func DeleteStoredFiles(ids []string, immediate bool) ([]FileErased, error) {
	if len(ids) == 0 || len(ids) > MaxFilesPerDelete {
		return nil, fmt.Errorf("delete: %d file ids, not 1 to %d", len(ids), MaxFilesPerDelete)
	}
	for _, id := range ids {
		if !ValidFileID(id) {
			// Handed to the host as a file's name: anything but a file id is refused here.
			return nil, fmt.Errorf("delete: not a stored file id: %q", id)
		}
	}
	arg, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	raw := readGuestBuffer(rawStorageFileDeleteMany(strPtr(string(arg)), uint32(len(arg)), uint32(bit(immediate))))
	if raw == "" {
		return nil, errors.New("delete: the host answered nothing")
	}
	var out struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Error   string `json:"error"`
		Results []struct {
			FileID  string `json:"file_id"`
			OK      bool   `json:"ok"`
			Status  string `json:"status"`
			Evicted string `json:"evicted"`
			Code    string `json:"code"`
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, errors.New("delete: an answer that is not JSON")
	}
	switch {
	case out.Code == storageCallsSpentCode:
		return nil, fmt.Errorf("delete: %w", ErrStorageCallsSpent)
	case out.Code != "":
		return nil, fmt.Errorf("delete: %s: %s", out.Code, out.Error)
	case !out.OK || len(out.Results) != len(ids):
		// MUTATION: a short answer read by position — rows ended for files it never named.
		return nil, fmt.Errorf("delete: %d results for %d files", len(out.Results), len(ids))
	}
	erased := make([]FileErased, len(ids))
	for i, r := range out.Results {
		if r.FileID != ids[i] {
			// MUTATION: an answer about other files, or in another order, read as ours.
			return nil, errors.New("delete: an answer about other files")
		}
		o := EraseFailed
		switch {
		case r.Code == "NOT_FOUND":
			o = Erased
		case r.Code != "" || !r.OK:
			o = EraseFailed
		case !immediate && (r.Status == "ok" || r.Status == "deleting"):
			// Unreadable at once; a file of many parts is finished by the gateway's sweep.
			o = Erased
		case r.Status == "deleting":
			if r.Evicted == "skipped" {
				// Another caller holds the delete and this one asked no eviction of its
				// own: the next answer will be NOT_FOUND, so it is said now.
				LogError("storage erase: a privacy delete answered deleting, eviction skipped")
			}
			o = EraseAgain
		case r.Status != "ok":
			o = EraseFailed
		case r.Evicted == "pending":
			o = Erased
		case r.Evicted == "skipped":
			o = ErasedUnevicted
		case r.Evicted == "shared":
			o = ErasedShared
		default:
			// MUTATION: a privacy delete answered without a word on eviction read as
			// done — an answer that does not say what was asked.
			o = EraseFailed
		}
		erased[i] = FileErased{FileID: ids[i], Outcome: o}
	}
	return erased, nil
}

// DeleteStoredFile deletes the stored file `fileID` through the host's `storage_file_delete`: the
// function's own namespace is the authority, so no key, session or attestation is involved, and a
// release keeps working when a key lapses or a device-only rule is enforced.
//
// nil only when the file is gone: "ok" (its rows are gone), "deleting" (already unreadable; the
// gateway finishes it: a file the call's time ran out on, or one another delete holds), or NOT_FOUND. The file registry is cluster-wide, so a
// NOT_FOUND does not depend on the node asked: the namespace holds no such file (deleted before,
// or never its own), and there is nothing left to delete. Anything else is an error, and the claim
// that named it stays for the next run.
//
// `immediate` also asks the gateway to evict the file's blocks from the nodes
// (`storage_file_delete_immediate`; the answer's `evicted` says how that is going): a privacy
// delete, which leaves nothing of the file for the cluster's later collection. Without it (`storage_file_delete`) the file is unreadable at once and
// its blocks go with that collection.
func DeleteStoredFile(fileID string, immediate bool) error {
	if !ValidFileID(fileID) {
		// Handed to the host as the file's name: anything but a file id is refused here.
		return fmt.Errorf("delete: not a stored file id: %q", fileID)
	}
	// Two calls, never a function value: a host import is not a value TinyGo
	// can take.
	var packed uint64
	if immediate {
		packed = rawStorageFileDeleteImmediate(strPtr(fileID), uint32(len(fileID)))
	} else {
		packed = rawStorageFileDelete(strPtr(fileID), uint32(len(fileID)))
	}
	raw := readGuestBuffer(packed)
	if raw == "" {
		return fmt.Errorf("delete %s: the host answered nothing", fileID)
	}
	var out struct {
		OK      bool   `json:"ok"`
		FileID  string `json:"file_id"`
		Status  string `json:"status"`
		Code    string `json:"code"`
		Error   string `json:"error"`
		Evicted string `json:"evicted"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return fmt.Errorf("delete %s: an answer that is not JSON", fileID)
	}
	if immediate && out.Code == "" && out.OK && out.FileID == fileID && out.Status == "ok" {
		switch out.Evicted {
		case "pending":
		case "skipped", "shared":
			// Its rows are gone, so nothing can ask again: said, loudly.
			LogError(fmt.Sprintf("stored file deleted, blocks not removed evicted=%s", out.Evicted))
		default:
			// MUTATION: a privacy delete answered without a word on eviction read as done.
			return fmt.Errorf("delete %s: an answer that does not say the blocks are being removed", fileID)
		}
	}
	if immediate && out.Code == "" && out.OK && out.FileID == fileID && out.Status == "deleting" && out.Evicted == "skipped" {
		// Another delete holds the file and the wish to evict could not be kept on it: the
		// file still goes, its blocks may not. Said, loudly.
		LogError("stored file deleting, blocks may not be removed evicted=skipped")
	}
	switch {
	case out.Code == "NOT_FOUND":
		LogInfo(fmt.Sprintf("stored file already gone file=%s immediate=%t", fileID, immediate))
		return nil
	case out.Code == storageCallsSpentCode:
		return fmt.Errorf("delete %s: %w", fileID, ErrStorageCallsSpent)
	case out.Code != "":
		return fmt.Errorf("delete %s: %s: %s", fileID, out.Code, out.Error)
	case out.OK && out.FileID == fileID && (out.Status == "ok" || out.Status == "deleting"):
		LogInfo(fmt.Sprintf("stored file deleted file=%s status=%s immediate=%t", fileID, out.Status, immediate))
		return nil
	default:
		// MUTATION: any answer without a code read as deleted — a claim ends on an answer
		// that is not about the file.
		return fmt.Errorf("delete %s: an answer that does not say the file is deleted", fileID)
	}
}
