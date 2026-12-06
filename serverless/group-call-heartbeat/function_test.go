//go:build !wasip1

// group-call.heartbeat on a call-cap socket: refused by name before the
// commit, the commit the builder's, answered with the call's state; no id ever
// logged.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	call   = strings.Repeat("a1", 16)
	seat   = strings.Repeat("b2", 16)
	capID  = strings.Repeat("c2", 16)
	secret = strings.Repeat("22", 32)
	clock  = int64(1_800_000_000_000)
)

func body(extra map[string]interface{}) string {
	m := map[string]interface{}{"call_id": call, "seat_id": seat,
		"__cap": map[string]interface{}{"cap_id": capID, "resource": oh.CallCapResourcePrefix + strings.Repeat("e", 32),
			"expires_at": clock/1000 + oh.CallCapTTLSeconds}}
	for k, v := range extra {
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func run(t *testing.T, b string) string {
	t.Helper()
	out := oh.RunMain(t, main, b)
	for _, l := range oh.Host.Logs {
		for _, id := range []string{call, seat, capID, secret} {
			if strings.Contains(l, id) {
				t.Fatalf("a log line names an id: %s", l)
			}
		}
	}
	return out
}

func TestOp_commitsTheBuildersStatementsAndAnswersTheState(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	c := oh.GroupCallHeartbeatOps(call, seat, capID, clock/1000)
	oh.Host.TxResults = []string{oh.SeatTxResult(c, "", `{"call_id":"`+call+`","version":2,"ended_s":null,"end_reason":null}`,
		`[{"seat_id":"`+seat+`","state":"joined","left_reason":null,"join_seq":1}]`, "")}
	out := run(t, body(nil))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"version":2`) {
		t.Fatalf("the state: %s", out)
	}
	if got := string(oh.LastTxOps(t)); got != string(oh.SeatOpsJSON(t, c)) {
		t.Fatalf("the builder's commit:\n%s\n%s", got, oh.SeatOpsJSON(t, c))
	}
}

func TestOp_refusedBeforeTheCommit(t *testing.T) {
	for _, c := range []struct {
		name  string
		extra map[string]interface{}
		code  string
	}{
		// MUTATION: a seat op served on a credential or door socket.
		{"no cap", map[string]interface{}{"__cap": nil}, "SEAT_OP_NEEDS_CAP_SOCKET"},
		{"a door's grant", map[string]interface{}{"__cap": map[string]interface{}{"cap_id": capID, "resource": "d1." + strings.Repeat("d", 32), "expires_at": clock/1000 + 99999}}, "SEAT_OP_NEEDS_CAP_SOCKET"},
		{"call id", map[string]interface{}{"call_id": "x"}, "VALIDATION_FAILED"},
		{"seat id", map[string]interface{}{"seat_id": "x"}, "VALIDATION_FAILED"},
	} {
		oh.ResetHost()
		oh.Host.ClockMs = clock
		out := run(t, body(c.extra))
		if !strings.Contains(out, `"code":"`+c.code+`"`) {
			t.Fatalf("%s: %s", c.name, out)
		}
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: nothing committed", c.name)
		}
	}
}

// An ended call answers CONFLICT call_not_live with the state: its end and why.
func TestHeartbeat_anEndedCallIsToldWithItsEnd(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	c := oh.GroupCallHeartbeatOps(call, seat, capID, clock/1000)
	oh.Host.TxResults = []string{oh.SeatTxResult(c, "CONFLICT:call_not_live",
		`{"call_id":"`+call+`","version":5,"ended_s":1800000000,"end_reason":"EMPTY"}`, "", "")}
	out := run(t, body(nil))
	if !strings.Contains(out, `"reason":"call_not_live"`) || !strings.Contains(out, `"end_reason":"EMPTY"`) {
		t.Fatalf("the end: %s", out)
	}
}
