//go:build !wasip1

// group-call.create on a call-cap socket: refused by name before the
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
	m := map[string]interface{}{"call_id": call, "origin_tag": strings.Repeat("0f", 32), "media": "AUDIO",
		"mine":  map[string]string{"seat_id": seat, "secret": secret},
		"seats": []map[string]string{{"seat_id": strings.Repeat("b4", 16), "secret_hash": strings.Repeat("44", 32)}},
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
	c := func() *oh.SeatCommit {
		var req oh.GroupCallCreateRequest
		req.CallID, req.OriginTag, req.Media = call, strings.Repeat("0f", 32), "AUDIO"
		req.Mine.SeatID, req.Mine.Secret = seat, secret
		req.Seats = []oh.GroupCallNewSeat{{SeatID: strings.Repeat("b4", 16), SecretHash: strings.Repeat("44", 32)}}
		h, _ := oh.SeatSecretHash(secret)
		return oh.GroupCallCreateOps(req, h, capID, clock/1000)
	}()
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
		{"origin tag", map[string]interface{}{"origin_tag": "x"}, "VALIDATION_FAILED"},
		{"media", map[string]interface{}{"media": "TEXT"}, "VALIDATION_FAILED"},
		{"mine", map[string]interface{}{"mine": map[string]string{"seat_id": seat, "secret": "x"}}, "VALIDATION_FAILED"},
		{"no other seat", map[string]interface{}{"seats": []map[string]string{}}, "VALIDATION_FAILED"},
		{"five seats", map[string]interface{}{"seats": []map[string]string{
			{"seat_id": strings.Repeat("b4", 16), "secret_hash": strings.Repeat("44", 32)},
			{"seat_id": strings.Repeat("b5", 16), "secret_hash": strings.Repeat("44", 32)},
			{"seat_id": strings.Repeat("b6", 16), "secret_hash": strings.Repeat("44", 32)},
			{"seat_id": strings.Repeat("b7", 16), "secret_hash": strings.Repeat("44", 32)}}}, "GROUP_CALL_FULL"},
		{"a host outside its seats", map[string]interface{}{"host_seat_id": strings.Repeat("b9", 16)}, "VALIDATION_FAILED"},
		{"expiring cap", map[string]interface{}{"__cap": map[string]interface{}{"cap_id": capID, "resource": oh.CallCapResourcePrefix + strings.Repeat("e", 32),
			"expires_at": clock/1000 + oh.CallCapJoinMinSeconds - 1}}, "VALIDATION_FAILED"},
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

// The other party escalated first: the winner's call id, nothing of its state.
func TestCreate_aLostEscalationIsToldTheWinner(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	var req oh.GroupCallCreateRequest
	req.CallID, req.OriginTag, req.Media = call, strings.Repeat("0f", 32), "AUDIO"
	req.Mine.SeatID, req.Mine.Secret = seat, secret
	req.Seats = []oh.GroupCallNewSeat{{SeatID: strings.Repeat("b4", 16), SecretHash: strings.Repeat("44", 32)}}
	h, _ := oh.SeatSecretHash(secret)
	c := oh.GroupCallCreateOps(req, h, capID, clock/1000)
	winner := strings.Repeat("a9", 16)
	oh.Host.TxResults = []string{oh.SeatTxResult(c, "CONFLICT:origin_call_escalated", "", "", winner)}
	out := run(t, body(nil))
	if !strings.Contains(out, `"reason":"origin_call_escalated"`) || !strings.Contains(out, `"call_id":"`+winner+`"`) ||
		strings.Contains(out, `"state"`) {
		t.Fatalf("the winner: %s", out)
	}
}
