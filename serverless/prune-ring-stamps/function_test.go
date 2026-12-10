//go:build !wasip1

// The ring budget's stamps live their hour and no longer.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1_790_000_000_000)

func TestPrune_ringStampsPastTheHourGoInBatches(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	ops := oh.CommitWith(t, "DELETE FROM user_lookups")
	// MUTATION: the day window of the delivery plane — a ring log kept a day.
	if len(ops) != 1 || ops[0].Args[0].(float64) != float64(clock/60000*60000-oh.RingStampsKeep) ||
		!strings.Contains(ops[0].SQL, "LIMIT ?") {
		t.Fatalf("one bounded statement at the hour: %v", ops)
	}
	// MUTATION: another prefix range — the delivery plane's stamps (`dep:`)
	// or an account's budgets lost; or `ringsoff:` (the calls-off budget) swept.
	for _, f := range []string{"'ring:'", "'ring;'", "'ringm:'", "'ringm;'", "'ringe:'", "'ringe;'", "'ringem:'", "'ringem;'", "'ringk:'", "'ringk;'"} {
		if !strings.Contains(ops[0].SQL, f) {
			t.Fatalf("the ring ranges alone: %s", ops[0].SQL)
		}
	}
	if !strings.Contains(out, `"ring_stamps":{`) {
		t.Fatalf("answered: %s", out)
	}
}

func TestPrune_theRangesHoldOnlyRingKeys(t *testing.T) {
	in := func(k string) bool {
		return (k >= "ring:" && k < "ring;") || (k >= "ringm:" && k < "ringm;") ||
			(k >= "ringe:" && k < "ringe;") || (k >= "ringem:" && k < "ringem;") ||
			(k >= "ringk:" && k < "ringk;")
	}
	door, box := strings.Repeat("d", 32), strings.Repeat("b", 32)
	for _, k := range []string{oh.RingDoorBudgetKey(door, box), oh.RingMailboxBudgetKey(box),
		oh.RingEndDoorBudgetKey(door, box), oh.RingEndMailboxBudgetKey(box), oh.DoorCallKeyClaimBudgetKey(door, box)} {
		if !in(k) {
			t.Fatalf("%s outside the ranges", k)
		}
	}
	for _, k := range []string{oh.RingsOffBudgetKey("user-1"), oh.DepositBudgetKey(door), oh.MailboxPushBudgetKey(box),
		oh.DoorKeyClaimBudgetKey(door), "user-1"} {
		if in(k) {
			t.Fatalf("%s inside the ranges", k)
		}
	}
}

// The ring pushes' claims and the relay counters keep their hour and no more.
func TestPrune_ringClaimsAndRelayCountersKeepTheirHour(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	claims := oh.CommitWith(t, "DELETE FROM mailbox_rings")
	// MUTATION: no pass — a ring log kept for ever.
	if len(claims) != 1 || claims[0].Args[0].(float64) != float64((clock-oh.RingStampsKeep)/60000) {
		t.Fatalf("the claims past the hour: %v", claims)
	}
	relay := oh.CommitWith(t, "UPDATE mailbox_seq SET relay_hour = 0")
	// MUTATION: the counter never cleared — the hour a mailbox was in a call kept until the next.
	if len(relay) != 1 || relay[0].Args[0].(float64) != float64(clock/oh.RingStampsKeep) ||
		!strings.Contains(relay[0].SQL, "relay_hour < ?") {
		t.Fatalf("the counters of past hours: %v", relay)
	}
	for _, pass := range []string{`"ring_claims":{`, `"relay_counters":{`} {
		if !strings.Contains(out, pass) {
			t.Fatalf("answered %s: %s", pass, out)
		}
	}
}
