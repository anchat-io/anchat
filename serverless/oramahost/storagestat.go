package oramahost

import "encoding/json"

// THE STORED OBJECT IS MEASURED, NEVER TAKEN ON THE CLIENT'S WORD.
//
// A file's size was only ever compared with another number the same client
// sent: it reserved the smallest padded size and uploaded a larger object
// under the same content id, and the quota counted the reservation. The host
// measures a stored object now (`storage_stat`,
// hostfunctions/storage.go): the length a download of the content id sends —
// the bytes the client stored, the sealed ANCHFILE object — without
// transferring it, and only for an object this namespace holds. At most 128
// stats an invocation.
//
// What the host answers is kept apart, because each is a different fact:
//
//   - a size: the object is held and this is its length;
//   - FORBIDDEN / VALIDATION_FAILED: the namespace holds no object under that
//     content id (none was uploaded here) — final for the request that names it;
//   - CONTENT_NOT_YET_VISIBLE: the namespace holds it but this node cannot see
//     it stored YET (a pin still propagating, or its holders not answering in
//     time; Orama ErrNotYetVisible) — retried, never refused for good: an
//     honest upload claimed right after it went up meets it;
//   - NOT_FOUND: the object is not seen stored (the pin failed or was
//     reclaimed — or, on a node that cannot read its reference index, a pin
//     still propagating). Still retried here, not refused for good: it may be a
//     slow pin, and a refusal named final would refuse the whole edit that
//     carried it, not only its file;
//   - anything else, or no answer: the host failed — retried.
//
// Never "allowed" on a failed stat.

// StatOutcome is what a stat of a stored object came to.
type StatOutcome int

const (
	// StatMeasured: the object is held; Bytes is its stored length.
	StatMeasured StatOutcome = iota
	// StatNotHeld: the namespace holds no object under the content id.
	StatNotHeld
	// StatNotVisible: held, but not seen stored on this node: not yet
	// (CONTENT_NOT_YET_VISIBLE) or no more (NOT_FOUND). Retried.
	StatNotVisible
	// StatFailed: the host failed or answered nothing readable.
	StatFailed
)

// StoredObject is a stat's answer.
type StoredObject struct {
	Bytes   int64
	Outcome StatOutcome
}

// StorageStat measures the stored object `cid` of this namespace.
func StorageStat(cid string) StoredObject {
	if cid == "" {
		return StoredObject{Outcome: StatFailed}
	}
	raw := readGuestBuffer(rawStorageStat(strPtr(cid), uint32(len(cid))))
	if raw == "" {
		return StoredObject{Outcome: StatFailed}
	}
	var out struct {
		CID       string `json:"cid"`
		SizeBytes *int64 `json:"size_bytes"`
		Code      string `json:"code"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return StoredObject{Outcome: StatFailed}
	}
	switch out.Code {
	case "":
	case "FORBIDDEN", "VALIDATION_FAILED":
		return StoredObject{Outcome: StatNotHeld}
	case "CONTENT_NOT_YET_VISIBLE", "NOT_FOUND":
		return StoredObject{Outcome: StatNotVisible}
	default:
		return StoredObject{Outcome: StatFailed}
	}
	// A size of another object, or none, or a negative one is no measurement.
	if out.CID != cid || out.SizeBytes == nil || *out.SizeBytes < 0 {
		return StoredObject{Outcome: StatFailed}
	}
	return StoredObject{Bytes: *out.SizeBytes, Outcome: StatMeasured}
}

// The reasons a write naming a stored object is refused for its measurement.
const (
	// ReasonFileNotStored: the namespace holds no object under the content id.
	// Final: the upload job uploads before it claims, so nothing will change.
	ReasonFileNotStored = "file_not_stored"
	// ReasonStoredSizeDiffers: the stored object is not the size reserved.
	// Final: the object under that content id cannot change size.
	ReasonStoredSizeDiffers = "stored_size_differs"
	// ReasonStoredObjectNotVisible: held, not seen stored yet. Retryable.
	ReasonStoredObjectNotVisible = "stored_object_not_visible"
	// ReasonStoredTooLarge: the stored object is larger than any object of its
	// kind may be (a thumbnail past ThumbnailMaxBytes, sealed). Final.
	ReasonStoredTooLarge = "stored_too_large"
)

// ThumbnailMaxSealedBytes is the largest stored thumbnail: the sealed size of
// the padded stream of a thumbnail at its cap (ThumbnailMaxBytes, the bound the
// client encodes under, wireSizes.json), so every thumbnail within the cap
// passes whatever its padding. Padmé and the sealing are monotonic, so a
// thumbnail of more plaintext never seals smaller.
func ThumbnailMaxSealedBytes() int64 { return SealedFileBytes(ThumbnailMaxBytes) }

// AckStored measures `cid` and reports its stored length when it was measured;
// otherwise it has answered by name: CONFLICT file_not_stored (final),
// STORAGE_ERROR stored_object_not_visible (retryable), STORAGE_ERROR on a host
// failure (retryable). `what` names the object in the messages.
func AckStored(cid, what string) (int64, bool) {
	stored := StorageStat(cid)
	switch stored.Outcome {
	case StatMeasured:
		return stored.Bytes, true
	case StatNotHeld:
		AckReason("CONFLICT", ReasonFileNotStored, false, map[string]interface{}{"object": what})
	case StatNotVisible:
		AckReason("STORAGE_ERROR", ReasonStoredObjectNotVisible, true, map[string]interface{}{"object": what})
	default:
		AckError("STORAGE_ERROR", "the stored "+what+" could not be measured", true)
	}
	return 0, false
}

// AckStoredSizeIs is AckStored that also holds the stored length to `want`
// (the reserved sealed size): a different one is refused VALIDATION_FAILED
// stored_size_differs, final.
func AckStoredSizeIs(cid string, want int64, what string) bool {
	got, ok := AckStored(cid, what)
	if !ok {
		return false
	}
	if got != want {
		AckReason("VALIDATION_FAILED", ReasonStoredSizeDiffers, false, map[string]interface{}{"object": what})
		return false
	}
	return true
}
