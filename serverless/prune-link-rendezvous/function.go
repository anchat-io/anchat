// prune-link-rendezvous — cron-trigger function, every ten minutes (serverless/link-relay, oramahost/linkrelay.go).
//
// A device link's relay keeps five sealed slots per rendezvous for as long as
// the link runs (five minutes without the next slot). Two passes:
//
//   - slots: every slot of a rendezvous that has expired. The relay already
//     erased slots 1-3 at the grant and 1-4 at the DONE; this takes what an
//     abandoned link left (a grant nobody collected included), at most ten
//     minutes after its expiry.
//   - rendezvous: a rendezvous row that has expired AND whose link token's key
//     month is no longer redeemable (oh.LinkRedeemableEpoch: this month and the
//     last). The row is the token's spend record, so it outlives its slots: a
//     token deleted from it while its month is still taken could open a second
//     rendezvous.
//
// Logs counters only (oh.PruneRun's lines): no rendezvous id.
package main

import (
	oh "anchat/serverless/oramahost"
)

// The two passes' statements, each selecting its own batch (`LIMIT ?` last).
const (
	slotsPruneSQL = `DELETE FROM link_slots WHERE rowid IN
   (SELECT s.rowid FROM link_slots s JOIN link_rendezvous r ON r.rv_id = s.rv_id
     WHERE r.expires_at_ms <= ? LIMIT ?)`
	rendezvousPruneSQL = `DELETE FROM link_rendezvous WHERE rowid IN
   (SELECT rowid FROM link_rendezvous
     WHERE expires_at_ms <= ? AND key_epoch < ?
       AND NOT EXISTS (SELECT 1 FROM link_slots s WHERE s.rv_id = link_rendezvous.rv_id) LIMIT ?)`
)

// slotsPass deletes the slots of the rendezvous expired at `nowMs`.
func slotsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "slots", Batch: []string{slotsPruneSQL}, Args: []interface{}{nowMs}}
}

// rendezvousPass deletes the expired rendezvous whose token month is older than
// the oldest month still redeemable at `nowMs` (the previous one).
func rendezvousPass(nowMs int64) oh.PrunePass {
	oldest := oh.PreviousIntroKeyEpoch(oh.IntroKeyEpoch(nowMs))
	return oh.PrunePass{Name: "rendezvous", Batch: []string{rendezvousPruneSQL},
		Args: []interface{}{nowMs, oldest}}
}

func main() {
	run := oh.StartPrune("prune-link-rendezvous")
	now := oh.NowMillis()
	oh.AckPrune("prune-link-rendezvous", run.Pass(slotsPass(now)), run.Pass(rendezvousPass(now)))
}
