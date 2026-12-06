//go:build !wasip1

// A recovery removes every other device, and their Space seats go in
// the same action, on the first attempt and on our own retry of it.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const spaceRow = `[{"space_id":"s-1","conversation_id":"g-1","host_user_id":"host-1","host_tier":"VIP",` +
	`"max_participants":0,"started_at":"2026-10-23T10:00:00.000Z","ends_at":"","ended_at":"","live":1}]`

// scriptSeat is script with the lost phone's seat in a live Space. The reads
// after the caller and the contacts are the seats of the removed devices, the
// Space, the group's members, and the freed seat owed its release.
func scriptSeat(row map[string]interface{}, stored ...oh.RosterLink) {
	script(row, stored...)
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`,
		`{"rows":[{"space_id":"s-1","seat_key":"k-phone"}]}`, spaceRow,
		`[{"user_id":"host-1"},{"user_id":"user-1"}]`,
		`[{"seat_key":"k-phone","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-phone"}]`}
	oh.Host.RowsAffected = 1
}

func assertSeatFreed(t *testing.T, out string) {
	t.Helper()
	// MUTATION: FinishRoster without FreeRevokedSeats - the lost phone keeps
	// its seat, and the room, for up to a minute.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":1`) || !strings.Contains(out, `"seats_owed":0`) {
		t.Fatalf("the recovery acks the seat freed: %s", out)
	}
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-phone" || w[0].User != "user-1" {
		t.Fatalf("the lost phone's session alone: %+v", w)
	}
	if tx := strings.Join(oh.Host.TxOps, "\n"); !strings.Contains(tx, "space.participant_left") || !strings.Contains(tx, "REMOVED") {
		t.Fatalf("the members hear space.participant_left REMOVED: %s", tx)
	}
}

func TestComplete_bug908_freesTheLostDevicesSeat(t *testing.T) {
	scriptSeat(pendingRow(due(), nil), g)

	out := oh.RunMain(t, main, `{}`)

	assertSeatFreed(t, out)
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}

func TestComplete_bug908_ourOwnRetryFreesTheSeatTheFirstAttemptLeft(t *testing.T) {
	// The first attempt committed the roster, the credential and the
	// completion; the stored chain lists the recovery, whose revocation is
	// recorded, and the seat is still held.
	row := pendingRow(due(), nil)
	row["completed_at_ms"] = oh.FakeNowMs() - 500
	scriptSeat(row, g, recovery)

	out := oh.RunMain(t, main, `{}`)

	assertSeatFreed(t, out)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("our own retry: %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("the stored roster is not written again")
	}
}

func TestComplete_bug908_aSeatsReadThatFailsDoesNotFailTheRecovery(t *testing.T) {
	scriptSeat(pendingRow(due(), nil), g)
	oh.Host.QueryResults = oh.Host.QueryResults[:2]

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: the read's error returned - a completed recovery answered as
	// failed.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_unread":true`) || strings.Contains(out, "purge failed") {
		t.Fatalf("the recovery stands and says the seats were not read: %s", out)
	}
	// MUTATION: the counts kept as 0 - an absent measurement reported as zero.
	if strings.Contains(out, "seats_freed") || strings.Contains(out, "seats_owed") {
		t.Fatalf("unread carries no counts: %s", out)
	}
}
