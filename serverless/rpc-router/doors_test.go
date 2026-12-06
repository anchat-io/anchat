//go:build !wasip1

// THE DOOR SOCKET: a socket opened with a door
// capability sends a deposit and a ping and nothing else; the deposit carries
// the grant the gateway attached, never one the client wrote; doors are minted
// on the recipient's credential socket, in the batches the design pads to.
package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	testDoorID = strings.Repeat("d", 32)
	testCapID  = strings.Repeat("c", 32)
)

const testGrantJSON = `{"cap_id":"cccccccccccccccccccccccccccccccc","resource":"d1.dddddddddddddddddddddddddddddddd","issuer_device":"did-recipient","expires_at":1900000000}`

func resetSocket() {
	oh.ResetHost()
	clientID, namespace, wallet, callerUserID, removedDevice = "", "", "", "", ""
	capSocket, capGrant, doorMintAtMs, relayAtMs, callCapSocket, turnCapSocket = false, oh.CapabilityGrant{}, nil, nil, false, false
	turnRemainingLeft = -1
	oh.ConcealedMints = nil
}

func openDoor(t *testing.T) {
	t.Helper()
	resetSocket()
	oh.Host.CallerCapability = testGrantJSON
	if openSocket(wsOpenInput{ClientID: "client-9", Namespace: "anchat-x1"}) != 0 || !capSocket {
		t.Fatal("a door socket opens")
	}
	oh.Host.Publishes = nil
}

func lastFrame(t *testing.T) map[string]interface{} {
	t.Helper()
	if len(oh.Host.Publishes) == 0 {
		t.Fatal("no frame sent")
	}
	var f map[string]interface{}
	if err := json.Unmarshal([]byte(oh.Host.Publishes[len(oh.Host.Publishes)-1].Data), &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func errorCode(t *testing.T) (string, map[string]interface{}) {
	t.Helper()
	f := lastFrame(t)
	e, _ := f["error"].(map[string]interface{})
	if e == nil {
		t.Fatalf("not an error frame: %v", f)
	}
	d, _ := e["details"].(map[string]interface{})
	return e["code"].(string), d
}

func TestOpenSocket_aDoorSocketHasNoAccountAndLogsNothingOfItsGrant(t *testing.T) {
	openDoor(t)
	// MUTATION: the account resolved on a door socket — a wallet lookup that
	// would tie the deposit's socket to someone.
	if len(oh.Host.Queries) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a door socket reads nothing at open: %v %v", oh.Host.Queries, oh.Host.TxOps)
	}
	for _, l := range oh.Host.Logs {
		// MUTATION: the grant logged — a door next to a connection.
		if strings.Contains(l, testCapID) || strings.Contains(l, testDoorID) || strings.Contains(l, "did-recipient") {
			t.Fatalf("the log names the grant: %q", l)
		}
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "ws_open accepted client=client-9 cap") {
		t.Fatalf("the open is logged as a door socket: %v", oh.Host.Logs)
	}

	resetSocket()
	oh.Host.CallerCapability = testGrantJSON
	// MUTATION: a capability socket with a wallet accepted.
	if openSocket(wsOpenInput{ClientID: "c", Namespace: "n", Wallet: "w"}) != 1 {
		t.Fatal("a capability socket with a wallet is refused")
	}
	resetSocket()
	oh.Host.CallerCapability = `{"cap_id":""}`
	// MUTATION: an unreadable grant served as a credential socket.
	if openSocket(wsOpenInput{ClientID: "c", Namespace: "n"}) != 1 || capSocket {
		t.Fatal("an unreadable grant is refused")
	}
	resetSocket()
	oh.Host.CallerCapability = `{"cap_id":"` + testCapID + `","resource":"mailbox-7"}`
	if openSocket(wsOpenInput{ClientID: "c", Namespace: "n"}) != 1 {
		t.Fatal("a grant that names no door is refused")
	}
}

func TestDoorSocket_refusesEveryFrameButPingAndDeposit(t *testing.T) {
	openDoor(t)
	serveFrame(inboundFrame{Kind: "ping"})
	if lastFrame(t)["kind"] != "pong" {
		t.Fatal("ping is answered")
	}
	for _, f := range []inboundFrame{
		{Kind: "subscribe", ID: "1", Topics: []string{"user/u/feed"}},
		{Kind: "unsubscribe", ID: "2", Topics: []string{"x"}},
		{Kind: "resume", ID: "3", Since: map[string]uint64{"x": 1}},
		{Kind: "rpc", ID: "4", Op: "message.create", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "5", Op: "door.mint", Payload: []byte(`{"kind":"contact","count":32}`)},
		{Kind: "rpc", ID: "6", Op: "mailbox.cap-refresh", Payload: []byte(`{}`)},
		{Kind: "nonsense", ID: "7"},
	} {
		oh.Host.Publishes = nil
		serveFrame(f)
		code, d := errorCode(t)
		// MUTATION: a subscription or another op let through on a door socket.
		if code != "CAP_SOCKET_OP_REFUSED" || d["kind"] != f.Kind || d["op"] != f.Op {
			t.Fatalf("%s %s: refused by name with what it was: %s %v", f.Kind, f.Op, code, d)
		}
		if len(oh.Host.AsyncInvokes)+len(oh.Host.Invokes) != 0 || len(oh.Host.Bridged) != 0 || len(oh.Host.CapabilityMints) != 0 {
			t.Fatalf("%s %s reached nothing", f.Kind, f.Op)
		}
	}
}

// A 1:1 call's frame after its ring is relayed through the other
// party's door, on the door socket, with the socket's grant.
func TestDoorSocket_aRelayGoesToMailboxRelayWithTheSocketsGrant(t *testing.T) {
	openDoor(t)
	serveFrame(inboundFrame{Kind: "rpc", ID: "r2", Op: "mailbox.relay", AppBuild: "1", Payload: []byte(
		`{"mailbox_id":"m","__cap":{"cap_id":"forged","resource":"d1.forged"}}`)})
	// MUTATION: mailbox.relay left out of doorSocketOps — a call is never answered.
	if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != "mailbox-relay" {
		t.Fatalf("dispatched to mailbox-relay: %+v", oh.Host.AsyncInvokes)
	}
	var got map[string]json.RawMessage
	_ = json.Unmarshal([]byte(oh.Host.AsyncInvokes[0].Payload), &got)
	var grant map[string]interface{}
	_ = json.Unmarshal(got["__cap"], &grant)
	if grant["cap_id"] != testCapID || grant["resource"] != "d1."+testDoorID || len(grant) != 2 {
		t.Fatalf("the grant is the socket's: %v", grant)
	}
	if len(oh.Host.Queries)+len(oh.Host.TxOps) != 0 {
		t.Fatal("a relay asks nothing of the database on the way")
	}
}

func TestDoorSocket_theDepositCarriesTheSocketsGrantNeverTheClients(t *testing.T) {
	openDoor(t)
	serveFrame(inboundFrame{Kind: "rpc", ID: "r1", Op: "mailbox.deposit", AppBuild: "1", Payload: []byte(
		`{"mailbox_id":"m","__cap":{"cap_id":"forged","resource":"d1.forged"},"__CAP":"x","__doors":[1],"__reply_id":"forged"}`)})
	if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != "mailbox-deposit" {
		t.Fatalf("dispatched to mailbox-deposit: %+v", oh.Host.AsyncInvokes)
	}
	var got map[string]json.RawMessage
	if err := json.Unmarshal([]byte(oh.Host.AsyncInvokes[0].Payload), &got); err != nil {
		t.Fatal(err)
	}
	var grant map[string]interface{}
	_ = json.Unmarshal(got["__cap"], &grant)
	// MUTATION: the client's __cap passed through — a sender naming any door.
	if grant["cap_id"] != testCapID || grant["resource"] != "d1."+testDoorID {
		t.Fatalf("the grant is the socket's: %v", grant)
	}
	// MUTATION: issuer_device passed — the recipient's device beside the deposit.
	if _, has := grant["issuer_device"]; has || len(grant) != 2 {
		t.Fatalf("only the id and the resource: %v", grant)
	}
	if string(got["__reply_id"]) != `"r1"` || got["__doors"] != nil || got["__CAP"] != nil || string(got["mailbox_id"]) != `"m"` {
		t.Fatalf("reserved fields are the router's: %s", oh.Host.AsyncInvokes[0].Payload)
	}
	// MUTATION: the build or the device asked of a door socket.
	if len(oh.Host.Queries)+len(oh.Host.TxOps) != 0 {
		t.Fatalf("a deposit asks nothing of the database: %v %v", oh.Host.Queries, oh.Host.TxOps)
	}
}

func TestCredentialSocket_aDepositIsRefusedAndReservedFieldsAreStripped(t *testing.T) {
	for _, op := range []string{"mailbox.deposit", "mailbox.relay"} {
		resetSocket()
		handleRPC(inboundFrame{Kind: "rpc", ID: "d1", Op: op, Payload: []byte(`{}`)})
		// MUTATION: a deposit (or a relayed call frame) on a credential
		// socket — the sender's account beside the recipient's mailbox.
		if code, _ := errorCode(t); code != "DEPOSIT_NEEDS_CAP_SOCKET" || len(oh.Host.AsyncInvokes) != 0 {
			t.Fatalf("%s refused: %s", op, code)
		}
	}

	resetSocket()
	handleRPC(inboundFrame{Kind: "rpc", ID: "x", Op: "blocks.reconcile", Payload: []byte(`{"__cap":{"cap_id":"f"},"__Doors":[],"a":1}`)})
	p := oh.Host.AsyncInvokes[0].Payload
	if strings.Contains(strings.ToLower(p), "__cap") || strings.Contains(strings.ToLower(p), "__doors") || !strings.Contains(p, `"a":1`) {
		t.Fatalf("a client's grant or doors never reach a handler: %s", p)
	}
}

func TestDoorMint_mintsTheBatchHereAndHandsTheDoorsToDoorMint(t *testing.T) {
	resetSocket()
	handleRPC(inboundFrame{Kind: "rpc", ID: "m1", Op: "door.mint", Payload: []byte(`{"kind":"contact","count":32,"__doors":[{"door_id":"forged"}]}`)})
	if len(oh.Host.CapabilityMints) != 32 {
		t.Fatalf("32 capabilities: %d", len(oh.Host.CapabilityMints))
	}
	seen := map[string]bool{}
	for _, m := range oh.Host.CapabilityMints {
		id := oh.DoorIDOfResource(m.Resource)
		if id == "" || seen[id] || m.TTLSeconds != oh.DoorTTLSeconds {
			t.Fatalf("each a fresh door for 7 days: %+v", m)
		}
		seen[id] = true
	}
	if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != "door-mint" {
		t.Fatalf("door-mint records them: %+v", oh.Host.AsyncInvokes)
	}
	var req struct {
		Kind  string       `json:"kind"`
		Count int          `json:"count"`
		Doors []mintedDoor `json:"__doors"`
	}
	if err := json.Unmarshal([]byte(oh.Host.AsyncInvokes[0].Payload), &req); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the client's __doors kept — an account recording doors the
	// router never minted.
	if len(req.Doors) != 32 || req.Doors[0].DoorID == "forged" || req.Doors[0].Token == "" ||
		!oh.IsHex32(req.Doors[0].CapID) || "d1."+req.Doors[0].DoorID != oh.Host.CapabilityMints[0].Resource {
		t.Fatalf("the minted doors, as minted: %+v", req.Doors)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, req.Doors[0].DoorID) || strings.Contains(l, req.Doors[0].Token) {
			t.Fatalf("a door in the log: %q", l)
		}
	}
}

func TestDoorMint_batchSizesAndThePerSocketLimit(t *testing.T) {
	for _, body := range []string{
		`{"kind":"contact","count":33}`, `{"kind":"contact","count":160}`, `{"kind":"contact","count":0}`,
		`{"kind":"intro","count":2}`, `{"kind":"other","count":1}`, `[]`,
	} {
		resetSocket()
		handleRPC(inboundFrame{Kind: "rpc", ID: "m", Op: "door.mint", Payload: []byte(body)})
		// MUTATION: an unpadded batch minted — its size names what it is for.
		if code, _ := errorCode(t); code != "VALIDATION_FAILED" || len(oh.Host.CapabilityMints) != 0 {
			t.Fatalf("%s: refused before minting: %s", body, code)
		}
	}
	resetSocket()
	oh.Host.ClockMs = 1_900_000_000_000
	for i := 0; i < doorMintFramesPerMinute; i++ {
		handleRPC(inboundFrame{Kind: "rpc", ID: "m", Op: "door.mint", Payload: []byte(`{"kind":"intro","count":1}`)})
	}
	oh.Host.Publishes = nil
	handleRPC(inboundFrame{Kind: "rpc", ID: "m5", Op: "door.mint", Payload: []byte(`{"kind":"intro","count":1}`)})
	// MUTATION: no per-socket limit — one socket makes the router mint without end.
	code, d := errorCode(t)
	if code != "RATE_LIMITED" || d["reason"] != "door_mint_socket" || d["retry_after"] != float64(60) ||
		len(oh.Host.CapabilityMints) != doorMintFramesPerMinute {
		t.Fatalf("the fifth frame in a minute is refused: %s %v", code, d)
	}
	oh.Host.ClockMs += 60_001
	oh.Host.Publishes = nil
	handleRPC(inboundFrame{Kind: "rpc", ID: "m6", Op: "door.mint", Payload: []byte(`{"kind":"intro","count":1}`)})
	if len(oh.Host.CapabilityMints) != doorMintFramesPerMinute+1 {
		t.Fatal("a minute later it mints again")
	}
}

func TestDoorMint_aRefusedMintIsNamedAndNothingIsRecorded(t *testing.T) {
	resetSocket()
	oh.Host.RejectCapabilityMintsAfter = 3
	handleRPC(inboundFrame{Kind: "rpc", ID: "m", Op: "door.mint", Payload: []byte(`{"kind":"contact","count":32}`)})
	if code, _ := errorCode(t); code != "CAPABILITY_MINT_REFUSED" || len(oh.Host.AsyncInvokes) != 0 {
		t.Fatalf("named, and door-mint never asked: %s", code)
	}
	if f := lastFrame(t); f["error"].(map[string]interface{})["retryable"] != true {
		t.Fatal("retryable: the gateway's cause may pass")
	}
}

func TestDoorOps_neverInOrderOpenToPendingOrSentOnAnyBuild(t *testing.T) {
	for _, op := range []string{"mailbox.deposit", "mailbox.relay", "mailbox.register", "mailbox.pull", "mailbox.ack",
		"door.mint", "door.revoke", "intro.issue"} {
		if runsInOrder[op] || sentOnAnyBuild[op] || oh.OpOpenToPendingDevice(op) {
			t.Fatalf("%s is an ordinary op", op)
		}
	}
}

// The three reads of a door's
// account go out on the door socket, to their functions, with the socket's
// grant — never the client's, never the issuing device — and ask nothing of
// the database on the way.
func TestDoorSocket_theDoorReadsCarryTheSocketsGrant(t *testing.T) {
	for op, fn := range map[string]string{"door.keys": "door-keys", "door.profile": "door-profile", "door.presence": "door-presence"} {
		openDoor(t)
		serveFrame(inboundFrame{Kind: "rpc", ID: "q1", Op: op,
			Payload: []byte(`{"claim_prekeys":true,"__cap":{"cap_id":"forged","resource":"d1.forged"},"__reply_id":"x"}`)})
		// MUTATION: one of the three left out of doorSocketOps — the contact
		// cannot read its peer's keys, profile or presence anywhere.
		if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != fn {
			t.Fatalf("%s dispatched to %s: %+v", op, fn, oh.Host.AsyncInvokes)
		}
		var got map[string]json.RawMessage
		if err := json.Unmarshal([]byte(oh.Host.AsyncInvokes[0].Payload), &got); err != nil {
			t.Fatal(err)
		}
		var grant map[string]interface{}
		_ = json.Unmarshal(got["__cap"], &grant)
		// MUTATION: the client's __cap passed through — a reader naming any door.
		if grant["cap_id"] != testCapID || grant["resource"] != "d1."+testDoorID || len(grant) != 2 {
			t.Fatalf("%s: the socket's grant, its id and resource only: %v", op, grant)
		}
		if string(got["__reply_id"]) != `"q1"` || string(got["claim_prekeys"]) != "true" {
			t.Fatalf("%s: the request kept, the reply id the router's: %s", op, oh.Host.AsyncInvokes[0].Payload)
		}
		if len(oh.Host.Queries)+len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s asks nothing of the database on the way", op)
		}
	}
}

// A read of a door's account on a credential socket would put an account
// beside the door it read: refused by name, sent nowhere.
func TestCredentialSocket_aDoorReadIsRefused(t *testing.T) {
	for _, op := range []string{"door.keys", "door.profile", "door.presence"} {
		resetSocket()
		handleRPC(inboundFrame{Kind: "rpc", ID: "k1", Op: op, Payload: []byte(`{}`)})
		// MUTATION: the case dropped from handleRPC — "account A read B's keys".
		if code, _ := errorCode(t); code != "DOOR_OP_NEEDS_CAP_SOCKET" || len(oh.Host.AsyncInvokes)+len(oh.Host.Invokes) != 0 {
			t.Fatalf("%s refused on a credential socket: %s", op, code)
		}
	}
}

// A friend QR's door — one door, a day's life, never a pool batch;
// any other count for a QR door refused by its own name.
func TestDoorMint_aQRDoorIsOneDoorForADay(t *testing.T) {
	resetSocket()
	handleRPC(inboundFrame{Kind: "rpc", ID: "q1", Op: "door.mint", Payload: []byte(`{"kind":"qr","count":1}`)})
	// MUTATION: a QR door minted for 7 days — a QR shown once stays a door for a week.
	if len(oh.Host.CapabilityMints) != 1 || oh.Host.CapabilityMints[0].TTLSeconds != oh.QRDoorTTLSeconds {
		t.Fatalf("one capability for a day: %+v", oh.Host.CapabilityMints)
	}
	if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != "door-mint" {
		t.Fatalf("door-mint records it: %+v", oh.Host.AsyncInvokes)
	}
	for _, n := range []string{"2", "32"} {
		resetSocket()
		handleRPC(inboundFrame{Kind: "rpc", ID: "q2", Op: "door.mint", Payload: []byte(`{"kind":"qr","count":` + n + `}`)})
		code, d := errorCode(t)
		if code != "VALIDATION_FAILED" || d["reason"] != "qr_door_count" || len(oh.Host.CapabilityMints) != 0 {
			t.Fatalf("count %s: refused by name, nothing minted: %s %v", n, code, d)
		}
	}
}

// The account's presence flags are one value, in their place on the
// socket; closing doors commutes, sent off. (The call-grant key is
// gone: a contact door is the relation a ring needs.)
func TestRunsInOrder_W1_flagsInOrderRevokeNot(t *testing.T) {
	// MUTATION: an older flag set landing after a newer one — Ghost Trail
	// turned on and a door left showing.
	if !runsInOrder["door.presence-flags"] || runsInOrder["call.grant-key"] || runsInOrder["door.revoke"] {
		t.Fatal("door.presence-flags in order, door.revoke not, and no call.grant-key")
	}
}

// A call block's door flags and the account's calls off are one value
// each, in their place on the socket; the push topic is the device's latest,
// sent off. The call-block ops of before are gone (no route, no order).
func TestRunsInOrder_W4a_ringFlagsAndCallsOffInOrder(t *testing.T) {
	// MUTATION: an unblock's `ring` landing before the block's `silence` — the
	// person blocked rings again.
	if !runsInOrder["door.ring-flags"] || !runsInOrder["mailbox.rings-off"] || runsInOrder["mailbox.push-topic"] {
		t.Fatal("door.ring-flags and mailbox.rings-off in order, mailbox.push-topic not")
	}
	if runsInOrder["call.block.user"] || runsInOrder["call.unblock.user"] {
		t.Fatal("the call-block ops are gone")
	}
	for op, fn := range map[string]string{"door.ring-flags": "door-ring-flags", "mailbox.rings-off": "mailbox-rings-off",
		"mailbox.push-topic": "mailbox-push-topic"} {
		if got := opToHandlerName(op); got != fn {
			t.Fatalf("%s routes to %s", op, got)
		}
		if oh.OpOpenToPendingDevice(op) || sentOnAnyBuild[op] {
			t.Fatalf("%s is an ordinary op", op)
		}
	}
}

// Review #4, #12: a door socket relays at most RelaysPerSocketPerMinute frames
// a minute, counted in its own memory; past it RATE_LIMITED, sent nowhere.
func TestDoorSocket_relaysAreLimitedPerSocketInMemory(t *testing.T) {
	openDoor(t)
	oh.Host.ClockMs = 1_790_000_000_000
	for i := 0; i < oh.RelaysPerSocketPerMinute; i++ {
		serveFrame(inboundFrame{Kind: "rpc", ID: "r", Op: "mailbox.relay", AppBuild: "1", Payload: []byte(`{}`)})
	}
	if len(oh.Host.AsyncInvokes) != oh.RelaysPerSocketPerMinute {
		t.Fatalf("every frame under the limit goes: %d", len(oh.Host.AsyncInvokes))
	}
	serveFrame(inboundFrame{Kind: "rpc", ID: "over", Op: "mailbox.relay", AppBuild: "1", Payload: []byte(`{}`)})
	// MUTATION: no socket limit — one socket floods a device's mailbox topic.
	if code, _ := errorCode(t); code != "RATE_LIMITED" || len(oh.Host.AsyncInvokes) != oh.RelaysPerSocketPerMinute {
		t.Fatalf("the next is refused, sent nowhere: %s", code)
	}
	// MUTATION: the limit kept at rest — a stamp naming the door.
	if len(oh.Host.TxOps)+len(oh.Host.Executes) != 0 {
		t.Fatal("nothing written")
	}
	// A deposit on the same socket is not counted.
	serveFrame(inboundFrame{Kind: "rpc", ID: "d", Op: "mailbox.deposit", AppBuild: "1", Payload: []byte(`{}`)})
	if len(oh.Host.AsyncInvokes) != oh.RelaysPerSocketPerMinute+1 {
		t.Fatal("a deposit is not a relay")
	}
	oh.Host.ClockMs += 61_000
	serveFrame(inboundFrame{Kind: "rpc", ID: "later", Op: "mailbox.relay", AppBuild: "1", Payload: []byte(`{}`)})
	if len(oh.Host.AsyncInvokes) != oh.RelaysPerSocketPerMinute+2 {
		t.Fatal("a minute later it relays again")
	}
}

// The call-cap socket.

var testPoolID = strings.Repeat("e", 32)

func openCallCap(t *testing.T, expiresAt int64) {
	t.Helper()
	resetSocket()
	oh.Host.CallerCapability = `{"cap_id":"` + testCapID + `","resource":"c1.pool.` + testPoolID + `","expires_at":` +
		strconv.FormatInt(expiresAt, 10) + `}`
	if openSocket(wsOpenInput{ClientID: "client-9", Namespace: "anchat-x1"}) != 0 || !capSocket || !callCapSocket {
		t.Fatal("a call-cap socket opens")
	}
	oh.Host.Publishes = nil
}

func TestCallCapSocket_servesTheSeatOpsWithTheSocketsGrantAndNothingElse(t *testing.T) {
	openCallCap(t, 1900000000)
	if len(oh.Host.Queries) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatal("a call-cap socket reads nothing at open")
	}
	for op := range callCapSocketOps {
		oh.Host.AsyncInvokes, oh.Host.Publishes = nil, nil
		serveFrame(inboundFrame{Kind: "rpc", ID: "s1", Op: op,
			Payload: []byte(`{"call_id":"x","__cap":{"cap_id":"forged","resource":"c1.pool.forged","expires_at":9999999999}}`)})
		if len(oh.Host.AsyncInvokes) != 1 || oh.Host.AsyncInvokes[0].Name != opToHandlerName(op) {
			t.Fatalf("%s goes to its function: %+v", op, oh.Host.AsyncInvokes)
		}
		var req struct {
			Cap map[string]interface{} `json:"__cap"`
		}
		_ = json.Unmarshal([]byte(oh.Host.AsyncInvokes[0].Payload), &req)
		// MUTATION: the client's grant kept — a seat bound to a cap it does not hold.
		if req.Cap["cap_id"] != testCapID || req.Cap["resource"] != "c1.pool."+testPoolID ||
			req.Cap["expires_at"] != float64(1900000000) || len(req.Cap) != 3 {
			t.Fatalf("%s: the socket's grant: %v", op, req.Cap)
		}
	}
	// A door's ops, the mint, a subscription: refused by name on a call-cap socket.
	for _, f := range []inboundFrame{
		{Kind: "rpc", ID: "1", Op: "mailbox.deposit", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "2", Op: "mailbox.relay", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "3", Op: "door.keys", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "4", Op: "call-cap.mint", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "5", Op: "message.create", Payload: []byte(`{}`)},
		{Kind: "subscribe", ID: "6", Topics: []string{"user/u/feed"}},
	} {
		oh.Host.AsyncInvokes, oh.Host.Publishes = nil, nil
		serveFrame(f)
		if code, _ := errorCode(t); code != "CAP_SOCKET_OP_REFUSED" || len(oh.Host.AsyncInvokes)+len(oh.Host.Invokes) != 0 {
			t.Fatalf("%s %s refused: %s", f.Kind, f.Op, code)
		}
	}
	serveFrame(inboundFrame{Kind: "ping"})
	if lastFrame(t)["kind"] != "pong" {
		t.Fatal("ping is answered")
	}
}

func TestDoorSocket_refusesTheSeatOps(t *testing.T) {
	openDoor(t)
	for op := range callCapSocketOps {
		oh.Host.Publishes = nil
		serveFrame(inboundFrame{Kind: "rpc", ID: "s1", Op: op, Payload: []byte(`{}`)})
		// MUTATION: a seat op on a door socket — the door's account beside a seat.
		if code, _ := errorCode(t); code != "CAP_SOCKET_OP_REFUSED" || len(oh.Host.AsyncInvokes) != 0 {
			t.Fatalf("%s refused on a door socket: %s", op, code)
		}
	}
}

func TestCallCapMint_theBudgetFirstThenEightConcealedCapsAndFourTurnCaps(t *testing.T) {
	resetSocket()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{"ok":true,"turn_caps":true}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "m1", Op: "call-cap.mint", Payload: []byte(`{}`)})
	if len(oh.Host.Invokes) != 1 || oh.Host.Invokes[0].Name != "call-cap-mint" {
		t.Fatalf("the budget is asked first, in its place: %+v", oh.Host.Invokes)
	}
	// MUTATION: plain mints — the grant would name the device that minted it.
	want := oh.CallCapBatch + oh.TurnCapBatch
	if len(oh.ConcealedMints) != want || len(oh.Host.CapabilityMints) != want {
		t.Fatalf("8 + 4 concealed caps: %d / %d", len(oh.ConcealedMints), len(oh.Host.CapabilityMints))
	}
	seen := map[string]bool{}
	calls, turns := 0, 0
	for _, m := range oh.ConcealedMints {
		id, ttl := oh.CallCapIDOfResource(m.Resource), int64(oh.CallCapTTLSeconds)
		if id != "" {
			calls++
		} else if id = oh.TurnCapIDOfResource(m.Resource); id != "" {
			turns, ttl = turns+1, oh.TurnCapTTLSeconds
		}
		// MUTATION: a TURN cap living past its one budget window, or a call cap
		// past 24 h (what a removed device keeps).
		if id == "" || seen[id] || m.TTLSeconds != ttl || ttl != 24*3600 {
			t.Fatalf("each a fresh pool id for 24 h: %+v", m)
		}
		seen[id] = true
	}
	if calls != oh.CallCapBatch || turns != oh.TurnCapBatch {
		t.Fatalf("eight call caps and four TURN caps: %d %d", calls, turns)
	}
	f := lastFrame(t)
	result := f["result"].(map[string]interface{})
	caps, _ := result["caps"].([]interface{})
	turnCaps, _ := result["turn_caps"].([]interface{})
	if len(caps) != oh.CallCapBatch || len(turnCaps) != oh.TurnCapBatch {
		t.Fatalf("the batch handed back: %v", f)
	}
	if _, has := result["turn_caps_withheld"]; has {
		t.Fatalf("nothing withheld: %v", result)
	}
	if t0 := turnCaps[0].(map[string]interface{}); oh.TurnCapIDOfResource(t0["resource"].(string)) == "" || t0["token"] == "" {
		t.Fatalf("a TURN cap as the device keeps it: %v", t0)
	}
	c0 := caps[0].(map[string]interface{})
	if c0["token"] == "" || !oh.IsHex32(c0["cap_id"].(string)) || oh.CallCapIDOfResource(c0["resource"].(string)) == "" {
		t.Fatalf("a cap as the device keeps it: %v", c0)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, c0["cap_id"].(string)) || strings.Contains(l, "cap-token-") {
			t.Fatalf("a cap in the log: %q", l)
		}
	}
}

func TestCallCapMint_overBudgetMintsNothing(t *testing.T) {
	resetSocket()
	oh.Host.InvokeResults = []string{`{"ok":false,"error":{"code":"RATE_LIMITED","message":"call_cap_budget","retryable":true,"details":{"reason":"call_cap_budget","retry_after":60}}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "m1", Op: "call-cap.mint", Payload: []byte(`{}`)})
	code, d := errorCode(t)
	// MUTATION: caps minted before (or without) the budget.
	if code != "RATE_LIMITED" || d["reason"] != "call_cap_budget" || len(oh.Host.CapabilityMints) != 0 {
		t.Fatalf("refused, nothing minted: %s %v", code, d)
	}
	resetSocket()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{"ok":true,"turn_caps":true}}`}
	oh.Host.RejectCapabilityMints = true
	handleRPC(inboundFrame{Kind: "rpc", ID: "m2", Op: "call-cap.mint", Payload: []byte(`{}`)})
	if code, _ := errorCode(t); code != "CAPABILITY_MINT_REFUSED" {
		t.Fatalf("a refused mint is named: %s", code)
	}
	// A call cap refused part way: no part of the batch is handed out.
	resetSocket()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{"ok":true,"turn_caps":true}}`}
	oh.Host.RejectCapabilityMintsAfter = oh.CallCapBatch - 1
	handleRPC(inboundFrame{Kind: "rpc", ID: "m3", Op: "call-cap.mint", Payload: []byte(`{}`)})
	if code, _ := errorCode(t); code != "CAPABILITY_MINT_REFUSED" {
		t.Fatalf("no part of a call-cap batch handed out: %s", code)
	}
	// An answer from the budget that is not one: nothing minted.
	for _, bad := range []string{`{"ok":true}`, `{"ok":true,"result":{"ok":true,"turn_caps":false}}`} {
		resetSocket()
		oh.Host.InvokeResults = []string{bad}
		handleRPC(inboundFrame{Kind: "rpc", ID: "m4", Op: "call-cap.mint", Payload: []byte(`{}`)})
		if code, _ := errorCode(t); code != "SERVER_ERROR" || len(oh.Host.CapabilityMints) != 0 {
			t.Fatalf("%s: unreadable, nothing minted: %s", bad, code)
		}
	}
}

// A batch past the device's TURN-cap budget goes without TURN caps, and
// says why — never an empty list with no reason.
func TestCallCapMint_aSpentTurnBudgetWithholdsTheTurnCapsByName(t *testing.T) {
	resetSocket()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{"ok":true,"turn_caps":false,` +
		`"turn_caps_withheld":{"reason":"turn_cap_mint_budget","retry_after":3600}}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "m1", Op: "call-cap.mint", Payload: []byte(`{}`)})
	result := lastFrame(t)["result"].(map[string]interface{})
	turnCaps, isList := result["turn_caps"].([]interface{})
	withheld, _ := result["turn_caps_withheld"].(map[string]interface{})
	// MUTATION: the TURN caps minted anyway — the device's bound gone.
	if !isList || len(turnCaps) != 0 || withheld["reason"] != oh.ReasonTurnCapsWithheld || withheld["retry_after"] != float64(3600) {
		t.Fatalf("no TURN caps, the reason said: %v", result)
	}
	if len(oh.ConcealedMints) != oh.CallCapBatch {
		t.Fatalf("the call caps alone: %d", len(oh.ConcealedMints))
	}
}

// Review fix 3 (b46): the TURN caps refused after the call caps were minted
// (both budgets already spent). The call caps are delivered, the TURN half is
// withheld by its own name — never the whole batch thrown away, and never a
// part of the TURN batch handed out.
func TestCallCapMint_aRefusedTurnMintStillDeliversTheCallCaps(t *testing.T) {
	for _, after := range []int{oh.CallCapBatch, oh.CallCapBatch + 2} {
		resetSocket()
		oh.Host.InvokeResults = []string{`{"ok":true,"result":{"ok":true,"turn_caps":true}}`}
		oh.Host.RejectCapabilityMintsAfter = after
		handleRPC(inboundFrame{Kind: "rpc", ID: "m1", Op: "call-cap.mint", Payload: []byte(`{}`)})
		f := lastFrame(t)
		result, _ := f["result"].(map[string]interface{})
		// MUTATION: the old answer — an rpc_error, and eight minted call caps lost.
		if result == nil {
			t.Fatalf("after %d: the call caps are delivered: %v", after, f)
		}
		caps, _ := result["caps"].([]interface{})
		turnCaps, isList := result["turn_caps"].([]interface{})
		withheld, _ := result["turn_caps_withheld"].(map[string]interface{})
		if len(caps) != oh.CallCapBatch || !isList || len(turnCaps) != 0 {
			t.Fatalf("after %d: eight call caps, no TURN cap: %v", after, result)
		}
		if withheld["reason"] != "turn_cap_mint_refused" || withheld["retryable"] != true {
			t.Fatalf("after %d: the TURN half withheld by name: %v", after, withheld)
		}
	}
}

// The TURN-cap socket.

func openTurnCap(t *testing.T) {
	t.Helper()
	resetSocket()
	oh.Host.CallerCapability = `{"cap_id":"` + testCapID + `","resource":"t1.pool.` + testPoolID + `","expires_at":1900000000}`
	if openSocket(wsOpenInput{ClientID: "client-9", Namespace: "anchat-x1"}) != 0 || !capSocket || !turnCapSocket || callCapSocket {
		t.Fatal("a TURN-cap socket opens")
	}
	oh.Host.Publishes = nil
}

const turnAnswer = `{"configured":true,"username":"1900086400:anchat-x1:0123456789abcdef","password":"pw","ttl":86400,` +
	`"uris":["turn:turn.example:3478?transport=udp"],"namespace":"anchat-x1","remaining":%d}`

func TestTurnCapSocket_mintsACredentialHereAndNothingElse(t *testing.T) {
	openTurnCap(t)
	oh.Host.HTTPResults = []string{fmt.Sprintf(turnAnswer, 15)}
	serveFrame(inboundFrame{Kind: "rpc", ID: "t1", Op: "turn.credentials", Payload: []byte(`{}`)})
	f := lastFrame(t)
	r, _ := f["result"].(map[string]interface{})
	// MUTATION: dispatched to a function — the nested invoke loses the cap, and
	// the host mints under a fixed subject with no budget.
	if r == nil || r["username"] == "" || r["password"] != "pw" || r["ttl"] != float64(86400) || r["remaining"] != float64(15) ||
		len(oh.Host.Invokes)+len(oh.Host.AsyncInvokes) != 0 {
		t.Fatalf("a credential, minted by the router itself: %v %+v", f, oh.Host.AsyncInvokes)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, testCapID) || strings.Contains(l, testPoolID) || strings.Contains(l, "0123456789abcdef") {
			t.Fatalf("the cap or the subject in the log: %q", l)
		}
	}
	// Everything else is refused by name on a TURN-cap socket.
	for _, fr := range []inboundFrame{
		{Kind: "rpc", ID: "1", Op: "mailbox.deposit", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "2", Op: "group-call.join", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "3", Op: "call-cap.mint", Payload: []byte(`{}`)},
		{Kind: "rpc", ID: "4", Op: "message.create", Payload: []byte(`{}`)},
		{Kind: "subscribe", ID: "5", Topics: []string{"user/u/feed"}},
	} {
		oh.Host.AsyncInvokes, oh.Host.Publishes = nil, nil
		serveFrame(fr)
		if code, _ := errorCode(t); code != "CAP_SOCKET_OP_REFUSED" || len(oh.Host.AsyncInvokes)+len(oh.Host.Invokes) != 0 {
			t.Fatalf("%s %s refused: %s", fr.Kind, fr.Op, code)
		}
	}
	serveFrame(inboundFrame{Kind: "ping"})
	if lastFrame(t)["kind"] != "pong" {
		t.Fatal("ping is answered")
	}
}

func TestTurnCapSocket_everyRefusalHasItsName(t *testing.T) {
	// The last credential said none was left: the next is refused by the
	// budget's name, without asking the host.
	openTurnCap(t)
	oh.Host.ClockMs = 1_800_000_000_000
	oh.Host.HTTPResults = []string{fmt.Sprintf(turnAnswer, 0)}
	serveFrame(inboundFrame{Kind: "rpc", ID: "a", Op: "turn.credentials"})
	oh.Host.HTTPResults = []string{fmt.Sprintf(turnAnswer, 5)}
	serveFrame(inboundFrame{Kind: "rpc", ID: "b", Op: "turn.credentials"})
	// MUTATION: no retry_after — the device cannot tell how long to pass the cap over.
	if code, d := errorCode(t); code != "RATE_LIMITED" || d["reason"] != oh.ReasonTurnCapBudget ||
		d["retry_after"] != float64(100_000_000) {
		t.Fatalf("the budget, by name, until the cap is gone: %s %v", code, d)
	}
	// The host gave nothing: the cap is refused (not retryable on it).
	openTurnCap(t)
	serveFrame(inboundFrame{Kind: "rpc", ID: "c", Op: "turn.credentials"})
	if code, d := errorCode(t); code != "SERVER_ERROR" || d["reason"] != "turn_cap_refused" || lastFrame(t)["retryable"] == true {
		t.Fatalf("the cap refused, by name: %s %v", code, d)
	}
	// MUTATION: a credential with no budget count handed out — minted under a
	// fixed subject, it links every call that uses it.
	openTurnCap(t)
	oh.Host.HTTPResults = []string{`{"configured":true,"username":"u","password":"p","ttl":86400,"uris":["turn:x"]}`}
	serveFrame(inboundFrame{Kind: "rpc", ID: "d", Op: "turn.credentials"})
	if code, d := errorCode(t); code != "SERVER_ERROR" || d["reason"] != "turn_uncounted" {
		t.Fatalf("an uncounted credential is not handed out: %s %v", code, d)
	}
	openTurnCap(t)
	oh.Host.HTTPResults = []string{`{"configured":false,"namespace":"anchat-x1"}`}
	serveFrame(inboundFrame{Kind: "rpc", ID: "e", Op: "turn.credentials"})
	if code, d := errorCode(t); code != "SERVICE_UNAVAILABLE" || d["reason"] != "turn_not_configured" {
		t.Fatalf("no TURN, by name: %s %v", code, d)
	}
}

// One path, not two: turn.credentials on any other socket is refused by name.
func TestTurnCredentials_onlyOnATurnCapSocket(t *testing.T) {
	openDoor(t)
	serveFrame(inboundFrame{Kind: "rpc", ID: "1", Op: "turn.credentials"})
	if code, _ := errorCode(t); code != "CAP_SOCKET_OP_REFUSED" {
		t.Fatalf("a door socket refuses it: %s", code)
	}
	openCallCap(t, 1900000000)
	serveFrame(inboundFrame{Kind: "rpc", ID: "2", Op: "turn.credentials"})
	if code, _ := errorCode(t); code != "CAP_SOCKET_OP_REFUSED" {
		t.Fatalf("a call-cap socket refuses it: %s", code)
	}
	// MUTATION: dispatched on a credential socket — the account's credential.
	resetSocket()
	handleRPC(inboundFrame{Kind: "rpc", ID: "3", Op: "turn.credentials"})
	if code, _ := errorCode(t); code != "TURN_NEEDS_CAP_SOCKET" || len(oh.Host.Invokes)+len(oh.Host.AsyncInvokes) != 0 {
		t.Fatalf("a credential socket refuses it by name: %s", code)
	}
	if len(oh.Host.HTTPResults) != 0 {
		t.Fatal("unreachable")
	}
}
