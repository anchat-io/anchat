// storage-erase — erases the stored files a release queued (file_erasures,
// migration 0368; oramahost/erasures.go).
//
// Started by the kick a release publishes after its commit (`storage:erase`,
// within a second), by its own cron every minute (a kick lost, a lane killed),
// and by another lane: one that finds more files due than lanes at work starts
// one more, and one that runs out of time with files still due hands them on.
// Each run is a lane: it leases a batch of files, deletes it in one host call —
// a privacy delete also starts the removal of their blocks from every node —
// and records every file's outcome in one commit right after the call, batch
// after batch while the next still ends inside the run.
//
// It takes no input and acts on nothing a request names: the queue holds only
// stored file ids, written by the server in the commit that released them.
//
// Trigger: serverless/triggers.json (pubsub storage:erase, cron every minute).
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	tally, err := oh.RunEraseLane(oh.NowMillis() + oh.EraseRunCapMs)
	if err != nil {
		oh.LogError("storage-erase: " + err.Error())
		oh.AckError("STORAGE_ERROR", "could not read the files to erase", true)
		return
	}
	if tally.Erased+tally.Failed+tally.Invalid+tally.Unevicted+tally.Shared+tally.Again > 0 {
		oh.LogInfo("storage-erase: erased queued files")
	}
	oh.AckOk(map[string]interface{}{
		"erased":    tally.Erased,
		"failed":    tally.Failed,
		"invalid":   tally.Invalid,
		"unevicted": tally.Unevicted,
		"shared":    tally.Shared,
		"again":     tally.Again,
	})
}
