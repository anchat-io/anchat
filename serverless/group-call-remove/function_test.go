//go:build !wasip1

// group-call.remove on a call-cap socket: refused by name before the commit,
// the commit the builder's, answered with the call's state; no id ever logged.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	call   = strings.Repeat("a1", 16)
	seat   = strings.Repeat("b1", 16)
	target = strings.Repeat("b3", 16)
	capID  = strings.Repeat("c1", 16)
	clock  = int64(1_800_000_000_000)
)

func body(extra map[string]interface{}) string {
	m := map[string]interface{}{"call_id": call, "seat_id": seat, "target_seat_id": target,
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
		for _, id := range []string{call, seat, target, capID} {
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
	c := oh.GroupCallRemoveOps(call, seat, target, capID, clock/1000)
	oh.Host.TxResults = []string{oh.SeatTxResult(c, "",
		`{"call_id":"`+call+`","version":4,"ended_s":null,"end_reason":null,"host_seat_id":"`+seat+`"}`,
		`[{"seat_id":"`+seat+`","state":"joined","left_reason":null,"join_seq":1,"removed":0},`+
			`{"seat_id":"`+target+`","state":"gone","left_reason":"LEFT","join_seq":3,"removed":1}]`, "")}
	out := run(t, body(nil))
	// The host seat and the removed one, named in the state; nothing of a person.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"host_seat_id":"`+seat+`"`) ||
		!strings.Contains(out, `"removed":true`) {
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
		{"call id", map[string]interface{}{"call_id": "x"}, "VALIDATION_FAILED"},
		{"seat id", map[string]interface{}{"seat_id": "x"}, "VALIDATION_FAILED"},
		{"target", map[string]interface{}{"target_seat_id": "x"}, "VALIDATION_FAILED"},
		{"no target", map[string]interface{}{"target_seat_id": nil}, "VALIDATION_FAILED"},
		// MUTATION: the host removes itself — the call's one remover gone by its own op.
		{"itself", map[string]interface{}{"target_seat_id": seat}, "VALIDATION_FAILED"},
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

func TestOp_aNonHostIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	c := oh.GroupCallRemoveOps(call, seat, target, capID, clock/1000)
	oh.Host.TxResults = []string{oh.SeatTxResult(c, "SEAT_REFUSED:not_host",
		`{"call_id":"`+call+`","version":4,"ended_s":null,"end_reason":null}`, `[]`, "")}
	out := run(t, body(nil))
	if !strings.Contains(out, `"code":"SEAT_REFUSED"`) || !strings.Contains(out, `"reason":"not_host"`) ||
		strings.Contains(out, `"state"`) {
		t.Fatalf("refused by name, nothing of the call: %s", out)
	}
}
