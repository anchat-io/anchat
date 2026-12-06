//go:build !wasip1

// A link published here that removes a device frees its Space seats
// in the same action, on the first attempt and on our own retry of it.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const spaceRow = `[{"space_id":"s-1","conversation_id":"g-1","host_user_id":"host-1","host_tier":"VIP",` +
	`"max_participants":0,"started_at":"2026-10-23T10:00:00.000Z","ends_at":"","ended_at":"","live":1}]`

// scriptSeat is script with the removed tablet's seat in a live Space. The
// reads after the caller and the contacts are the seats of the removed
// devices, the Space, the group's members, and the freed seat owed its release.
func scriptSeat(head string) {
	script(head, "")
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`,
		`{"rows":[{"space_id":"s-1","seat_key":"k-tablet"}]}`, spaceRow,
		`[{"user_id":"host-1"},{"user_id":"user-1"}]`,
		`[{"seat_key":"k-tablet","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-tablet"}]`}
	oh.Host.RowsAffected = 1
}

func assertSeatFreed(t *testing.T, out string) {
	t.Helper()
	// MUTATION: FinishRoster without FreeRevokedSeats - the removed tablet
	// keeps its seat, and the room, for up to a minute.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":1`) || !strings.Contains(out, `"seats_owed":0`) {
		t.Fatalf("the publish acks the seat freed: %s", out)
	}
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-tablet" || w[0].User != "user-1" {
		t.Fatalf("the removed tablet's session alone: %+v", w)
	}
	if tx := strings.Join(oh.Host.TxOps, "\n"); !strings.Contains(tx, "space.participant_left") || !strings.Contains(tx, "REMOVED") {
		t.Fatalf("the members hear space.participant_left REMOVED: %s", tx)
	}
}

func TestDeviceLink_bug908_thatRevokesADeviceFreesItsSeat(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"android-tablet"}, By: &phone})
	scriptSeat(oh.HeadBatch(alice.AccountPublicKey(), g, v2))

	out := oh.RunMain(t, main, body(v3, ""))

	assertSeatFreed(t, out)
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}

func TestDeviceLink_bug908_ourOwnRetryOfARevokeFreesTheSeatTheFirstAttemptLeft(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"android-tablet"}, By: &phone})
	// v3 is already the head and its revocation recorded: the first attempt
	// died, or could not read the seats, after them.
	scriptSeat(oh.HeadBatch(alice.AccountPublicKey(), g, v2, v3))

	out := oh.RunMain(t, main, body(v3, ""))

	assertSeatFreed(t, out)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("our own retry: %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("the stored roster is not written again")
	}
}

func TestDeviceLink_bug908_aLinkThatRevokesNothingReadsNoSeats(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	script(oh.HeadBatch(alice.AccountPublicKey(), g, v2), "")

	out := oh.RunMain(t, main, body(v2, ""))

	// MUTATION: the seats read on every publish.
	if !strings.Contains(out, `"seats_freed":0`) || len(oh.Host.Queries) != 2 || len(oh.Host.WebRTC) != 0 {
		t.Fatalf("no revocation, no seats read (the caller and the contacts only): %s %+v", out, oh.Host.Queries)
	}
}
