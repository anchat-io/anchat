//go:build !wasip1

// signaling.relay publishes opaque frames. What it vouches for is who sent
// them, and that a call's frame comes from a current party and reaches its
// current parties alone, on their own inboxes. A 1:1 call has
// no frames here: they travel through doors (mailbox.relay).
package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// script: the caller's user row, then (optionally) the parties read.
func script(gate ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = append([]string{`[{"user_id":"alice","is_active":1}]`}, gate...)
}

// The call-parties read as signaling-relay asks it: alice a party, and the
// others in the call now.
func partiesRow(others ...string) string {
	rows := []string{`{"user_id":"alice","current":1}`}
	for _, u := range others {
		rows = append(rows, `{"user_id":"`+u+`","current":1}`)
	}
	return "[" + strings.Join(rows, ",") + "]"
}

// delivered is every frame the relay put on an inbox, by topic: the batch's
// entries, each decoded.
func delivered(t *testing.T) map[string]map[string]interface{} {
	t.Helper()
	out := map[string]map[string]interface{}{}
	for _, p := range oh.Host.Publishes {
		if p.Topic != "<batch>" {
			t.Fatalf("a call's frame goes out in a batch, never on one topic: %s", p.Topic)
		}
		var batch []struct {
			Topic string `json:"topic"`
			Data  string `json:"data_base64"`
		}
		if err := json.Unmarshal([]byte(p.Data), &batch); err != nil {
			t.Fatal(err)
		}
		for _, e := range batch {
			raw, err := base64.StdEncoding.DecodeString(e.Data)
			if err != nil {
				t.Fatal(err)
			}
			var env struct {
				Kind  string                 `json:"kind"`
				Topic string                 `json:"topic"`
				Data  map[string]interface{} `json:"data"`
			}
			if err := json.Unmarshal(raw, &env); err != nil {
				t.Fatal(err)
			}
			if env.Kind != "event" || env.Topic != e.Topic {
				t.Fatalf("each frame is the canonical event envelope of its own topic: %s", raw)
			}
			out[e.Topic] = env.Data
		}
	}
	return out
}

func frameTo(callID, body string) string {
	return `{"call_id":"` + callID + `","message":` + body + `}`
}

func refused(t *testing.T, out, code string) {
	t.Helper()
	if !strings.Contains(out, `"`+code+`"`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("want %s and no publish, got %s", code, out)
	}
}

func TestRelay_stampsTheSenderOverWhatTheClientClaimed(t *testing.T) {
	script(partiesRow("bob"))
	oh.Host.PublishBatchesLand = true
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.offer","userId":"mallory","data":{}}`))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	frame := delivered(t)["user/bob/call-signal"]
	if frame["userId"] != "alice" {
		t.Fatalf("want userId stamped as alice, got %v", frame)
	}
}

// A call's frames are delivered to each CURRENT party's own
// inbox, decided when each is sent. There is no call topic to subscribe to,
// and no bridge to outlive a party's partyhood.
func TestRelay_deliversACallsFrameToEachOtherCurrentPartysInbox(t *testing.T) {
	script(partiesRow("bob", "carol"))
	oh.Host.PublishBatchesLand = true
	out := oh.RunMain(t, main, frameTo("s1", `{"type":"call.mute","data":{"to":{}}}`))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"delivered":2`) {
		t.Fatalf("delivered to two: %s", out)
	}
	got := delivered(t)
	// MUTATION: publishing to the sender's own inbox, or to a shared topic.
	if len(got) != 2 || got["user/bob/call-signal"] == nil || got["user/carol/call-signal"] == nil {
		t.Fatalf("bob's and carol's inboxes, nobody else's: %v", got)
	}
	// MUTATION: more than one host call for a frame — a pubsub_publish per
	// recipient instead of the one batch.
	if len(oh.Host.Publishes) != 1 {
		t.Fatalf("one batch, got %d publishes", len(oh.Host.Publishes))
	}
	q := oh.Host.Queries[len(oh.Host.Queries)-1]
	if q.Query != oh.CallPartiesSQL() || q.Args != `["s1","alice"]` {
		t.Fatalf("the parties are read about the CALLER (the JWT subject): %s %s", q.Query, q.Args)
	}
}

func TestRelay_namesTheCallItDeliveredForOverWhatTheClientClaimed(t *testing.T) {
	script(partiesRow("bob"))
	oh.Host.PublishBatchesLand = true
	oh.RunMain(t, main, frameTo("c1", `{"type":"call.end","callId":"c-other","data":{}}`))
	// MUTATION: the client's own callId kept — a party to one call files its
	// frames under another call on the receiver's inbox.
	if got := delivered(t)["user/bob/call-signal"]["callId"]; got != "c1" {
		t.Fatalf("callId is the call the relay checked: %v", got)
	}
}

func TestRelay_aPartyAloneInTheCallDeliversToNobodyAndSaysSo(t *testing.T) {
	script(partiesRow())
	oh.Host.PublishBatchesLand = true
	out := oh.RunMain(t, main, frameTo("s1", `{"type":"call.participant_join","data":{}}`))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"delivered":0`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing published, delivered 0: %s %v", out, oh.Host.Publishes)
	}
}

func TestRelay_refusesAFrameFromAnAccountThatIsNoPartyToTheCall(t *testing.T) {
	// The read names bob as a party and the caller nowhere.
	script(`[{"user_id":"bob","current":1}]`)
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.end","data":{}}`))
	// MUTATION: dropping the gate delivers for any call id again.
	refused(t, out, "AUTH_FORBIDDEN")
	// Named, in the message and in details.
	if strings.Count(out, reasonNotAPartyToCall) != 2 || strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a refusal is named and final, got %s", out)
	}
}

func TestRelay_aFormerPartyIsToldItsPartyhoodEndedAndReachesNobody(t *testing.T) {
	// The call ended, the seat was kicked, the membership ended: the read
	// still names the caller, as a former party.
	script(`[{"user_id":"bob","current":1},{"user_id":"alice","current":0}]`)
	oh.Host.PublishBatchesLand = true
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.ice_candidate","data":{}}`))
	// MUTATION: a former party still delivered to the call's remaining
	// parties; or told the refusal a stranger gets.
	refused(t, out, "AUTH_FORBIDDEN")
	if strings.Count(out, reasonNoLongerAParty) != 2 || strings.Contains(out, reasonNotAPartyToCall) ||
		strings.Contains(out, `"retryable":true`) {
		t.Fatalf("named as its own fact, final: %s", out)
	}
}

func TestRelay_saysAFailedCallLookupIsNotARefusal(t *testing.T) {
	script() // the parties read gets no answer
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.end","data":{}}`))
	refused(t, out, "STORAGE_ERROR")
	if !strings.Contains(out, `"retryable":true`) || strings.Contains(out, reasonNotAPartyToCall) {
		t.Fatalf("a failed lookup is retryable and no refusal, got %s", out)
	}
}

func TestRelay_aBatchTheHostRefusedIsRetryable(t *testing.T) {
	script(partiesRow("bob"))
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.end","data":{}}`))
	if !strings.Contains(out, `"SERVER_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a publish that did not go out is said, retryable: %s", out)
	}
}

func TestRelay_stripsTheFieldsAServerEventIsRecognisedBy(t *testing.T) {
	script(partiesRow("bob"))
	oh.Host.PublishBatchesLand = true
	out := oh.RunMain(t, main, frameTo("c1", `{"type":"call.mute","seq":9999,"server_timestamp":1,"ids":{"a":"b"},"topic":"user/bob/feed","_orama":"ephemeral.set","data":{}}`))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	frame := delivered(t)["user/bob/call-signal"]
	// MUTATION: a field kept — the receiver takes a peer's frame for a server event.
	for _, k := range []string{"seq", "server_timestamp", "ids", "topic", "_orama"} {
		if _, has := frame[k]; has {
			t.Fatalf("a peer's frame must not carry %s, got %v", k, frame)
		}
	}
}

// There is no call topic and no calls-topic ring: a
// request that names a topic and no call is refused before any read.
func TestRelay_aRequestNamesItsCall(t *testing.T) {
	for _, body := range []string{
		`{"message":{"type":"call.end","data":{}}}`,
		`{"topic":"user/bob/calls","message":{"type":"call.invite","conversationId":"dm-1","data":{}}}`,
		`{"topic":"call/c1","message":{"type":"call.end","data":{}}}`,
		`{"topic":"user/bob/call-signal","message":{"type":"call.end","data":{}}}`,
	} {
		script(partiesRow("bob"))
		out := oh.RunMain(t, main, body)
		// MUTATION: a topic publish restored — a client rings or writes into
		// someone's inbox with no parties read at all.
		refused(t, out, "VALIDATION_FAILED")
		if len(oh.Host.Queries) != 0 {
			t.Fatalf("%s: refused before any read, got %d", body, len(oh.Host.Queries))
		}
	}
}
