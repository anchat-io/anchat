//go:build !wasip1

// What every roster writer shares: the healer that finishes a
// lost revocation purge, the account events that exist only when their write
// landed, and the contact announcement that never meets the host's batch cap.
package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

var (
	storeAcct   = NewFakeAccount("user-1", 0x11)
	storePhone  = NewFakeDevice(storeAcct, "ios-a", 0x21)
	storeTablet = NewFakeDevice(storeAcct, "ios-b", 0x22)
	storeG      = BuildGenesis(storeAcct, storePhone)
	storeV2     = BuildNext(storeAcct, storeG, NextLink{Add: []FakeDevice{storeTablet}, By: &storePhone})
	// v3 revokes the tablet; v4 clears it from the revoked list.
	storeV3 = BuildNext(storeAcct, storeV2, NextLink{Remove: []string{"ios-b"}, By: &storePhone})
	storeV4 = BuildNext(storeAcct, storeV3, NextLink{Clear: []string{"ios-b"}, By: &storePhone})
)

func loadScripted(t *testing.T, batch string) StoredChain {
	t.Helper()
	ResetHost()
	Host.BatchResults = []string{batch}
	c, err := LoadStoredChain("user-1")
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	return c
}

// Finding 3: v3 was stored and its purge lost; v4 then cleared the id. The
// latest link no longer names the tablet, the durable record does not exist,
// and the tablet's credential is still here — it read as registered. The next
// roster write of ANY kind must record and purge it.
func TestHealRevocations_finishesAPurgeAnEarlierWriterLost_evenAfterTheIdWasCleared(t *testing.T) {
	c := loadScripted(t, HeadBatchRecorded(storeAcct.AccountPublicKey(), nil, storeG, storeV2, storeV3, storeV4))
	if got := fmt.Sprint(c.UnrecordedRevocations()); got != "[ios-b]" {
		t.Fatalf("the cumulative set must remember the cleared id; got %s", got)
	}
	Host.TxResults = []string{TxAuto}

	if err := HealRevocations("user-1", &c); err != nil {
		t.Fatalf("heal: %v", err)
	}

	ops := CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials", "DELETE FROM mailboxes")
	if got := ArgsOf(ops, "INTO revoked_devices"); got != fmt.Sprint([]string{"[user-1 ios-b 2026-09-25T12:00:00.000Z]"}) {
		t.Fatalf("the revocation must be recorded with the time its link gave; got %s", got)
	}
	if len(c.UnrecordedRevocations()) != 0 {
		t.Fatal("a healed id is recorded")
	}
	before := len(Host.TxOps)
	if err := HealRevocations("user-1", &c); err != nil || len(Host.TxOps) != before {
		t.Fatalf("a second heal in the same invocation must write nothing (err=%v)", err)
	}
}

func TestHealRevocations_writesNothingWhenEveryRevocationIsRecorded(t *testing.T) {
	c := loadScripted(t, HeadBatch(storeAcct.AccountPublicKey(), storeG, storeV2, storeV3, storeV4))
	if err := HealRevocations("user-1", &c); err != nil {
		t.Fatalf("heal: %v", err)
	}
	if Wrote() {
		t.Fatal("nothing to heal, nothing written")
	}
}

func TestHealRevocations_purgesWhatANewlyStoredLinkRevokes(t *testing.T) {
	c := loadScripted(t, HeadBatch(storeAcct.AccountPublicKey(), storeG, storeV2))
	Host.TxResults = []string{TxAuto}
	if err := HealRevocations("user-1", &c, storeV3); err != nil {
		t.Fatalf("heal: %v", err)
	}
	ops := CommitWith(t, "INTO revoked_devices")
	if got := ArgsOf(ops, "DELETE FROM device_credentials"); got != fmt.Sprint([]string{"[user-1 ios-b]"}) {
		t.Fatalf("got %s", got)
	}
}

// Finding 5: the seq bump and the event are both conditional on the guard, so
// a commit whose guarded write changed nothing writes no event.
func TestAccountEventsOps_everyBumpAndEveryEventCarriesTheGuard(t *testing.T) {
	ops := AccountEventsOps("user-1", []AccountEvent{
		{Type: "a", Data: map[string]interface{}{"x": 1}},
		{Type: "b", Data: map[string]interface{}{"y": 2}},
	}, "EXISTS (SELECT 1 FROM t WHERE k = ?)", "guard-arg")
	var bumps, inserts int
	for _, op := range ops {
		switch {
		case strings.Contains(op.SQL, "UPDATE event_seq"):
			bumps++
		case strings.Contains(op.SQL, "INTO events"):
			inserts++
		default:
			continue
		}
		if !strings.Contains(op.SQL, "EXISTS (SELECT 1 FROM t WHERE k = ?)") {
			t.Fatalf("unguarded: %s", op.SQL)
		}
		if op.Args[len(op.Args)-1] != "guard-arg" {
			t.Fatalf("the guard's args must be the statement's last: %v", op.Args)
		}
	}
	if bumps != 2 || inserts != 2 {
		t.Fatalf("one seq and one event per event; got %d bumps, %d inserts", bumps, inserts)
	}
	if last := ops[len(ops)-1]; last.Kind != DBOpQuery || !strings.Contains(last.SQL, "FROM event_seq") {
		t.Fatalf("the last op reads the seq back: %+v", last)
	}
}

// The wake publishes the events at the seqs they were committed at, and
// writes nothing: it used to allocate a second seq and append a second copy
// of every account event.
func TestWakeAccountEvents_publishesOnlyAtTheCommittedSeqs(t *testing.T) {
	ResetHost()
	events := []AccountEvent{
		{Type: "roster.changed", IDs: map[string]string{"user_id": "user-1"}},
		{Type: "device.join_answered", IDs: map[string]string{"device_id": "d"}},
	}
	WakeAccountEvents("user-1", events, DBOpResult{Rows: []map[string]interface{}{{"next_seq": float64(12)}}})

	if Wrote() || len(Host.Queries) != 0 {
		t.Fatal("a wake must not write or allocate anything")
	}
	if len(Host.Publishes) != 1 {
		t.Fatalf("one batch publish; got %d", len(Host.Publishes))
	}
	var entries []struct {
		Topic   string `json:"topic"`
		DataB64 string `json:"data_base64"`
	}
	if err := json.Unmarshal([]byte(Host.Publishes[0].Data), &entries); err != nil || len(entries) != 2 {
		t.Fatalf("two wakes; got %s (%v)", Host.Publishes[0].Data, err)
	}
	for i, want := range []string{`"seq":11,"type":"roster.changed"`, `"seq":12,"type":"device.join_answered"`} {
		data, _ := decodeB64Any(entries[i].DataB64)
		if !strings.Contains(data, want) {
			t.Fatalf("wake %d: want %s in %s", i, want, data)
		}
	}
}

// Finding 2: an account with more contacts than the host takes statements in
// one batch. The announcement goes in commits of its own, each a handful of
// statements, and a commit that fails is counted, not dropped silently.
func TestRosterAnnouncement_isSentInSmallCommitsAndCountsWhatFailed(t *testing.T) {
	ResetHost()
	topics := make([]string, 0, 120)
	for i := 0; i < 120; i++ {
		topics = append(topics, fmt.Sprintf("user/u%d/feed", i))
	}
	Host.TxResults = []string{TxAuto, `{"committed":false,"code":"UNAVAILABLE","error":"leader lost"}`, TxAuto}

	report := RosterAnnouncement{ContactTopics: topics}.Send("user-1", 4)

	if report.Announced != 70 || report.Failed != 50 {
		t.Fatalf("want 70 announced and 50 failed, got %+v", report)
	}
	if len(Host.TxOps) != 3 {
		t.Fatalf("three commits of at most %d topics; got %d", announceTopicsPerCommit, len(Host.TxOps))
	}
	for i, raw := range Host.TxOps {
		var batch struct {
			Ops []TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(batch.Ops) > 10 {
			t.Fatalf("commit %d holds %d statements; the host takes 100 and this must stay far below", i, len(batch.Ops))
		}
	}
	var woken int
	for _, p := range Host.Publishes {
		var entries []json.RawMessage
		if err := json.Unmarshal([]byte(p.Data), &entries); err != nil {
			t.Fatalf("decode publish: %v", err)
		}
		woken += len(entries)
	}
	if woken != 70 {
		t.Fatalf("only what committed is woken; got %d wakes", woken)
	}
}

func decodeB64Any(s string) (string, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	return string(b), err
}

// The roster row's `created_at` is the link's signed day, never a time the
// client sent or the moment the server wrote it: `roster.fetch` serves it to
// any signed-in caller.
func TestRosterRowOp_datesTheRowByTheLinksIssuedAt(t *testing.T) {
	link := storeG
	for _, guard := range []string{"", "1 = 1"} {
		op := RosterRowOp(storeAcct.UserID, link, "blob", guard)
		if got := op.Args[5]; got != link.IssuedAt {
			t.Fatalf("guard %q: created_at = %v, want the link's issued_at %q", guard, got, link.IssuedAt)
		}
	}
}
