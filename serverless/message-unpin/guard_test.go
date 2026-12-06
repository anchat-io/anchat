//go:build !wasip1

// The right to unpin is judged in the commit.
package main

import (
	"testing"

	oh "anchat/serverless/oramahost"
)

func unpinScripted(conv, standing string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, conv, standing}
	oh.Host.TxResults = []string{oh.TxAuto}
}

// MUTATION: the guard without the role (old code). A DM's unpin, judged on
// membership, left with the server's DMs.
func TestUnpin_theCommitJudgesTheRight(t *testing.T) {
	for _, c := range []struct {
		conv, standing string
		right          oh.Cond
	}{
		{`[{"conversation_type":"GROUP"}]`, `[{"role":"ADMIN"}]`, oh.AdminStands("c-1", "user-1")},
		{`[{"conversation_type":"CHANNEL"}]`, `[{"role":"ADMIN"}]`, oh.AdminStands("c-1", "user-1")},
	} {
		unpinScripted(c.conv, c.standing)
		oh.RunMain(t, main, unpin)
		if ops := oh.CommitWith(t, "DELETE FROM message_pins"); !oh.HoldsCond(ops, c.right) {
			t.Fatalf("%s: the guard judges the unpinner's right; ops were %v", c.conv, ops)
		}
	}
}
