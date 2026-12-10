//go:build !wasip1

// Group calls on anonymous seats: a seat op is one
// commit whose verdict is recorded first and answered by name; nothing names a
// person or a device; the statements are shared vectors
// (tests/vectors/group-call-seats-ops.json) that tests/specs/group-calls-sql
// EXECUTES on a real SQLite — the end rule, the reaper, SEAT_TAKEN, the cap
// binding and the four-seat bound are held there.
package oramahost

import (
	"encoding/json"
	"strings"
	"testing"
)

const testSeatNow = int64(1_800_000_000)

var (
	tCall1  = strings.Repeat("a1", 16)
	tCall2  = strings.Repeat("a2", 16)
	tOrigin = strings.Repeat("0f", 32)
	tSeatA  = strings.Repeat("b1", 16)
	tSeatB  = strings.Repeat("b2", 16)
	tSeatC  = strings.Repeat("b3", 16)
	tSeatD  = strings.Repeat("b4", 16)
	tSeatB2 = strings.Repeat("b5", 16)
	tSeatE  = strings.Repeat("b6", 16)
	tCapA   = strings.Repeat("c1", 16)
	tCapB   = strings.Repeat("c2", 16)
	tCapC   = strings.Repeat("c3", 16)
	tCapC2  = strings.Repeat("c4", 16)
	tCapD   = strings.Repeat("c5", 16)
	tCapB2  = strings.Repeat("c6", 16)
	tSecA   = strings.Repeat("11", 32)
	tSecB   = strings.Repeat("22", 32)
	tSecC   = strings.Repeat("33", 32)
	tSecD   = strings.Repeat("44", 32)
	tSecE   = strings.Repeat("55", 32)
	tWrong  = strings.Repeat("99", 32)
)

func tHash(t *testing.T, secret string) string {
	t.Helper()
	h, ok := SeatSecretHash(secret)
	if !ok {
		t.Fatalf("not a secret: %s", secret)
	}
	return h
}

func tCreate(t *testing.T, call, mineSeat, mineSecret, capID string, nowS int64, others ...[2]string) *SeatCommit {
	t.Helper()
	return tCreateHosted(t, "", call, mineSeat, mineSecret, capID, nowS, others...)
}

func tCreateHosted(t *testing.T, host, call, mineSeat, mineSecret, capID string, nowS int64, others ...[2]string) *SeatCommit {
	t.Helper()
	var req GroupCallCreateRequest
	req.HostSeatID = host
	req.CallID, req.OriginTag, req.Media = call, tOrigin, "VIDEO"
	req.Mine.SeatID, req.Mine.Secret = mineSeat, mineSecret
	for _, o := range others {
		req.Seats = append(req.Seats, GroupCallNewSeat{SeatID: o[0], SecretHash: tHash(t, o[1])})
	}
	return GroupCallCreateOps(req, tHash(t, mineSecret), capID, nowS)
}

func TestSeatSecretHash_isTheSHA256OfTheSecretsBytes(t *testing.T) {
	// SHA-256 of 32 zero bytes.
	got, ok := SeatSecretHash(strings.Repeat("00", 32))
	if !ok || got != "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925" {
		t.Fatalf("SeatSecretHash = %q %v", got, ok)
	}
	// MUTATION: the hex text hashed instead of its bytes, or any length taken.
	for _, bad := range []string{"", strings.Repeat("0", 63), strings.Repeat("A", 64), strings.Repeat("0", 66)} {
		if _, ok := SeatSecretHash(bad); ok {
			t.Fatalf("%q is no secret", bad)
		}
	}
}

func TestCallCapIDOfResource_onlyAPoolResource(t *testing.T) {
	id := strings.Repeat("e", 32)
	if CallCapIDOfResource(CallCapResourcePrefix+id) != id {
		t.Fatal("a pool resource names its id")
	}
	// MUTATION: a door read as a call cap — a door socket would reach the seats.
	for _, r := range []string{"d1." + id, "c1.pool." + id[:31], "c1.pool." + strings.ToUpper(id), "c1." + id} {
		if CallCapIDOfResource(r) != "" {
			t.Fatalf("%q is not a call cap", r)
		}
	}
	if GrantCallCapID(CallCapGrant{CapID: "x", Resource: CallCapResourcePrefix + id}) != "" {
		t.Fatal("a grant whose cap id is not hex is refused")
	}
}

func TestValidNewSeats(t *testing.T) {
	h := strings.Repeat("ab", 32)
	ok1 := []GroupCallNewSeat{{tSeatB, h}, {tSeatC, h}}
	if _, ok := ValidNewSeats(ok1, 3, tSeatA); !ok {
		t.Fatal("two distinct seats")
	}
	for _, c := range []struct {
		seats  []GroupCallNewSeat
		reason string
	}{
		{nil, "seats"},
		{[]GroupCallNewSeat{{tSeatB, h}, {tSeatC, h}, {tSeatD, h}, {tSeatE, h}}, "group_call_full"},
		// MUTATION: a seat drawn twice, or the adder's own id again.
		{[]GroupCallNewSeat{{tSeatB, h}, {tSeatB, h}}, "seats"},
		{[]GroupCallNewSeat{{tSeatA, h}}, "seats"},
		{[]GroupCallNewSeat{{tSeatB, "short"}}, "seats"},
	} {
		if reason, ok := ValidNewSeats(c.seats, 3, tSeatA); ok || reason != c.reason {
			t.Fatalf("%v: %q %v", c.seats, reason, ok)
		}
	}
}

// Every op's changes hold only on the verdict; nothing it writes or reads names
// a user or a device.
func TestSeatOps_everyChangeHoldsOnTheVerdictAndNamesNobody(t *testing.T) {
	commits := map[string]*SeatCommit{
		"create":    tCreate(t, tCall1, tSeatA, tSecA, tCapA, testSeatNow, [2]string{tSeatB, tSecB}),
		"add":       GroupCallAddOps(tCall1, tSeatA, []GroupCallNewSeat{{tSeatD, tHash(t, tSecD)}}, tCapA, testSeatNow),
		"join":      GroupCallJoinOps(tCall1, tSeatB, tHash(t, tSecB), tCapB, testSeatNow),
		"decline":   GroupCallDeclineOps(tCall1, tSeatB, tHash(t, tSecB), tCapB, testSeatNow),
		"leave":     GroupCallLeaveOps(tCall1, tSeatB, tCapB, testSeatNow),
		"heartbeat": GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, testSeatNow),
		"remove":    GroupCallRemoveOps(tCall1, tSeatA, tSeatC, tCapA, testSeatNow),
	}
	for name, c := range commits {
		if c.Ops[1].SQL[:len("INSERT INTO commit_marks")] != "INSERT INTO commit_marks" {
			t.Fatalf("%s: the verdict is recorded before anything changes", name)
		}
		for i, op := range c.Ops {
			sql := op.SQL
			if names := strings.ReplaceAll(sql, "caller_user_id", ""); strings.Contains(names, "user_id") || strings.Contains(names, "device_id") {
				t.Fatalf("%s: a statement names a person or a device: %s", name, sql)
			}
			isChange := op.Kind == DBOpExec && (strings.Contains(sql, "group_calls") || strings.Contains(sql, "group_call_seats")) &&
				!strings.HasPrefix(strings.TrimSpace(sql), "INSERT INTO commit_marks")
			// MUTATION: a change that does not hold on the verdict — a refused
			// op writes anyway.
			if isChange && !strings.Contains(sql, "topic = ''") {
				t.Fatalf("%s: op %d changes the call without the verdict: %s", name, i, sql)
			}
		}
		last := c.Ops[len(c.Ops)-1].SQL
		if !strings.HasPrefix(last, "DELETE FROM commit_marks") {
			t.Fatalf("%s: the mark is removed last", name)
		}
		if len(c.Ops) > MaxBatchOps {
			t.Fatalf("%s: %d statements", name, len(c.Ops))
		}
	}
}

func runSeat(t *testing.T, c *SeatCommit, result string) map[string]interface{} {
	t.Helper()
	ResetHost()
	Host.TxResults = []string{result}
	out := captureAck(t, func() { RunSeatCommit("group-call-x", c) })
	var ack map[string]interface{}
	if err := json.Unmarshal([]byte(out), &ack); err != nil {
		t.Fatalf("ack %q: %v", out, err)
	}
	for _, l := range Host.Logs {
		for _, id := range []string{tCall1, tSeatA, tSeatB, tCapA, tCapB} {
			if strings.Contains(l, id) {
				t.Fatalf("a log line names an id: %s", l)
			}
		}
	}
	return ack
}

const (
	tCallRow  = `{"call_id":"` + "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1" + `","version":3,"ended_s":null,"end_reason":null}`
	tEndedRow = `{"call_id":"` + "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1" + `","version":5,"ended_s":1800000009,"end_reason":"EMPTY"}`
	tSeatRows = `[{"seat_id":"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1","state":"joined","left_reason":null,"join_seq":1},{"seat_id":"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2","state":"gone","left_reason":"SILENT","join_seq":2}]`
)

func TestRunSeatCommit_answersTheStateOnSuccessAndOnAnOKVerdict(t *testing.T) {
	c := GroupCallAddOps(tCall1, tSeatA, []GroupCallNewSeat{{tSeatD, tHash(t, tSecD)}}, tCapA, testSeatNow)
	for _, verdict := range []string{"", "OK:unchanged"} {
		ack := runSeat(t, c, SeatTxResult(c, verdict, tCallRow, tSeatRows, ""))
		res, _ := ack["result"].(map[string]interface{})
		if ack["ok"] != true || res["version"] != float64(3) || res["ended"] != false {
			t.Fatalf("%q: the state: %v", verdict, ack)
		}
		seats, _ := res["seats"].([]interface{})
		if len(seats) != 2 {
			t.Fatalf("every seat: %v", res)
		}
		s1 := seats[1].(map[string]interface{})
		if s1["left_reason"] != "SILENT" || s1["join_seq"] != float64(2) {
			t.Fatalf("a seat's state: %v", s1)
		}
		// MUTATION: a seat's person or device in the state.
		if _, has := s1["user_id"]; has {
			t.Fatalf("a seat names nobody: %v", s1)
		}
	}
}

// A heartbeat, a leave or a decline answered as it stands for a seat that is not
// joined names that seat alone; a joined seat, and every op's success, read it all.
func TestRunSeatCommit_aSeatNotJoinedReadsOnlyItself(t *testing.T) {
	rows := func(bState, bReason string) string {
		return `[{"seat_id":"` + tSeatA + `","state":"joined","left_reason":null,"join_seq":1},` +
			`{"seat_id":"` + tSeatB + `","state":"` + bState + `","left_reason":` + bReason + `,"join_seq":2},` +
			`{"seat_id":"` + tSeatC + `","state":"ringing","left_reason":null,"join_seq":0}]`
	}
	seatsOf := func(ack map[string]interface{}) []string {
		res, _ := ack["result"].(map[string]interface{})
		var out []string
		for _, x := range res["seats"].([]interface{}) {
			out = append(out, x.(map[string]interface{})["seat_id"].(string))
		}
		return out
	}
	for name, c := range map[string]*SeatCommit{
		"heartbeat": GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, testSeatNow),
		"leave":     GroupCallLeaveOps(tCall1, tSeatB, tCapB, testSeatNow),
		"decline":   GroupCallDeclineOps(tCall1, tSeatB, tHash(t, tSecB), tCapB, testSeatNow),
	} {
		// MUTATION: the whole call answered — a former party reads who joins and leaves.
		got := seatsOf(runSeat(t, c, SeatTxResult(c, "OK:unchanged", tCallRow, rows("gone", `"LEFT"`), "")))
		if len(got) != 1 || got[0] != tSeatB {
			t.Fatalf("%s: a seat gone reads only itself: %v", name, got)
		}
		if got := seatsOf(runSeat(t, c, SeatTxResult(c, "OK:unchanged", tCallRow, rows("joined", "null"), ""))); len(got) != 3 {
			t.Fatalf("%s: a joined seat reads the call: %v", name, got)
		}
		// MUTATION: trimmed on an 'OK:' verdict only — a leave that applied reads the call once more.
		if got := seatsOf(runSeat(t, c, SeatTxResult(c, "", tCallRow, rows("gone", `"LEFT"`), ""))); len(got) != 1 || got[0] != tSeatB {
			t.Fatalf("%s: a seat gone by the op's own change reads only itself: %v", name, got)
		}
		if got := seatsOf(runSeat(t, c, SeatTxResult(c, "", tCallRow, rows("joined", "null"), ""))); len(got) != 3 {
			t.Fatalf("%s: a joined seat's success reads the call: %v", name, got)
		}
	}
}

// An add refused because the call ended answers the former party its own seat alone.
func TestRunSeatCommit_anAddOnAnEndedCallReadsOnlyItsOwnSeat(t *testing.T) {
	c := GroupCallAddOps(tCall1, tSeatB, []GroupCallNewSeat{{tSeatD, tHash(t, tSecD)}}, tCapB, testSeatNow)
	rows := `[{"seat_id":"` + tSeatA + `","state":"gone","left_reason":"ENDED","join_seq":1},` +
		`{"seat_id":"` + tSeatB + `","state":"gone","left_reason":"ENDED","join_seq":2}]`
	_, d := seatRefusal(t, runSeat(t, c, SeatTxResult(c, "CONFLICT:call_not_live", tEndedRow, rows, "")))
	st, _ := d["state"].(map[string]interface{})
	seats, _ := st["seats"].([]interface{})
	// MUTATION: no own seat on the add — the final state of the whole call to a former party.
	if len(seats) != 1 || seats[0].(map[string]interface{})["seat_id"] != tSeatB {
		t.Fatalf("its own seat alone: %v", d)
	}
}

// The beat's ring rule waits the ring window and a grace; the reaper's does not.
func TestGroupCallHeartbeatOps_theRingRuleHasAGrace(t *testing.T) {
	c := GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, testSeatNow)
	want := testSeatNow - GroupCallRingSeconds - GroupCallBeatRingGraceSeconds
	for _, op := range c.Ops {
		if strings.Contains(op.SQL, "left_reason = 'MISSED'") {
			// MUTATION: the reaper's cut — a beat just past 30 s cuts a ring short.
			if op.Args[0] != want {
				t.Fatalf("the beat's ring cut %v, want %d", op.Args[0], want)
			}
			return
		}
	}
	t.Fatal("no ring rule in the beat")
}

func seatRefusal(t *testing.T, ack map[string]interface{}) (string, map[string]interface{}) {
	t.Helper()
	e, _ := ack["error"].(map[string]interface{})
	if ack["ok"] != false || e == nil {
		t.Fatalf("not a refusal: %v", ack)
	}
	d, _ := e["details"].(map[string]interface{})
	return e["code"].(string), d
}

func TestRunSeatCommit_refusalsByName(t *testing.T) {
	c := GroupCallJoinOps(tCall1, tSeatB, tHash(t, tSecB), tCapB, testSeatNow)
	// A seat not proven: one name, and nothing of the call.
	code, d := seatRefusal(t, runSeat(t, c, SeatTxResult(c, "SEAT_REFUSED:seat", tCallRow, tSeatRows, "")))
	// MUTATION: the state handed to whoever names a call id.
	if code != "SEAT_REFUSED" || d["state"] != nil {
		t.Fatalf("SEAT_REFUSED, no state: %s %v", code, d)
	}
	// Proven, refused: the state rides along.
	for _, v := range []string{"SEAT_TAKEN:seat_taken", "CONFLICT:call_not_live", "CONFLICT:seat_gone", "GROUP_CALL_FULL:group_call_full"} {
		code, d := seatRefusal(t, runSeat(t, c, SeatTxResult(c, v, tEndedRow, tSeatRows, "")))
		want, reason, _ := strings.Cut(v, ":")
		if code != want || d["reason"] != reason || d["state"] == nil {
			t.Fatalf("%s: %s %v", v, code, d)
		}
	}
	code, d = seatRefusal(t, runSeat(t, c, SeatTxResult(c, "CONFLICT:call_cap_used", tCallRow, tSeatRows, "")))
	if code != "CONFLICT" || d["reason"] != "call_cap_used" || d["state"] != nil {
		t.Fatalf("call_cap_used: %s %v", code, d)
	}
}

func TestRunSeatCommit_aLostEscalationNamesTheWinnerAndNothingElse(t *testing.T) {
	c := tCreate(t, tCall2, tSeatB2, tSecB, tCapB2, testSeatNow, [2]string{tSeatE, tSecE})
	code, d := seatRefusal(t, runSeat(t, c, SeatTxResult(c, "CONFLICT:origin_call_escalated", "", "[]", tCall1)))
	// MUTATION: the winner's state handed over — its seats to a call not yet joined.
	if code != "CONFLICT" || d["reason"] != "origin_call_escalated" || d["call_id"] != tCall1 || d["state"] != nil {
		t.Fatalf("the winner: %s %v", code, d)
	}
	// A call id another adder holds: refused, its state never shown.
	code, d = seatRefusal(t, runSeat(t, c, SeatTxResult(c, "CONFLICT:call_id_taken", tCallRow, tSeatRows, "")))
	if code != "CONFLICT" || d["state"] != nil {
		t.Fatalf("call_id_taken: %s %v", code, d)
	}
}

func TestRunSeatCommit_overTheCapsBudgetIsRetryableWithAWait(t *testing.T) {
	c := GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, testSeatNow)
	ResetHost()
	Host.TxResults = []string{SeatTxResult(c, "RATE_LIMITED:call_cap_ops_budget", tCallRow, tSeatRows, "")}
	Host.QueryResults = []string{`{"rows":[]}`}
	out := captureAck(t, func() { RunSeatCommit("group-call-heartbeat", c) })
	var ack map[string]interface{}
	_ = json.Unmarshal([]byte(out), &ack)
	code, d := seatRefusal(t, ack)
	e := ack["error"].(map[string]interface{})
	if code != "RATE_LIMITED" || d["reason"] != ReasonCallCapOpsBudget || d["retry_after"] == nil || e["retryable"] != true {
		t.Fatalf("budget: %v", ack)
	}
}

func TestRunSeatCommit_anUnreadVerdictIsNotASuccess(t *testing.T) {
	c := GroupCallLeaveOps(tCall1, tSeatB, tCapB, testSeatNow)
	ResetHost()
	Host.TxResults = []string{`{"committed":true,"results":[]}`}
	out := captureAck(t, func() { RunSeatCommit("group-call-leave", c) })
	if !strings.Contains(out, "STORAGE_ERROR") {
		t.Fatalf("a commit whose verdict was not read: %s", out)
	}
}

// A beat applies the reaper's seat rules to its own call only, after its own
// stamp, and every change holds on its verdict.
func TestGroupCallHeartbeatOps_appliesTheSeatRulesToItsOwnCall(t *testing.T) {
	c := GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, testSeatNow)
	var stamp, silent, missed, bump = -1, -1, -1, -1
	for i, op := range c.Ops {
		switch {
		case strings.Contains(op.SQL, "SET last_beat_s = ?"):
			stamp = i
		case strings.Contains(op.SQL, "left_reason = 'SILENT'"):
			silent = i
		case strings.Contains(op.SQL, "left_reason = 'MISSED'"):
			missed = i
		case strings.Contains(op.SQL, "SET version = version + 1"):
			bump = i
		}
		if strings.Contains(op.SQL, "left_reason = 'SILENT'") || strings.Contains(op.SQL, "left_reason = 'MISSED'") ||
			strings.Contains(op.SQL, "SET version = version + 1") {
			// MUTATION: the call filter dropped — one beat reaps every call.
			if !strings.Contains(op.SQL, "call_id = ?") || op.Args[len(op.Args)-3] != tCall1 {
				t.Fatalf("op %d is not held to its own call: %s %v", i, op.SQL, op.Args)
			}
		}
	}
	if stamp < 0 || bump < stamp || missed < bump || silent < bump {
		t.Fatalf("the stamp, then the bump, then the rules: %d %d %d %d", stamp, bump, missed, silent)
	}
	// MUTATION: the bump unconditional — every beat moves the version.
	if !strings.Contains(c.Ops[bump].SQL, "EXISTS (SELECT 1 FROM group_call_seats s") {
		t.Fatalf("the bump holds on a seat due: %s", c.Ops[bump].SQL)
	}
}

func TestGroupCallReapOps_oneCommitNamingNobody(t *testing.T) {
	ops, r := GroupCallReapOps(testSeatNow)
	if len(ops) > MaxBatchOps || r.Missed == 0 || r.Deleted == 0 {
		t.Fatalf("%d ops, reads %+v", len(ops), r)
	}
	for _, op := range ops {
		names := strings.ReplaceAll(op.SQL, "caller_user_id", "")
		if strings.Contains(names, "user_id") || strings.Contains(names, "device_id") || strings.Contains(names, "revoked_devices") {
			t.Fatalf("the reaper names nobody: %s", op.SQL)
		}
	}
	// MUTATION: the version not bumped first — a device reading a heartbeat
	// misses the reap.
	if !strings.Contains(ops[0].SQL, "SET version = version + 1") {
		t.Fatalf("the bump first: %s", ops[0].SQL)
	}
}

// The vectors tests/specs/group-calls-sql EXECUTES, in the order a call lives:
// WRITE_GROUP_CALL_VECTORS=1 go test -count=1 -run TestGroupCallSeats_Vectors .
func TestGroupCallSeats_Vectors(t *testing.T) {
	now := testSeatNow
	vec := func(name string, c *SeatCommit) GroupCallVector {
		return GroupCallVector{Name: name, Ops: SeatOpsJSON(t, c)}
	}
	reap := func(name string, nowS int64) GroupCallVector {
		ops, _ := GroupCallReapOps(nowS)
		raw, err := json.Marshal(ops)
		if err != nil {
			t.Fatal(err)
		}
		return GroupCallVector{Name: name, Ops: raw}
	}
	h := func(s string) string { return tHash(t, s) }
	vectors := []GroupCallVector{
		vec("create: A escalates on capA, ringing B and C",
			tCreate(t, tCall1, tSeatA, tSecA, tCapA, now, [2]string{tSeatB, tSecB}, [2]string{tSeatC, tSecC})),
		vec("create: A escalates on capA as the host, ringing B and C",
			tCreateHosted(t, tSeatA, tCall1, tSeatA, tSecA, tCapA, now, [2]string{tSeatB, tSecB}, [2]string{tSeatC, tSecC})),
		vec("create: A escalates on capA with B the host, ringing B and C",
			tCreateHosted(t, tSeatB, tCall1, tSeatA, tSecA, tCapA, now, [2]string{tSeatB, tSecB}, [2]string{tSeatC, tSecC})),
		vec("create: B escalates the same 1:1 call on capB2",
			tCreate(t, tCall2, tSeatB2, tSecB, tCapB2, now+1, [2]string{tSeatE, tSecE})),
		vec("join: B on capB", GroupCallJoinOps(tCall1, tSeatB, h(tSecB), tCapB, now+2)),
		vec("join: B with a wrong secret", GroupCallJoinOps(tCall1, tSeatB, h(tWrong), tCapB, now+2)),
		vec("join: C on capC", GroupCallJoinOps(tCall1, tSeatC, h(tSecC), tCapC, now+3)),
		vec("join: C on capC2 at once", GroupCallJoinOps(tCall1, tSeatC, h(tSecC), tCapC2, now+10)),
		vec("join: C on capC2 after 30 s", GroupCallJoinOps(tCall1, tSeatC, h(tSecC), tCapC2, now+30)),
		vec("join: B on capA", GroupCallJoinOps(tCall1, tSeatB, h(tSecB), tCapA, now+2)),
		vec("join: B again on capB after 120 s", GroupCallJoinOps(tCall1, tSeatB, h(tSecB), tCapB, now+120)),
		vec("add: A adds D on capA", GroupCallAddOps(tCall1, tSeatA, []GroupCallNewSeat{{tSeatD, h(tSecD)}}, tCapA, now+4)),
		vec("add: A adds E on capA", GroupCallAddOps(tCall1, tSeatA, []GroupCallNewSeat{{tSeatE, h(tSecE)}}, tCapA, now+5)),
		vec("add: B's seat on capA", GroupCallAddOps(tCall1, tSeatB, []GroupCallNewSeat{{tSeatE, h(tSecE)}}, tCapA, now+5)),
		vec("add: A re-adds the seat id of C", GroupCallAddOps(tCall1, tSeatA, []GroupCallNewSeat{{tSeatC, h(tSecE)}}, tCapA, now+5)),
		vec("decline: D on capD", GroupCallDeclineOps(tCall1, tSeatD, h(tSecD), tCapD, now+6)),
		vec("decline: B on capB", GroupCallDeclineOps(tCall1, tSeatB, h(tSecB), tCapB, now+6)),
		vec("heartbeat: B on capB", GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, now+7)),
		vec("heartbeat: B on capC", GroupCallHeartbeatOps(tCall1, tSeatB, tCapC, now+7)),
		vec("heartbeat: B on capB after 40 s", GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, now+40)),
		vec("heartbeat: B on capB after 100 s", GroupCallHeartbeatOps(tCall1, tSeatB, tCapB, now+100)),
		vec("remove: A removes C on capA", GroupCallRemoveOps(tCall1, tSeatA, tSeatC, tCapA, now+8)),
		vec("remove: A removes B on capA", GroupCallRemoveOps(tCall1, tSeatA, tSeatB, tCapA, now+8)),
		vec("remove: A removes D on capA", GroupCallRemoveOps(tCall1, tSeatA, tSeatD, tCapA, now+8)),
		vec("remove: A removes itself on capA", GroupCallRemoveOps(tCall1, tSeatA, tSeatA, tCapA, now+8)),
		vec("remove: B removes C on capB", GroupCallRemoveOps(tCall1, tSeatB, tSeatC, tCapB, now+8)),
		vec("remove: B removes C on capA", GroupCallRemoveOps(tCall1, tSeatB, tSeatC, tCapA, now+8)),
		vec("leave: A on capA", GroupCallLeaveOps(tCall1, tSeatA, tCapA, now+8)),
		vec("leave: B on capB", GroupCallLeaveOps(tCall1, tSeatB, tCapB, now+8)),
		vec("leave: C on capC", GroupCallLeaveOps(tCall1, tSeatC, tCapC, now+8)),
		reap("reap at +40 s", now+40),
		reap("reap at +100 s", now+100),
		reap("reap at +12 h 1 s", now+GroupCallSweepSeconds+1),
		reap("reap at +12 h 11 min", now+GroupCallSweepSeconds+GroupCallKeepEndedSeconds+60),
	}
	CheckVectors(t, "group-call-seats-ops.json", "WRITE_GROUP_CALL_VECTORS", vectors)
}
