// group-log-prune — the private group log's housekeeping, hourly from
// serverless/triggers.json, in bounded batches (oramahost/prune.go). It
// deletes no log: a live log of any age stays, and an ended log keeps its
// final entry. The passes are oramahost.GlogPrunePasses
// (serverless/oramahost/glogprune.go).
package main

import oh "anchat/serverless/oramahost"

func main() { oh.GlogPrune() }
