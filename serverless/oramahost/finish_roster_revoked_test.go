//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// What FinishRoster does with the seats of the devices a roster write
// removes, and what it reports.

func chainRevoking(ids ...string) StoredChain {
	c := StoredChain{revokedAt: map[string]string{}, recorded: map[string]bool{}}
	for _, id := range ids {
		c.revokedAt[id] = "2026-10-23T10:00:00.000Z"
		c.recorded[id] = true // purged already: the purge is not what these tests are about
	}
	return c
}

func TestFinishRoster_bug908_freesTheSeats_andReportsThem(t *testing.T) {
	scriptRevokedSeat()
	Host.RejectWebRTC = true
	c := chainRevoking("ios-b")
	report, err := FinishRoster("u-a", &c, RosterLink{RosterVersion: 3}, RosterAnnouncement{})
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: the counts dropped from the report — the ack cannot say a
	// seat is still owed.
	fields := report.AckFields(map[string]interface{}{})
	if fields["seats_freed"] != 1 || fields["seats_owed"] != 1 {
		t.Fatalf("the ack carries the counts: %+v", fields)
	}
	if _, there := fields["seats_unread"]; there {
		t.Fatalf("seats_unread only when the seats could not be read: %+v", fields)
	}
}

func TestFinishRoster_bug908_aSeatsReadThatFails_doesNotFailTheRevoke_andIsSaid(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"error":"database is locked"}`}
	Host.TxResults = []string{TxAuto}
	c := chainRevoking("ios-b")
	report, err := FinishRoster("u-a", &c, RosterLink{RosterVersion: 3},
		RosterAnnouncement{ContactTopics: []string{"user/c/account"}})
	// MUTATION: the read's error returned — a committed revocation answered
	// as failed.
	if err != nil {
		t.Fatalf("the revocation is committed: %v", err)
	}
	// MUTATION: unread dropped — the ack says nothing. MUTATION: the counts
	// kept as 0 — an absent measurement reported as zero.
	fields := report.AckFields(map[string]interface{}{})
	if fields["seats_unread"] != true {
		t.Fatalf("unread is its own fact: %+v", fields)
	}
	if _, there := fields["seats_freed"]; there {
		t.Fatalf("unread is not 0 freed: %+v", fields)
	}
	if _, there := fields["seats_owed"]; there {
		t.Fatalf("unread is not 0 owed: %+v", fields)
	}
	// MUTATION: the announcement skipped after a failed read.
	if report.Announced != 1 {
		t.Fatalf("the contacts are still told: %+v", report)
	}
	if len(Host.WebRTC) != 0 {
		t.Fatalf("nothing freed on no evidence: %+v", Host.WebRTC)
	}
	if !strings.Contains(strings.Join(Host.Logs, "\n"), "could not be read") {
		t.Fatalf("said in the log: %v", Host.Logs)
	}
}

func TestFinishRoster_bug908_nothingRevoked_readsNoSeats(t *testing.T) {
	ResetHost()
	c := StoredChain{}
	report, err := FinishRoster("u-a", &c, RosterLink{RosterVersion: 3}, RosterAnnouncement{})
	// MUTATION: the read made on every roster write.
	if err != nil || len(Host.Queries) != 0 || len(Host.WebRTC) != 0 {
		t.Fatalf("no revocation, no read: err=%v %+v", err, Host.Queries)
	}
	if f := report.AckFields(map[string]interface{}{}); f["seats_freed"] != 0 || f["seats_owed"] != 0 {
		t.Fatalf("%+v", f)
	}
}

func TestFinishRoster_bug908_aLinkThatRevokes_readsTheSeatsEvenOnAnEmptyChain(t *testing.T) {
	// The chain was loaded before the link: its revocations are the link's.
	scriptRevokedSeat()
	c := StoredChain{recorded: map[string]bool{"ios-b": true}}
	link := RosterLink{RosterVersion: 3, Revoked: []RevokedEntry{{DeviceID: "ios-b", RevokedAt: "2026-10-23T10:00:00.000Z"}}}
	report, err := FinishRoster("u-a", &c, link, RosterAnnouncement{})
	// MUTATION: the gate looks at the chain alone — a first revoke frees no seat.
	if err != nil || report.SeatsFreed != 1 {
		t.Fatalf("err=%v report=%+v", err, report)
	}
}

func TestFinishRoster_bug908_aPurgeThatFails_freesNoSeat(t *testing.T) {
	// The seats are found through the `revoked_devices` rows the purge
	// records: read before them, the removed device's seat would not be there.
	scriptRevokedSeat()
	Host.TxResults = []string{""} // the purge's commit fails
	c := StoredChain{revokedAt: map[string]string{"ios-b": "2026-10-23T10:00:00.000Z"}, recorded: map[string]bool{}}
	if _, err := FinishRoster("u-a", &c, RosterLink{RosterVersion: 3}, RosterAnnouncement{}); err == nil {
		t.Fatal("the purge failing is the writer's error")
	}
	// MUTATION: FreeRevokedSeats before HealRevocations.
	if len(Host.Queries) != 0 || len(Host.WebRTC) != 0 {
		t.Fatalf("no seat is read or freed before the revocation is recorded: %+v %+v", Host.Queries, Host.WebRTC)
	}
}
