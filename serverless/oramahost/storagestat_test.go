//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// What storage_stat answers is kept apart — a size, an object the
// namespace does not hold (final), one held and not seen stored (retried:
// "pinned moments ago" is CONTENT_NOT_YET_VISIBLE, "reclaimed" is NOT_FOUND),
// and a failure (retried). Never "allowed" on a failed stat.
func TestStorageStat_eachAnswerIsItsOwnFact(t *testing.T) {
	const cid = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy"
	for name, c := range map[string]struct {
		script  func()
		outcome StatOutcome
		bytes   int64
	}{
		"measured":      {func() { StoredAs(cid, 4096) }, StatMeasured, 4096},
		"not held":      {func() { StatRefusedAs(cid, "FORBIDDEN") }, StatNotHeld, 0},
		"bad cid":       {func() { StatRefusedAs(cid, "VALIDATION_FAILED") }, StatNotHeld, 0},
		"just pinned":   {func() { StatRefusedAs(cid, "CONTENT_NOT_YET_VISIBLE") }, StatNotVisible, 0},
		"not visible":   {func() { StatRefusedAs(cid, "NOT_FOUND") }, StatNotVisible, 0},
		"unavailable":   {func() { StatRefusedAs(cid, "SERVICE_UNAVAILABLE") }, StatFailed, 0},
		"timeout":       {func() { StatRefusedAs(cid, "TIMEOUT") }, StatFailed, 0},
		"no answer":     {func() {}, StatFailed, 0},
		"another cid":   {func() { StorageStats = map[string]string{cid: `{"cid":"other","size_bytes":4096}`} }, StatFailed, 0},
		"no size":       {func() { StorageStats = map[string]string{cid: `{"cid":"` + cid + `"}`} }, StatFailed, 0},
		"negative size": {func() { StoredAs(cid, -1) }, StatFailed, 0},
		"not json":      {func() { StorageStats = map[string]string{cid: `nope`} }, StatFailed, 0},
	} {
		ResetHost()
		c.script()
		got := StorageStat(cid)
		// MUTATION: each mapping collapsed into another (a refusal read as a
		// size of 0, a NOT_FOUND read as final, a failure read as measured).
		if got.Outcome != c.outcome || got.Bytes != c.bytes {
			t.Fatalf("%s: got %+v", name, got)
		}
	}
}

func TestAckStoredSizeIs_refusesByName(t *testing.T) {
	const cid = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy"
	for name, c := range map[string]struct {
		script func()
		ok     bool
		want   string
	}{
		"equal":       {func() { StoredAs(cid, 8192) }, true, ""},
		"larger":      {func() { StoredAs(cid, 8193) }, false, `"reason":"stored_size_differs"`},
		"smaller":     {func() { StoredAs(cid, 4096) }, false, `"reason":"stored_size_differs"`},
		"not held":    {func() { StatRefusedAs(cid, "FORBIDDEN") }, false, `"reason":"file_not_stored"`},
		"just pinned": {func() { StatRefusedAs(cid, "CONTENT_NOT_YET_VISIBLE") }, false, `"reason":"stored_object_not_visible"`},
		"not visible": {func() { StatRefusedAs(cid, "NOT_FOUND") }, false, `"reason":"stored_object_not_visible"`},
		"failed":      {func() {}, false, `"retryable":true`},
	} {
		ResetHost()
		c.script()
		var ok bool
		ack := RunMain(t, func() { ok = AckStoredSizeIs(cid, 8192, "file") }, "")
		if ok != c.ok || (c.want != "" && !strings.Contains(ack, c.want)) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
		if name == "larger" || name == "not held" {
			if !strings.Contains(ack, `"retryable":false`) {
				t.Fatalf("%s is final: %s", name, ack)
			}
		}
		// MUTATION: a stored object not seen yet refused for good.
		if (name == "just pinned" || name == "not visible") && !strings.Contains(ack, `"retryable":true`) {
			t.Fatalf("%s is retried: %s", name, ack)
		}
	}
}
