// prune-ring-stamps — cron-trigger function, every ten minutes.
//
// A 1:1 call's ring is charged to the door it comes through into the mailbox
// it rings, and to that mailbox (oramahost/mailboxbudget.go, the ring budget):
// one minute stamp per ring in user_lookups under `ring:<door>:<mailbox>` and
// `ringm:<mailbox>`. While a stamp lives it says that a door rang a mailbox
// at that minute — a call log at rest — so it lives no longer than the hour
// window the budget counts: this run deletes every ring stamp older than the
// hour (oh.RingStampsPruneSQL), in batches, within the run's one deadline
// (oramahost/prune.go). A ring's own commit also prunes its two keys; this
// pass takes the keys nobody rings through again. The ring ends' stamps
// (`ringe:`, `ringem:`) go in the same statement.
//
// Two more passes keep the hour and nothing more:
//
//   - ring_claims: the claims of the ring pushes (`mailbox_rings`, one row per
//     ring deposit pushed, a ring log while it lives) older than the hour;
//   - relay_counters: a mailbox's relay counter (`mailbox_seq.relay_hour`,
//     `relay_count`) cleared once its hour has passed — it says the mailbox
//     was in a call that hour.
//
// Logs counters only (oh.PruneRun's lines): no door, no mailbox.
package main

import (
	oh "anchat/serverless/oramahost"
)

// ringStampsPass deletes the ring stamps past the hour at `nowMs`. The stamps
// are minute floors, so the floor is the hour before this minute's.
func ringStampsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "ring_stamps", Batch: []string{oh.RingStampsPruneSQL},
		Args: []interface{}{nowMs/60000*60000 - oh.RingStampsKeep}}
}

// ringClaimsPass deletes the ring pushes' claims past the hour at `nowMs`.
func ringClaimsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "ring_claims", Batch: []string{oh.RingClaimsPruneSQL},
		Args: []interface{}{(nowMs - oh.RingStampsKeep) / 60000}}
}

// relayCountersPass clears the relay counters of the hours before `nowMs`'s.
func relayCountersPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "relay_counters", Batch: []string{oh.RelayCountersPruneSQL},
		Args: []interface{}{nowMs / oh.RingStampsKeep}}
}

func main() {
	run := oh.StartPrune("prune-ring-stamps")
	now := oh.NowMillis()
	oh.AckPrune("prune-ring-stamps",
		run.Pass(ringStampsPass(now)),
		run.Pass(ringClaimsPass(now)),
		run.Pass(relayCountersPass(now)))
}
