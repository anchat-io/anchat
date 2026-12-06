//go:build !wasip1

// The exact statements a block change commits, as shared vectors
// (tests/vectors/block-ops.json): this test fails when the code no longer
// produces them, and tests/specs/block-ops-sql.test.ts RUNS them against a
// real SQLite with db/schema.server.sql — so the server's SQL is executed, not
// only matched as text. Regenerate after a deliberate
// change: WRITE_BLOCK_OPS_VECTORS=1 go test -count=1 -run TestBlock_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type blockVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// One change of a pair: who decided it (a device of the owner's account), the
// base_seq that device had read, and the request key. The seqs of the cases
// that share an owner follow their order: each applied change is the next seq on
// the owner's blocks topic, so a case names its base against the ones before it.
type blockVectorCase struct {
	name    string
	b       BlockValue
	end     bool
	notices []BlockNotice
	device  string
	base    uint64
}

func blockVectorCases() []blockVectorCase {
	group := func(owner, target string) BlockValue {
		return BlockValue{Kind: BlockGroup, Owner: owner, Target: target, At: "2026-10-08T10:00:00.000Z"}
	}
	groupNotices := func(owner string, end bool) []BlockNotice {
		ty := "group.blocked"
		if end {
			ty = "group.unblocked"
		}
		return []BlockNotice{{Topic: BlocksTopic(owner), Type: ty, Data: map[string]interface{}{"v": 3}}}
	}
	return []blockVectorCase{
		// V's two devices, and the group conv-1 V blocks. (A person's own block
		// left the server, and so did a person's calls block: both are
		// account records.)
		{"A blocks group conv-1", group("V", "conv-1"), false, groupNotices("V", false), "dev-A", 0},
		{"A unblocks group conv-1", group("V", "conv-1"), true, groupNotices("V", true), "dev-A", 1},
		{"A unblocks group conv-1 before reading its own block", group("V", "conv-1"), true, groupNotices("V", true), "dev-A", 0},
		{"A blocks group conv-1 again, knowing the unblock", group("V", "conv-1"), false, groupNotices("V", false), "dev-A", 2},
		{"device 2 blocks group conv-1, offline since before the unblock", group("V", "conv-1"), false, groupNotices("V", false), "dev-B", 0},
		{"device 2 blocks group conv-1, having read the unblock", group("V", "conv-1"), false, groupNotices("V", false), "dev-B", 2},
		{"device 2 unblocks group conv-1, having read the block", group("V", "conv-1"), true, groupNotices("V", true), "dev-B", 3},
		{"device 2 unblocks group conv-1, offline since before the re-block", group("V", "conv-1"), true, groupNotices("V", true), "dev-B", 1},
		// Another owner of the same group is another value.
		{"X blocks group conv-1", group("X", "conv-1"), false, groupNotices("X", false), "dev-A", 0},
		{"X unblocks group conv-1", group("X", "conv-1"), true, groupNotices("X", true), "dev-A", 1},
		// A block of a group that is gone names nothing: refused in the guard, no seq spent.
		{"V blocks deleted group conv-dead", group("V", "conv-dead"), false, groupNotices("V", false), "dev-A", 0},
		{"V unblocks deleted group conv-dead", group("V", "conv-dead"), true, groupNotices("V", true), "dev-A", 0},
	}
}

func TestBlock_vectors(t *testing.T) {
	var got []blockVector
	for _, c := range blockVectorCases() {
		ResetHost()
		Host.CallerDeviceID = c.device
		Host.QueryResults = []string{NoRecord}
		Host.TxResults = []string{TxAuto}
		op := "block." + strings.ToLower(string(c.b.Kind))
		if c.end {
			op += "-remove"
		}
		CaptureAck(t, func() {
			w, done := BeginWrite(op, c.b.Owner, c.name, c.b)
			if done {
				t.Fatalf("%s: a block never made answered at BeginWrite", c.name)
			}
			base := c.base
			d, ok := c.b.Decide(c.b.Owner, &base)
			if !ok {
				t.Fatalf("%s: the decision did not open", c.name)
			}
			commitBlockForTest(w, d, c.b, c.end, c.notices)
		})
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(Host.TxOps[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, blockVector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "block-ops.json")
	if os.Getenv("WRITE_BLOCK_OPS_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the block statements changed: run tests/specs/block-ops-sql against the new ones — " +
			"WRITE_BLOCK_OPS_VECTORS=1 go test -count=1 -run TestBlock_vectors .")
	}
}
