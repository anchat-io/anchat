//go:build !wasip1

// A device link's relay leaves its slots no longer than its rendezvous, and the
// token's spend record no longer than its month.
package main

import (
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC).UnixMilli()

func TestPrune_expiredSlotsAndRendezvousPastTheirMonth(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	slots := oh.CommitWith(t, "DELETE FROM link_slots")
	// MUTATION: a live rendezvous's slots taken — a link mid-flight loses its HELLO.
	if len(slots) != 1 || slots[0].Args[0].(float64) != float64(clock) ||
		!strings.Contains(slots[0].SQL, "r.expires_at_ms <= ?") || !strings.Contains(slots[0].SQL, "LIMIT ?") {
		t.Fatalf("the expired rendezvous's slots, bounded: %v", slots)
	}
	rv := oh.CommitWith(t, "DELETE FROM link_rendezvous")
	// MUTATION: the month dropped — a token whose month is still taken opens a
	// second rendezvous once its first row is gone.
	if len(rv) != 1 || rv[0].Args[0].(float64) != float64(clock) || rv[0].Args[1].(float64) != 202610 ||
		!strings.Contains(rv[0].SQL, "key_epoch < ?") {
		t.Fatalf("expired and past its month (older than 202610): %v", rv)
	}
	for _, pass := range []string{`"slots":{`, `"rendezvous":{`} {
		if !strings.Contains(out, pass) {
			t.Fatalf("answered %s: %s", pass, out)
		}
	}
}

func TestPrune_vector(t *testing.T) {
	oh.CheckOpsVector(t, "prune-link-rendezvous-ops.json", []oh.OpsVectorEntry{
		{Name: "slots", Kind: "exec", SQL: slotsPruneSQL},
		{Name: "rendezvous", Kind: "exec", SQL: rendezvousPruneSQL},
	})
}
