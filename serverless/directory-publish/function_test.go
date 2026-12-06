//go:build !wasip1

// The account's own sealed intro records, stored and removed by form, from a
// standing device, each exactly the record size.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1_900_000_000_000)

func blob(n int, fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, n))
}

const tagA = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

func body(form, b, tag string, doorMin int64) string {
	out, _ := json.Marshal(map[string]interface{}{"record": map[string]interface{}{
		"form": form, "blob": b, "tag": tag, "door_min": doorMin,
	}})
	return string(out)
}

func standing(rowsAffected int) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{fmt.Sprintf(`{"committed":true,"results":[{"kind":"exec","rows_affected":%d}]}`, rowsAffected)}
}

func TestPublish_storesTheCallersRecordUnderItsCurrentTagAndDoor(t *testing.T) {
	for _, form := range []string{"username", "code"} {
		standing(1)
		out := oh.RunMain(t, main, body(form, blob(oh.IntroRecordBytes, 1), tagA, 29_400_000))
		if !strings.Contains(out, `"ok":true`) {
			t.Fatalf("%s stored: %s", form, out)
		}
		ops := oh.CommitWith(t, "INSERT INTO directory_records")
		// MUTATION: the request's user id (or any but the session's) — a device
		// publishes another account's findability.
		args := ops[0].Args
		if len(args) != 8 || args[0] != "user-1" || args[1] != form || args[2] != blob(oh.IntroRecordBytes, 1) ||
			args[3] != float64(clock/60000) || args[4] != tagA || args[5] != float64(29_400_000) ||
			args[6] != tagA || args[7] != "user-1" {
			t.Fatalf("%s: the caller, the form, the record, the minute, the tag, the door, the tag and the caller: %v", form, args)
		}
		sql := ops[0].SQL
		// MUTATION: the current-tag term dropped — a device whose view lags puts a
		// record for a replaced name or code back; or read from the other form's table.
		current := map[string]string{
			"username": "? = (SELECT username_tag FROM users WHERE user_id = ? AND deleted_at IS NULL)",
			"code":     "? = (SELECT invite_code_tag FROM user_settings WHERE user_id = ?)",
		}[form]
		if !strings.Contains(sql, current) {
			t.Fatalf("%s: stored only under the account's current tag: %s", form, sql)
		}
		// MUTATION: the door term dropped (or `<=`) — an older door replaces a newer
		// one, or the same record is written twice.
		if !strings.Contains(sql, "directory_records.door_min < excluded.door_min") ||
			!strings.Contains(sql, "directory_records.tag IS NOT excluded.tag") {
			t.Fatalf("%s: over a held record only for another tag or a later door: %s", form, sql)
		}
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, blob(oh.IntroRecordBytes, 1)[:40]) || strings.Contains(l, tagA) {
			t.Fatalf("a record or a tag in the log: %q", l)
		}
	}
}

func TestPublish_aRecordNotNewerThanTheHeldOneIsRefusedStaleByName(t *testing.T) {
	// The statement changed nothing: another tag is current, or a record at least
	// as new is held for this one.
	standing(0)
	out := oh.RunMain(t, main, body("code", blob(oh.IntroRecordBytes, 1), tagA, 29_400_000))
	// MUTATION: rows_affected unread — a stale record answered as stored, and the
	// device believes its record is the one found.
	if !strings.Contains(out, `"code":"DIRECTORY_RECORD_STALE"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("refused stale, final: %s", out)
	}
}

func TestPublish_refusalsByNameWriteNothing(t *testing.T) {
	good := blob(oh.IntroRecordBytes, 1)
	cases := []struct {
		name, body, reason string
	}{
		{"no record", `{}`, "form"},
		{"an unknown form", body("email", good, tagA, 1), "form"},
		// MUTATION: the size unchecked — a find's answer would say by its size
		// that this account published a record.
		{"a record one byte short", body("username", blob(oh.IntroRecordBytes-1, 1), tagA, 1), "blob_size"},
		{"a record one byte long", body("username", blob(oh.IntroRecordBytes+1, 1), tagA, 1), "blob_size"},
		{"not base64", body("username", "!!"+good[2:], tagA, 1), "blob"},
		{"no tag", body("code", good, "", 1), "tag"},
		{"an upper-case tag", body("code", good, strings.ToUpper(tagA), 1), "tag"},
		{"no door", body("code", good, tagA, 0), "door_min"},
	}
	for _, c := range cases {
		standing(1)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, fmt.Sprintf(`"reason":"%s"`, c.reason)) || !oh.WroteNothing() {
			t.Fatalf("%s: VALIDATION_FAILED %s, nothing written: %s", c.name, c.reason, out)
		}
	}
}

func TestPublish_aRemovedDeviceIsRefused(t *testing.T) {
	standing(1)
	oh.Host.BatchResults[1] = oh.RevokedDeviceStanding
	out := oh.RunMain(t, main, body("code", blob(oh.IntroRecordBytes, 1), tagA, 1))
	// MUTATION: the standing unread — a removed phone keeps the account findable
	// at an intro door it alone holds.
	if strings.Contains(out, `"ok":true`) || !oh.WroteNothing() {
		t.Fatalf("a removed device publishes nothing: %s", out)
	}
}

func TestPublish_vector(t *testing.T) {
	oh.CheckOpsVector(t, "directory-publish-ops.json", []oh.OpsVectorEntry{
		{Name: "store a username record", Kind: "exec", SQL: storeUsernameSQL},
		{Name: "store a code record", Kind: "exec", SQL: storeCodeSQL},
	})
}
