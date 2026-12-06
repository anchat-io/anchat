// fanout-sweep — cron-trigger function (every minute). Delivers the copies a
// committed change still owes when nothing else will (fanout_owed, migration
// 0124).
//
// Every change records the copies it owes beyond its own topic — a member's
// feed, a room, a push trigger — in its own commit, and delivers them after
// it; any later run of the same request delivers what is left. This covers
// the change that is never run again: a delivery that failed with no retry
// behind it, a client that ran out of attempts, an app wiped after its write
// committed, a vanish whose device erased itself. For the members a delete
// removed, the feed copy is the only one they can read.
//
// Thirty seconds old, so a delivery still in progress is left to finish; a few
// changes a run, so a backlog drains over runs rather than timing out.
//
// Trigger: serverless/triggers.json (cron, every minute).
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	owedLongerThanMs = 30 * 1000
	changesPerRun    = 25
)

func main() {
	drained, failed, err := oh.SweepOwed(owedLongerThanMs, changesPerRun)
	if err != nil {
		oh.LogError("fanout-sweep: " + err.Error())
		oh.AckError("STORAGE_ERROR", "could not read the owed copies", true)
		return
	}
	if drained+failed > 0 {
		oh.LogInfo("fanout-sweep: delivered owed copies")
	}
	oh.AckOk(map[string]interface{}{
		"drained": drained,
		"failed":  failed,
	})
}
