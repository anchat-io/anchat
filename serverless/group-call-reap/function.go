// group-call-reap — cron, every 30 s (oramahost/groupcalls.go).
//
// What ends a group call's seats with nobody's request, in ONE commit over
// every call: a seat rung for more than 30 s → MISSED; a joined seat with no
// heartbeat for 90 s (the app killed, the phone off, a removed device whose
// sockets Orama closed) → SILENT; a call live for 12 hours → SWEPT; then the
// end rule, and every seat of an ended call closed ENDED. Every call it
// changes has its version bumped in that commit. Ended calls are deleted ten
// minutes after their end (no history on the server), and the call caps'
// budget stamps past their windows go.
//
// Nothing here names a person or a device. LOGGING: counts only.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

func main() {
	ops, reads := oh.GroupCallReapOps(oh.NowMillis() / 1000)
	res, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("group-call-reap: step:commit", err)
		return
	}
	counts := oh.GroupCallReapCounts(res, reads)
	oh.LogInfo(fmt.Sprintf("group-call-reap missed=%d silent=%d swept=%d ended=%d deleted=%d",
		counts["missed"], counts["silent"], counts["swept"], counts["ended"], counts["deleted"]))
	oh.AckOk(counts)
}
