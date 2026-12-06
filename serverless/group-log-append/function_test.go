//go:build !wasip1

package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// group-log-append end to end through its main: a member's entry signed by its
// token of the set, paid with a GENUINE write token of the day, lands; the same
// token spent is GLOG_BUDGET. The rules themselves are oramahost's
// (glog_test.go, glog_handlers_test.go).
func TestAppend_aMembersEntryLandsOnAGenuineToken(t *testing.T) {
	seed := bytes.Repeat([]byte{0xab}, 32) // GlogTestSecrets' GLOG_OPRF_SEED
	day := oh.GlogDayOf(adapterClock)
	token, admin, owner := oh.GlogTestKey(1), oh.GlogTestKey(2), oh.GlogTestKey(3)
	logID := oh.GlogTestLogID(7)
	tail := bytes.Repeat([]byte{0x44}, 32)
	e := oh.GlogBuild(oh.GlogClear{V: 1, LogID: logID, Rev: 5, PrevHash: tail, Nonce: oh.GlogTestNonce(9), Keys: true},
		oh.GlogClass4K, nil, nil, nil)
	tok := glogToken(t, seed, introvoprf.GlogWrite, day, 1)
	body, _ := json.Marshal(map[string]interface{}{"log_id": glogHexOf(logID), "clear": e.Clear, "sealed": e.Sealed,
		"token_pub": oh.GlogPubHex(token), "sig_token": oh.GlogSignB64(token, e.AppendMsg), "write_tokens": []json.RawMessage{tok}})
	row := oh.GlogLogRowOf(glogHexOf(logID), owner, admin, 4, glogHexOf(tail), 2)
	state := func(spent []map[string]interface{}) string {
		return oh.BatchOf([]map[string]interface{}{row}, []map[string]interface{}{}, []map[string]interface{}{{"token_pub": "t"}},
			[]map[string]interface{}{}, spent)
	}
	oh.ResetHost()
	oh.Host.ClockMs = adapterClock
	oh.GlogTestSecrets()
	oh.Host.BatchResults = []string{state(nil)}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, string(body)); !strings.Contains(out, `"rev":5`) || !strings.Contains(out, e.EntryHash) {
		t.Fatalf("a member's entry on a genuine token: %s", out)
	}
	hash := introvoprf.GlogSpentHash(day, introvoprf.GlogTokenInput(introvoprf.GlogWrite, bytes.Repeat([]byte{1}, 32)))
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO group_log_spent"), "INSERT INTO group_log_spent"); !strings.Contains(got, hash) {
		t.Fatalf("the token's spent hash is written with the entry: %s", got)
	}
	oh.ResetHost()
	oh.Host.ClockMs = adapterClock
	oh.GlogTestSecrets()
	oh.Host.BatchResults = []string{state([]map[string]interface{}{{"token_hash": hash}})}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, string(body)); !strings.Contains(out, `"code":"GLOG_BUDGET"`) {
		t.Fatalf("the same token again: %s", out)
	}
}

func glogHexOf(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, 2*len(b))
	for _, c := range b {
		out = append(out, digits[c>>4], digits[c&15])
	}
	return string(out)
}
