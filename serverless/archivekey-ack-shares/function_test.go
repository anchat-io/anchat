//go:build !wasip1

// THE ACK CLOSES THE WANT: the want a share answered is
// deleted in the transaction that deletes the share, read from those shares,
// never by the share's arrival. What the statement deletes is executed in
// tests/specs/archivekey-mailbox-sql.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const ack = `{"conversation_id":"g-1","device_id":"ios-a","share_ids":["s-1","s-2"]}`

func asOwnDevice() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"ios-a","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestAck_closesTheWantsOfTheAckedSharesBeforeDeletingThem(t *testing.T) {
	asOwnDevice()

	out := oh.RunMain(t, main, ack)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"deleted":1`) {
		t.Fatalf("the ack lands, counting the shares it deleted; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM archive_key_shares")
	// MUTATION: the wants left behind (C-9 moved their delete here) — or deleted
	// after the shares, when nothing is left to read their keys from.
	if len(ops) != 2 || ops[0].SQL != wantsAnsweredDelete {
		t.Fatalf("the wants first, then the shares; got %v", ops)
	}
	if got := oh.ArgsOf(ops, "DELETE FROM archive_key_wants"); got != `[[g-1 ios-a g-1 ios-a ["s-1","s-2"]]]` {
		t.Fatalf("the caller's own device's wants, for the acked shares; got %s", got)
	}
}

// Write again after a change: WRITE_ARCHIVEKEY_ACK_VECTORS=1 go test -run TestAck_vector .
func TestAck_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "wants answered", "kind": "exec", "sql": wantsAnsweredDelete},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-ack-shares-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_ACK_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the statement changed: WRITE_ARCHIVEKEY_ACK_VECTORS=1 go test -run TestAck_vector .")
	}
}
