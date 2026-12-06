//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// An owner-key append pays no write token, so what it lands is bounded by its
// bytes, per log per day: judged when the call is
// taken, from the log's owner-key bytes of the day, and moved by the landing.
func TestGlogAppendMain_theOwnerKeysBytesAreBoundedPerLogPerDay(t *testing.T) {
	f := newGlogFx()
	minute := glogClock / 60000
	day := GlogDayOf(glogClock)
	e := GlogBuild(f.clear(func(c *GlogClear) {
		c.Set = f.set(3, f.token)
		c.Admin = &GlogClearAdmin{AdminGen: 1, AdminPubNext: GlogPubOf(GlogTestKey(8))}
		c.Root = &GlogClearRoot{RootSeq: 1, PrevRootHash: GlogZero, AdminsCommit: GlogZero}
		c.Restate = true
	}), GlogClass64K, nil, nil, f.owner)
	ownerRows := func(bytes int) string {
		return BatchOf([]map[string]interface{}{}, []map[string]interface{}{
			{"kind": "owner_min", "n": 0}, {"kind": "owner_day", "n": 0}, {"kind": "owner_bytes_day", "n": bytes}})
	}

	// Room for it: it lands, and the day's bytes move by its size.
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil), ownerRows(GlogOwnerBytesPerDay - GlogClass64K)}
	Host.TxResults = []string{TxAuto, TxAuto}
	if ans := run(t, appendMain, f.ownerBody(e, minute, 7, f.owner)); result(ans) == nil {
		t.Fatalf("the day's last room takes it: %v", ans)
	}
	read := glogTx(t, 1)
	if !strings.Contains(read[1].SQL, "'owner_bytes_day'") {
		t.Fatalf("an owner append reads the day's owner-key bytes: %v", read[1])
	}
	commit := CommitWith(t, "SET tail_rev = ?")
	// MUTATION: the landing not counted — the bound reads zero for ever.
	var counted *TxOp
	for i := range commit {
		if strings.Contains(commit[i].SQL, "'owner_bytes_day'") {
			counted = &commit[i]
		}
	}
	if counted == nil || counted.Args[1] != float64(day) || counted.Args[2] != float64(GlogClass64K) ||
		!strings.Contains(counted.SQL, "commit_mark = ?") {
		t.Fatalf("the entry's size, counted where it landed: %v", counted)
	}

	// No room: GLOG_BUDGET owner_bytes, and the call is not taken.
	glogHost()
	Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, false, nil, nil), ownerRows(GlogOwnerBytesPerDay - GlogClass64K + 1)}
	ans := run(t, appendMain, f.ownerBody(e, minute, 7, f.owner))
	// MUTATION: the bytes unread — 2,000 owner appends of 2 MiB a day into one log.
	if code(ans) != GlogBudget || details(ans)["reason"] != GlogBudgetOwnerBytes || len(Host.TxOps) != 2 {
		t.Fatalf("over the day's owner-key bytes, refused before anything is taken: %v after %v", ans, Host.TxOps)
	}
}

// An owner-key READ stores nothing, and is not judged by the bytes.
func TestGlogOwnerCallRows_aReadAsksNoBytes(t *testing.T) {
	glogHost()
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, []map[string]interface{}{{"kind": "owner_bytes_day", "n": 99}})}
	if _, err := glogOwnerCallRows("log", "sig", 1, 2, false); err != nil || strings.Contains(Host.TxOps[0], "owner_bytes_day") {
		t.Fatalf("a read's counts are the calls': %v %v", err, Host.TxOps)
	}
}
