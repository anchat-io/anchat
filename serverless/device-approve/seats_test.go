//go:build !wasip1

// An approval revokes nothing itself, but it finishes through the
// same FinishRoster as every roster writer, so our own retry of one frees the
// Space seats of a device an earlier revocation of the chain removed - the
// seats the revoke's own attempt could not read or free.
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
func scriptSeat(stored []oh.RosterLink, row map[string]interface{}) {
	script(stored, row)
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`,
		`{"rows":[{"space_id":"s-1","seat_key":"k-tablet"}]}`, spaceRow,
		`[{"user_id":"host-1"},{"user_id":"user-1"}]`,
		`[{"seat_key":"k-tablet","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-tablet"}]`}
	oh.Host.RowsAffected = 1
}

func approvedRow() map[string]interface{} {
	row := joinRow(oh.B64(make([]byte, 32)))
	row["status"] = "approved"
	return row
}

func TestApprove_bug908_ourOwnRetryFreesTheSeatOfADeviceTheChainRemoved(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"android-tablet"}, By: &phone})
	v4 := oh.BuildNext(alice, v3, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	scriptSeat([]oh.RosterLink{g, v2, v3, v4}, approvedRow())

	out := oh.RunMain(t, main, approve(v4))

	// MUTATION: FinishRoster without FreeRevokedSeats - the removed tablet
	// keeps its seat, and the room, for up to a minute.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"deduped":true`) ||
		!strings.Contains(out, `"seats_freed":1`) || !strings.Contains(out, `"seats_owed":0`) {
		t.Fatalf("the retry acks the seat freed: %s", out)
	}
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-tablet" || w[0].User != "user-1" {
		t.Fatalf("the removed tablet's session alone: %+v", w)
	}
	if tx := strings.Join(oh.Host.TxOps, "\n"); !strings.Contains(tx, "space.participant_left") || !strings.Contains(tx, "REMOVED") {
		t.Fatalf("the members hear space.participant_left REMOVED: %s", tx)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("the stored roster is not written again")
	}
}

func TestApprove_bug908_anApprovalOnAChainThatRevokedNothingReadsNoSeats(t *testing.T) {
	link := oh.BuildNext(alice, v2, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]oh.RosterLink{g, v2}, joinRow(oh.B64(make([]byte, 32))))

	out := oh.RunMain(t, main, approve(link))

	// MUTATION: the seats read on every approval.
	if !strings.Contains(out, `"status":"approved"`) || !strings.Contains(out, `"seats_freed":0`) ||
		len(oh.Host.Queries) != 2 || len(oh.Host.WebRTC) != 0 {
		t.Fatalf("no revocation, no seats read (the caller and the contacts only): %s %+v", out, oh.Host.Queries)
	}
}
