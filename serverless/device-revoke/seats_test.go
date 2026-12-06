//go:build !wasip1

// The revoke frees the removed device's Space seat and lets its SFU
// session go in the same action — not a minute later, in space-reap.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const spaceRow = `[{"space_id":"s-1","conversation_id":"g-1","host_user_id":"host-1","host_tier":"VIP",` +
	`"max_participants":0,"started_at":"2026-10-23T10:00:00.000Z","ends_at":"","ended_at":"","live":1}]`

// scriptSeat is script with the removed device's seat in a live Space. The
// reads after the caller and the contacts are the seats of the removed
// devices, the Space, the group's members, and the freed seat owed its release.
func scriptSeat(stored ...oh.RosterLink) {
	script(stored...)
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`,
		`{"rows":[{"space_id":"s-1","seat_key":"k-b"}]}`, spaceRow, `[{"user_id":"host-1"},{"user_id":"user-1"}]`,
		`[{"seat_key":"k-b","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-b"}]`}
	oh.Host.RowsAffected = 1
}

func TestRevoke_bug908_freesTheRemovedDevicesSeat_andKicksOnlyItsSession(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	scriptSeat(g, v2)

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":1`) || !strings.Contains(out, `"seats_owed":0`) {
		t.Fatalf("revoke acks the seat freed: %s", out)
	}
	// MUTATION: FinishRoster without FreeRevokedSeats — the seat waits for
	// space-reap and the stolen device keeps listening.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-b" || w[0].User != "user-1" {
		t.Fatalf("the removed device's session alone: %+v", w)
	}
	if !strings.Contains(allTx(), "space.participant_left") || !strings.Contains(allTx(), "REMOVED") {
		t.Fatalf("the members hear space.participant_left REMOVED: %s", allTx())
	}
	// The seats are read after the revocation is recorded, so the predicate
	// sees it.
	if !strings.Contains(oh.Host.Queries[2].Query, "FROM revoked_devices r") || oh.Host.Queries[2].Args != `["user-1"]` {
		t.Fatalf("the removed devices' seats of this account: %+v", oh.Host.Queries[2])
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}

func TestRevoke_bug908_aKickThatFailsDoesNotFailTheRevoke(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	scriptSeat(g, v2)
	oh.Host.RejectWebRTC = true

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	// MUTATION: the kick's failure returned from FinishRoster — a committed
	// revocation is answered as failed and the caller retries it.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":1`) || !strings.Contains(out, `"seats_owed":1`) {
		t.Fatalf("the revoke stands, the owed seat is counted: %s", out)
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
	// released_at stays NULL: nothing records the seat settled, and
	// space-reap's owed settle finds it.
	if len(oh.Host.Executes) != 0 {
		t.Fatalf("owed, not recorded: %+v", oh.Host.Executes)
	}
}

func TestRevoke_bug908_noSeatsNoSFUCall(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(g, v2)

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":0`) || !strings.Contains(out, `"seats_owed":0`) ||
		strings.Contains(out, "seats_unread") {
		t.Fatalf("revoke acks nothing to free, and nothing unread: %s", out)
	}
	if len(oh.Host.WebRTC) != 0 {
		t.Fatalf("no seat, no SFU call: %+v", oh.Host.WebRTC)
	}
}

func TestRevoke_bug908_aSeatsReadThatFailsDoesNotFailTheRevoke_andIsSaid(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(g, v2)
	// The caller and the contacts answer; the seats read does not.
	oh.Host.QueryResults = oh.Host.QueryResults[:2]

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	// MUTATION: the read's error returned from FinishRoster - a committed
	// revocation answered as failed. MUTATION: the failed read answered as no
	// seats - the ack says 0 freed and nothing about the removed device still
	// being seated.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_unread":true`) {
		t.Fatalf("the revoke stands and says the seats were not read: %s", out)
	}
	// MUTATION: the counts kept as 0 - an absent measurement reported as zero.
	if strings.Contains(out, "seats_freed") || strings.Contains(out, "seats_owed") {
		t.Fatalf("unread carries no counts: %s", out)
	}
	if strings.Contains(out, "purge failed") {
		t.Fatalf("a seats problem is never called a purge failure: %s", out)
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
	if len(oh.Host.WebRTC) != 0 {
		t.Fatalf("no kick on no evidence: %+v", oh.Host.WebRTC)
	}
}

// The retry of a revoke whose seats were not read (or freed): its link is
// already the head and recorded, and the seat is still freed.
func TestRevoke_bug908_theRetryFreesTheSeatTheFirstAttemptCouldNotRead(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	scriptSeat(g, v2, v3)

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats_freed":1`) {
		t.Fatalf("the retry frees the seat: %s", out)
	}
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Device != "did-b" {
		t.Fatalf("the removed device's session: %+v", w)
	}
	if strings.Contains(allTx(), "INTO device_rosters") {
		t.Fatal("the stored roster is not written again")
	}
}
