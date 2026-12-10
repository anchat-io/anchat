//go:build !wasip1

// What the router forwards: a function's refusal reaches the
// client whole — `details` included — and the device-admission ops that push
// an alert do not hold the socket while they do.
package main

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// Finding A: `details` was dropped from every forwarded error, so a client on
// the WebSocket never saw `details.reason` — the one field that tells a
// roster writer to rebuild (a chain race) or to stop (a state refusal).
func TestHandleRPC_forwardsTheFunctionsErrorDetailsVerbatim(t *testing.T) {
	oh.ResetHost()
	oh.Host.InvokeResults = []string{
		`{"ok":false,"error":{"code":"CONFLICT","message":"roster_version_taken","retryable":false,` +
			`"details":{"reason":"roster_version_taken","head_version":7}}}`,
	}

	handleRPC(inboundFrame{Kind: "rpc", ID: "req-1", Op: "roster.publish", Payload: []byte(`{}`)})

	if len(oh.Host.Publishes) != 1 {
		t.Fatalf("one frame; got %d", len(oh.Host.Publishes))
	}
	frame := oh.Host.Publishes[0].Data
	for _, want := range []string{`"kind":"rpc_error"`, `"code":"CONFLICT"`, `"details":{"reason":"roster_version_taken","head_version":7}`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}

func TestHandleRPC_anErrorWithoutDetailsCarriesNone(t *testing.T) {
	oh.ResetHost()
	oh.Host.InvokeResults = []string{`{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"x","retryable":false}}`}

	handleRPC(inboundFrame{Kind: "rpc", ID: "req-2", Op: "roster.publish", Payload: []byte(`{}`)})

	if frame := oh.Host.Publishes[0].Data; strings.Contains(frame, `"details"`) {
		t.Fatalf("no details to forward: %s", frame)
	}
}

// An op run inline holds every later frame of the
// socket, so every op runs concurrently but those that depend on their place,
// which stay in their place (runsInOrder says why each).
func TestRunsInOrder_onlyWhatDependsOnItsPlaceHoldsTheSocket(t *testing.T) {
	for _, op := range []string{
		"roster.publish", "device.revoke", "device.approve", "recovery.complete",
		"message.edit", "message.delete", "user-settings.update",
		// MUTATION: a setting sent off — screenshot block turned on, then a
		// later change, and the timed-out first one lands last.
		"conversation.update", "conversation.privacy-exception-set",
		"room.update", "profile.publish", "device.rename",
		// MUTATION: a Space's toggle sent off — a moderator's unmute lands
		// before the mute it follows, takes the later server time, and the
		// person stays muted; the SFU with them.
		"space.mute", "space.stage", "space.hand",
	} {
		if !runsInOrder[op] {
			t.Fatalf("%s must stay synchronous", op)
		}
	}
	// Both halves of a toggle, or neither. MUTATION: one half sent off — the
	// unpin lands after a later pin, and the conversation ends unpinned.
	for _, pair := range [][2]string{
		{"reaction.add", "reaction.remove"},
		{"message.pin", "message.unpin"},
		{"block.group", "block.group-remove"},
		{"participant.promote", "participant.demote"},
		// A ban and its lifting are one value, the person's.
		{"group.ban", "group.unban"},
	} {
		if !runsInOrder[pair[0]] || !runsInOrder[pair[1]] {
			t.Fatalf("%s and %s stay in their place together", pair[0], pair[1])
		}
	}
	// MUTATION: an allowlist of async ops again — every op added since runs
	// inline and the socket queues behind it.
	for _, op := range []string{
		"device.join-request", "recovery.start", "presence.update", "blocks.reconcile",
		"roster.chain", "prekeys.count", "message.create", "conversation.sync-summary",
	} {
		if runsInOrder[op] {
			t.Fatalf("%s must be async-dispatched", op)
		}
	}
}

func TestHandleRPC_aRosterWriterRunsInline_everyOtherOpIsSentOff(t *testing.T) {
	oh.ResetHost()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "r1", Op: "roster.publish", Payload: []byte(`{}`)})
	if len(oh.Host.AsyncInvokes) != 0 || len(oh.Host.Publishes) != 1 {
		t.Fatalf("roster.publish runs inline: async=%d frames=%d", len(oh.Host.AsyncInvokes), len(oh.Host.Publishes))
	}

	oh.ResetHost()
	handleRPC(inboundFrame{Kind: "rpc", ID: "r2", Op: "blocks.reconcile", Payload: []byte(`{}`)})
	if len(oh.Host.AsyncInvokes) != 1 || !strings.Contains(oh.Host.AsyncInvokes[0].Payload, `"__reply_id":"r2"`) {
		t.Fatalf("blocks.reconcile is sent off with its reply id: %+v", oh.Host.AsyncInvokes)
	}
}

// `__reply_id` is the router's alone: one a client puts in its payload never
// reaches a handler — not on the inline path, where it would make the handler
// answer on the socket, and not as the id an async handler answers with.
func TestHandleRPC_aClientsOwnReplyIDNeverReachesTheHandler(t *testing.T) {
	oh.ResetHost()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "r1", Op: "roster.publish", Payload: []byte(`{"__reply_id":"forged","a":1}`)})
	if len(oh.Host.Invokes) != 1 || strings.Contains(oh.Host.Invokes[0].Payload, "__reply_id") ||
		!strings.Contains(oh.Host.Invokes[0].Payload, `"a":1`) {
		t.Fatalf("inline: the client's reply id is dropped and nothing else: %+v", oh.Host.Invokes)
	}

	oh.ResetHost()
	handleRPC(inboundFrame{Kind: "rpc", ID: "r2", Op: "blocks.reconcile", Payload: []byte(`{"__reply_id":"forged"}`)})
	if len(oh.Host.AsyncInvokes) != 1 || strings.Contains(oh.Host.AsyncInvokes[0].Payload, "forged") ||
		!strings.Contains(oh.Host.AsyncInvokes[0].Payload, `"__reply_id":"r2"`) {
		t.Fatalf("async: the router's reply id, never the client's: %+v", oh.Host.AsyncInvokes)
	}

	// MUTATION: the exact key only — `__REPLY_ID` reaches a handler that reads
	// it into a struct field (encoding/json ignores case).
	oh.ResetHost()
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "r4", Op: "reaction.add", Payload: []byte(`{"__REPLY_ID":"forged","__Reply_Id":"forged"}`)})
	if len(oh.Host.Invokes) != 1 || strings.Contains(strings.ToLower(oh.Host.Invokes[0].Payload), "__reply_id") {
		t.Fatalf("every spelling of the client's reply id is dropped: %+v", oh.Host.Invokes)
	}

	oh.ResetHost()
	oh.Host.RejectAsyncInvokes = true
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}
	handleRPC(inboundFrame{Kind: "rpc", ID: "r3", Op: "blocks.reconcile", Payload: []byte(`{"__reply_id":"forged"}`)})
	if len(oh.Host.Invokes) != 1 || strings.Contains(oh.Host.Invokes[0].Payload, "__reply_id") {
		t.Fatalf("backpressure falls back inline, without the client's reply id: %+v", oh.Host.Invokes)
	}
}

// A wallet that maps to no account is told so by name, once,
// before any function is asked — not AUTH_REQUIRED, which the client reads as
// an expired session and waits on forever.
func accountless() {
	oh.ResetHost()
	wallet = "wallet-of-a-vanished-account"
	callerUserID = ""
	clientID = "c1"
}

func TestAccountMissing_refusesEveryCallButTheVanishStatus(t *testing.T) {
	accountless()
	oh.Host.QueryResults = []string{`[]`}
	if !accountMissing(inboundFrame{Kind: "rpc", ID: "r1", Op: "presence.update"}) {
		t.Fatal("a call from a wallet with no account must be refused")
	}
	if frame := oh.Host.Publishes[0].Data; !strings.Contains(frame, `"code":"ACCOUNT_NOT_FOUND"`) ||
		strings.Contains(frame, "AUTH_REQUIRED") {
		t.Fatalf("want ACCOUNT_NOT_FOUND, got %s", frame)
	}

	accountless()
	oh.Host.QueryResults = []string{`[]`}
	if accountMissing(inboundFrame{Kind: "rpc", ID: "r2", Op: "account.vanish-status"}) {
		t.Fatal("the vanish status is the one call such a socket may make")
	}
}

func TestAccountMissing_aFailedLookupIsNotAMissingAccount(t *testing.T) {
	accountless()
	oh.Host.QueryResults = []string{`not json`}
	if !accountMissing(inboundFrame{Kind: "rpc", ID: "r3", Op: "presence.update"}) {
		t.Fatal("a failed lookup answers the frame")
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"code":"STORAGE_ERROR"`) || !strings.Contains(frame, `"retryable":true`) {
		t.Fatalf("want a retryable STORAGE_ERROR, got %s", frame)
	}
}

func TestAccountMissing_anAccountCreatedSinceTheSocketOpenedPasses(t *testing.T) {
	accountless()
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	if accountMissing(inboundFrame{Kind: "rpc", ID: "r4", Op: "presence.update"}) {
		t.Fatal("a wallet that now maps to an account is not refused")
	}
	if callerUserID != "user-1" {
		t.Fatalf("the socket learns its account; got %q", callerUserID)
	}
}

// A member re-admitted to a group opened it
// before their acceptance landed. The subscription was refused and the answer
// said "subscribed", so the client never asked again and nothing published on
// the topic — a key handed over to it included — reached the device.
func subscriber() {
	oh.ResetHost()
	callerUserID = "user-c"
	clientID = "c1"
}

func TestHandleSubscribe_namesTheTopicItRefusedAndDoesNotBridgeIt(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows, oh.NoRows)} // not an accepted participant

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s1", Topics: []string{"conversation/g1"}})

	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("a refused topic is not bridged; bridged %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	for _, want := range []string{`"kind":"rpc_result"`, `"subscribed":[]`, `"refused":["conversation/g1"]`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}

func TestHandleSubscribe_bridgesAMembersTopicAndRefusesNothing(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{oh.BatchOf(convs("g1"), oh.NoRows)}

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s2", Topics: []string{"conversation/g1", "user/user-c/feed"}})

	if strings.Join(oh.Host.Bridged, ",") != "conversation/g1,user/user-c/feed" {
		t.Fatalf("both bridged; got %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"subscribed":["conversation/g1","user/user-c/feed"]`) ||
		!strings.Contains(frame, `"refused":[]`) {
		t.Fatalf("all subscribed, none refused: %s", frame)
	}
}

func TestHandleSubscribe_aFailedMembershipReadIsNotARefusal(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{``} // the read itself failed

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s3", Topics: []string{"conversation/g1"}})

	frame := oh.Host.Publishes[0].Data
	for _, want := range []string{`"code":"SUBSCRIBE_FAILED"`, `"retryable":true`, `"failed":["conversation/g1"]`, `"refused":[]`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}

func TestHandleSubscribe_anotherUsersTopicIsRefusedByName(t *testing.T) {
	subscriber()

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s4", Topics: []string{"user/user-x/feed", "user/user-c/feed"}})

	if strings.Join(oh.Host.Bridged, ",") != "user/user-c/feed" {
		t.Fatalf("only the caller's own feed is bridged; got %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"refused":["user/user-x/feed"]`) ||
		!strings.Contains(frame, `"reasons":{"user/user-x/feed":"not_a_reader"}`) {
		t.Fatalf("another user's feed is refused by name: %s", frame)
	}
}

// A group's admins' topic was refused as
// "not a topic", so an owner heard of a join request only on its next pull.
func TestHandleSubscribe_aGroupsAdminsTopicIsBridgedForAnAdmin(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows, convs("g1"))}

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "a1", Topics: []string{"group/g1/admins"}})

	// MUTATION: the admins' topic left out of isPrivateEventTopic — refused as not_a_topic.
	if strings.Join(oh.Host.Bridged, ",") != "group/g1/admins" {
		t.Fatalf("an admin's admins' topic is bridged; got %v", oh.Host.Bridged)
	}
	if frame := oh.Host.Publishes[0].Data; !strings.Contains(frame, `"refused":[]`) {
		t.Fatalf("nothing refused: %s", frame)
	}
}

func TestHandleSubscribe_aGroupsAdminsTopicIsRefusedToAMember(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{oh.BatchOf(convs("g1"), oh.NoRows)} // a member, not an owner or admin

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "a2", Topics: []string{"group/g1/admins"}})

	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("a member's subscription is not bridged; bridged %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"refused":["group/g1/admins"]`) ||
		!strings.Contains(frame, `"group/g1/admins":"not_a_reader"`) {
		t.Fatalf("refused as not_a_reader: %s", frame)
	}
}

// Nobody subscribes to a call. `call/<id>` was shared by every
// party's socket, checked once at the subscribe, and the bridge
// outlived the party's partyhood for as long as their socket stayed up. A
// call's frames now reach each current party's own inbox.
func TestHandleSubscribe_aCallTopicIsRefusedWithItsOwnReasonAndNoRead(t *testing.T) {
	subscriber()
	oh.Host.BatchResults = []string{oh.BatchOf(convs("abc"), oh.NoRows)} // never read: a party is refused too

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "c1", Topics: []string{"call/abc", "call/a/b"}})

	// MUTATION: the branch kept — a party bridged once, for as long as
	// the socket lives.
	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("no call topic is bridged; bridged %v", oh.Host.Bridged)
	}
	if len(oh.Host.Queries) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused before any read; got %d %d", len(oh.Host.Queries), len(oh.Host.TxOps))
	}
	frame := oh.Host.Publishes[0].Data
	// MUTATION: refused as "not a topic" or "not a reader" — a client could not
	// tell a call it is no party to from a topic that no longer exists.
	for _, want := range []string{`"kind":"rpc_result"`, `"subscribed":[]`, `"refused":["call/abc","call/a/b"]`,
		`"call/abc":"call_topic_removed"`, `"call/a/b":"call_topic_removed"`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}

func TestHandleSubscribe_theCallersOwnCallSignalInboxIsBridgedAndNoOneElses(t *testing.T) {
	subscriber()

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "c2", Topics: []string{"user/user-c/call-signal", "user/user-x/call-signal"}})

	// MUTATION: an inbox open to another account hands that user's calls to
	// whoever names them.
	if strings.Join(oh.Host.Bridged, ",") != "user/user-c/call-signal" {
		t.Fatalf("the caller's own inbox only; got %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"reasons":{"user/user-x/call-signal":"not_a_reader"}`) {
		t.Fatalf("another's inbox is refused by name: %s", frame)
	}
}

// Every topic under a user is that user's
// alone — not only feed/settings/account. Another account's /blocks, /requests,
// /devices, /profile and /calls were bridged to anyone who asked.
func TestHandleSubscribe_everyTopicUnderAnotherUserIsRefused(t *testing.T) {
	subscriber()
	others := []string{
		"user/user-x/blocks", "user/user-x/requests", "user/user-x/devices",
		"user/user-x/profile", "user/user-x/calls", "user/user-x/feed",
	}

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s5", Topics: others})

	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("none of another user's topics may be bridged; bridged %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	for _, topic := range others {
		if !strings.Contains(frame, `"`+topic+`"`) {
			t.Fatalf("%s must be named as refused: %s", topic, frame)
		}
	}
}

func TestHandleSubscribe_everyTopicUnderTheCallersOwnUserIsBridged(t *testing.T) {
	subscriber()
	own := []string{
		"user/user-c/blocks", "user/user-c/requests", "user/user-c/devices",
		"user/user-c/profile", "user/user-c/calls", "user/user-c/feed",
		"user/user-c/settings", "user/user-c/account",
	}

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s6", Topics: own})

	if strings.Join(oh.Host.Bridged, ",") != strings.Join(own, ",") {
		t.Fatalf("all of the caller's own topics are bridged; got %v", oh.Host.Bridged)
	}
}

// The server's push-trigger topics carry
// who writes to, reads in, or calls into which conversation. They were bridged
// to any socket that asked; only the topics a client subscribes to pass now.
func TestHandleSubscribe_refusesEveryTopicNoClientSubscribesTo(t *testing.T) {
	subscriber()
	internal := []string{
		"messages:new", "badges:cursor-advanced", "calls:invite", "requests:join",
		"requests:dm", "requests:invite",
		"conversation/g1/call", "call/", "call/a/b", "users/global/x", "anything",
		// The one topic every signed-in socket could hear is closed.
		"users/global",
	}

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s6", Topics: internal})

	// MUTATION: dropping the private-topic check bridges all of them.
	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("none of these may be bridged; bridged %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"refused":["messages:new","badges:cursor-advanced"`) || !strings.Contains(frame, `"subscribed":[]`) {
		t.Fatalf("each is refused by name: %s", frame)
	}
	if !strings.Contains(frame, `"messages:new":"not_a_topic"`) || !strings.Contains(frame, `"call/a/b":"call_topic_removed"`) {
		t.Fatalf("each is refused with its reason: %s", frame)
	}
}

// There is no shared topic. `users/global` was
// the one every signed-in socket could hear — each profile edit, tier and
// vanish — and it is refused like any name that is no topic. A subscription that
// reached the gateway directly hears nothing because no function
// publishes on it any more; the router's own refusal is the second gate.
func TestHandleSubscribe_bug880_usersGlobalIsNoTopic(t *testing.T) {
	subscriber()

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "s7", Topics: []string{"users/global", "presence/global"}})

	// presence/global is gone too: presence is per user and gated.
	// MUTATION: the shared-topic exception back — users/global is bridged again.
	if len(oh.Host.Bridged) != 0 {
		t.Fatalf("neither passes; bridged %v", oh.Host.Bridged)
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"users/global":"not_a_topic"`) {
		t.Fatalf("users/global is refused by name; got %s", frame)
	}
}

// A user's presence is no topic any more — a contact polls
// it on the door it holds (`door.presence`). A subscription to the old
// presence topics is refused as no topic, and nothing is read to judge it.
func TestHandleSubscribe_presenceIsNoTopic(t *testing.T) {
	subscriber()

	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "p1", Topics: []string{"presence/u/peer", "presence/store"}})

	// MUTATION: the presence branch back in isPrivateEventTopic — a DM relation
	// the server no longer holds is asked, and a peer's presence is bridged.
	if len(oh.Host.Bridged) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing bridged, nothing read; bridged %v reads %d", oh.Host.Bridged, len(oh.Host.TxOps))
	}
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"presence/u/peer":"not_a_topic"`) || !strings.Contains(frame, `"presence/store":"not_a_topic"`) {
		t.Fatalf("refused as no topic, by name: %s", frame)
	}
}

// The ops that moved into the account's sealed records left the socket's
// order: a record's version is its order (compare-and-set), and a removed op
// kept here would hide that it is gone.
func TestRunsInOrder_W1_theRecordOpsAreNotHere(t *testing.T) {
	for _, op := range []string{"conversation.pin", "conversation.unpin", "conversation.mute",
		"conversation.unmute", "block.user", "block.user-remove", "account-record.put", "account-record.delete"} {
		if runsInOrder[op] {
			t.Fatalf("%s is not run in its place", op)
		}
	}
}

// convs is the rows of a membership or administration read.
func convs(ids ...string) []map[string]interface{} {
	rows := make([]map[string]interface{}, len(ids))
	for i, id := range ids {
		rows[i] = map[string]interface{}{"conversation_id": id}
	}
	return rows
}

// peers is the rows of a presence peers read.
func peers(ids ...string) []map[string]interface{} {
	rows := make([]map[string]interface{}, len(ids))
	for i, id := range ids {
		rows[i] = map[string]interface{}{"user_id": id}
	}
	return rows
}

// bridgedPrivately subscribes the caller to `topics` as a member of every
// conversation, an admin of every group and a peer of every user they name.
func bridgedPrivately(t *testing.T, members, admins, peerIDs []string, topics ...string) {
	t.Helper()
	subscriber()
	privateBridged = map[string]bool{}
	privateCheckedAtMs = 0
	batch := oh.BatchOf(convs(members...), convs(admins...))
	if len(peerIDs) > 0 {
		batch = oh.BatchOf(convs(members...), convs(admins...), peers(peerIDs...))
	}
	oh.Host.BatchResults = []string{batch}
	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "p2", Topics: topics})
	if len(oh.Host.Bridged) != len(topics) {
		t.Fatalf("all bridged first; got %v", oh.Host.Bridged)
	}
	oh.Host.Publishes = nil
}

// A removed member's conversation bridge, and a demoted admin's
// admins' bridge, were checked once and lived as long as the socket.
func TestPing_U1_tearsDownTheBridgesOfAMembershipAndARoleThatEnded(t *testing.T) {
	bridgedPrivately(t, []string{"g1", "g2"}, []string{"g1"}, nil,
		"conversation/g1", "conversation/g2", "group/g1/admins", "user/user-c/feed")

	// Removed from g2, demoted in g1, a minute on.
	privateCheckedAtMs = 0
	oh.Host.BatchResults = []string{oh.BatchOf(convs("g1"), oh.NoRows)}
	recheckPrivateBridges()

	// MUTATION: the recheck of presence alone — the removed member hears g2's
	// messages, the demoted admin its join requests and bans, for good.
	got := append([]string{}, oh.Host.Unbridged...)
	sort.Strings(got)
	if strings.Join(got, ",") != "conversation/g2,group/g1/admins" {
		t.Fatalf("the ended membership's and role's bridges go, nothing else; unbridged %v", got)
	}
	// The caller's own topic is never judged again: it is theirs.
	if privateBridged["user/user-c/feed"] {
		t.Fatal("an own topic is not a revocable bridge")
	}
	// The client is told by name, so it takes the topics again once it may.
	frame := oh.Host.Publishes[0].Data
	if !strings.Contains(frame, `"kind":"subscriptions_ended"`) ||
		!strings.Contains(frame, `"conversation/g2":"not_a_reader"`) {
		t.Fatalf("told by name; got %s", frame)
	}
}

func TestPing_U1_aFailedRecheckReadKeepsEveryBridgeAndSaysSo(t *testing.T) {
	bridgedPrivately(t, []string{"g1"}, nil, nil, "conversation/g1")
	privateCheckedAtMs = 0
	oh.Host.BatchResults = []string{``}
	recheckPrivateBridges()
	// MUTATION: a failed read taken for "no longer a member" — every chat goes deaf on a hiccup.
	if len(oh.Host.Unbridged) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing torn down on a failed read; unbridged %v", oh.Host.Unbridged)
	}
}

// A subscribe frame is bounded, and judged from one batched
// read whatever it names.
func TestHandleSubscribe_U11_aFramePastTheBoundIsRefusedBeforeAnyRead(t *testing.T) {
	subscriber()
	topics := make([]string, maxTopicsPerSubscribe+1)
	for i := range topics {
		topics[i] = "conversation/c" + strconv.Itoa(i)
	}
	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "big", Topics: topics})
	// MUTATION: no bound — thousands of topics judged in one frame.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Bridged) != 0 ||
		!strings.Contains(oh.Host.Publishes[0].Data, `"code":"BAD_FRAME"`) {
		t.Fatalf("refused whole before any read; got %v", oh.Host.Publishes)
	}
}

func TestHandleSubscribe_U11_aFullFrameIsOneRead(t *testing.T) {
	subscriber()
	topics := make([]string, maxTopicsPerSubscribe)
	ids := make([]string, maxTopicsPerSubscribe)
	for i := range topics {
		ids[i] = "c" + strconv.Itoa(i)
		topics[i] = "conversation/" + ids[i]
	}
	oh.Host.BatchResults = []string{oh.BatchOf(convs(ids...), oh.NoRows)}
	handleSubscribe(inboundFrame{Kind: "subscribe", ID: "full", Topics: topics})
	// MUTATION: a read per topic — a frame is as many reads as it has topics.
	if len(oh.Host.TxOps) != 1 || len(oh.Host.Queries) != 0 || len(oh.Host.Bridged) != maxTopicsPerSubscribe {
		t.Fatalf("one batched read, every topic bridged; batches %d queries %d bridged %d",
			len(oh.Host.TxOps), len(oh.Host.Queries), len(oh.Host.Bridged))
	}
}

// A build below the namespace's minimum is refused by name, on
// every call and subscription; a namespace whose minimum is unreadable says so.
func minRows(ios, android string) string {
	return `{"rows":[{"platform":"android","min_build":` + android + `},{"platform":"ios","min_build":` + ios + `}]}`
}

// minimums reads the minimums as the router does at ws_open, at a fixed time:
// the once-a-minute recheck runs only where a test moves the clock.
func minimums(t *testing.T, answer string) {
	t.Cleanup(func() {
		minimumBuilds, minimumBuildsBroken, minimumsReadAtMs, minimumsUnread = map[string]int64{}, "", 0, false
	})
	oh.ResetHost()
	oh.Host.ClockMs = 1_000_000
	minimumBuilds, minimumBuildsBroken, minimumsUnread = map[string]int64{}, "the minimum builds were not read yet", true
	// Twice: a table that cannot be read is read again on the next frame.
	oh.Host.QueryResults = []string{answer, answer}
	loadMinimumBuilds()
}

func refusedWith(t *testing.T, f inboundFrame) string {
	t.Helper()
	if !buildRefused(f) {
		return ""
	}
	return oh.Host.Publishes[len(oh.Host.Publishes)-1].Data
}

func TestBuildRefused_holdsEachPlatformToItsMinimum(t *testing.T) {
	minimums(t, minRows("12", "40"))
	if got := refusedWith(t, inboundFrame{ID: "a", AppBuild: "12", AppPlatform: "ios"}); got != "" {
		t.Fatalf("iOS 12 meets its minimum: %s", got)
	}
	if got := refusedWith(t, inboundFrame{ID: "b", AppBuild: "11", AppPlatform: "ios"}); !strings.Contains(got, `"code":"APP_UPDATE_REQUIRED"`) {
		t.Fatalf("iOS 11 is below its minimum: %q", got)
	}
	// MUTATION: one minimum for both platforms — their build numbers are their own.
	if got := refusedWith(t, inboundFrame{ID: "c", AppBuild: "20", AppPlatform: "android"}); got == "" {
		t.Fatal("Android 20 is below Android's minimum, though above iOS's")
	}
}

func TestBuildRefused_aFrameThatStatesNoBuildIsHeldToTheHighestMinimum(t *testing.T) {
	minimums(t, minRows("12", "40"))
	// MUTATION: an absent build admitted — the old builds the minimum exists
	// to stop predate stating one.
	for _, f := range []inboundFrame{{ID: "d"}, {ID: "e", AppBuild: "39"}, {ID: "f", AppBuild: "x", AppPlatform: "ios"}} {
		if got := refusedWith(t, f); !strings.Contains(got, "APP_UPDATE_REQUIRED") {
			t.Fatalf("%+v must be refused: %q", f, got)
		}
	}
	if got := refusedWith(t, inboundFrame{ID: "g", AppBuild: "40"}); got != "" {
		t.Fatalf("40 meets the highest minimum: %s", got)
	}
}

func TestBuildRefused_noMinimumAdmitsEveryBuild_anUnreadableOrPartialOneRefusesByName(t *testing.T) {
	minimums(t, minRows("0", "0"))
	if got := refusedWith(t, inboundFrame{ID: "h"}); got != "" {
		t.Fatalf("no minimum: %s", got)
	}
	// MUTATION: a missing row read as "no minimum" — the builds it was set to
	// stop are admitted the moment the row goes missing.
	minimums(t, `{"rows":[{"platform":"android","min_build":0}]}`)
	if got := refusedWith(t, inboundFrame{ID: "i", AppBuild: "999", AppPlatform: "ios"}); !strings.Contains(got, "does not hold a minimum for ios and android") {
		t.Fatalf("a partial table is said: %q", got)
	}
}

func TestBuildRefused_aReadThatFailedIsTheDatabaseNotAnswering_neverAMisconfiguredNamespace(t *testing.T) {
	// Nothing read yet: waits for the database, retryable as any write it
	// did not take. MUTATION: said as NAMESPACE_MISCONFIGURED — a blip of the
	// database reads as an admin's mistake, and every write waits five minutes.
	minimums(t, `{"error":"database is locked"}`)
	if got := refusedWith(t, inboundFrame{ID: "j", AppBuild: "999", AppPlatform: "ios"}); !strings.Contains(got, `"code":"STORAGE_ERROR"`) {
		t.Fatalf("an unread minimum is the database not answering: %q", got)
	}
	// Read before, then a recheck fails: what was read stays held.
	minimums(t, minRows("10", "10"))
	oh.Host.QueryResults = []string{`{"error":"database is locked"}`}
	oh.Host.ClockMs += minimumRecheckMs
	// MUTATION: a failed recheck dropping the minimums — admitted, or every
	// socket refused for a blip.
	if got := refusedWith(t, inboundFrame{ID: "k", AppBuild: "5", AppPlatform: "ios"}); !strings.Contains(got, "APP_UPDATE_REQUIRED") {
		t.Fatalf("the minimum read before is held: %q", got)
	}
	if got := refusedWith(t, inboundFrame{ID: "l", AppBuild: "10", AppPlatform: "ios"}); got != "" {
		t.Fatalf("and a build that meets it goes: %q", got)
	}
}

func TestBuildRefused_neverAdmitsBeforeTheMinimumsWereRead(t *testing.T) {
	t.Cleanup(func() {
		minimumBuilds, minimumBuildsBroken, minimumsReadAtMs, minimumsUnread = map[string]int64{}, "", 0, false
	})
	oh.ResetHost()
	oh.Host.ClockMs = 1_000_000
	minimumBuilds, minimumBuildsBroken, minimumsUnread = map[string]int64{}, "the minimum builds were not read yet", true
	oh.Host.QueryResults = []string{minRows("50", "50")}
	// MUTATION: the package's zero value read as "no minimum" — a frame before
	// ws_open is admitted whatever its build.
	if got := refusedWith(t, inboundFrame{ID: "z", AppBuild: "1", AppPlatform: "ios"}); !strings.Contains(got, "APP_UPDATE_REQUIRED") {
		t.Fatalf("read on the first frame, and held to it: %q", got)
	}
}

func TestBuildRefused_aMisconfiguredMinimumIsRetryable_andReadAgainUntilItIsSet(t *testing.T) {
	minimums(t, `{"rows":[]}`)
	got := refusedWith(t, inboundFrame{ID: "j", AppBuild: "5", AppPlatform: "android"})
	// MUTATION: not retryable — every queued write of every device ends FAILED
	// while the namespace is misconfigured.
	if !strings.Contains(got, `"code":"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(got, `"retryable":true`) {
		t.Fatalf("a misconfigured minimum is retryable, by its own name: %q", got)
	}
	// MUTATION: read once per socket — an open socket stays refused after the
	// table is set.
	oh.Host.QueryResults = []string{minRows("0", "0")}
	if got := refusedWith(t, inboundFrame{ID: "k", AppBuild: "5", AppPlatform: "android"}); got != "" {
		t.Fatalf("the table set, the next frame is admitted: %q", got)
	}
}

func TestBuildRefused_aRaisedMinimumReachesAnOpenSocketWithinAMinute(t *testing.T) {
	minimums(t, minRows("0", "0"))
	if got := refusedWith(t, inboundFrame{ID: "l", AppBuild: "5", AppPlatform: "ios"}); got != "" {
		t.Fatalf("no minimum yet: %q", got)
	}
	oh.Host.QueryResults = []string{minRows("10", "10")}
	// Within the minute: not read again — one read a minute, not one a frame.
	oh.Host.ClockMs += minimumRecheckMs - 1
	if got := refusedWith(t, inboundFrame{ID: "m", AppBuild: "5", AppPlatform: "ios"}); got != "" {
		t.Fatalf("not read again within the minute: %q", got)
	}
	// MUTATION: read only at ws_open — a raised minimum never reaches the
	// sockets already open.
	oh.Host.ClockMs += 1
	if got := refusedWith(t, inboundFrame{ID: "n", AppBuild: "5", AppPlatform: "ios"}); !strings.Contains(got, "APP_UPDATE_REQUIRED") {
		t.Fatalf("read again after the minute, and held to it: %q", got)
	}
}

func TestBuildRefused_aDeviceRemovalAndAVanishGoOnAnyBuild(t *testing.T) {
	minimums(t, minRows("50", "50"))
	// MUTATION: the roster chain refused — a removal and a vanish are signed
	// on it, so neither is ever queued.
	for _, op := range []string{"device.revoke", "account.vanish", "roster.chain", "account.vanish-status"} {
		// MUTATION: refused like any call — a stolen phone stays on the
		// account until the owner updates the phone at hand.
		if got := refusedWith(t, inboundFrame{ID: "x", Kind: "rpc", Op: op, AppBuild: "1", AppPlatform: "ios"}); got != "" {
			t.Fatalf("%s goes on an old build: %q", op, got)
		}
	}
	// Nothing else, and never a subscription.
	if got := refusedWith(t, inboundFrame{ID: "y", Kind: "rpc", Op: "message.create", AppBuild: "1", AppPlatform: "ios"}); got == "" {
		t.Fatal("message.create is refused on an old build")
	}
	if got := refusedWith(t, inboundFrame{ID: "z", Kind: "subscribe", Op: "device.revoke", AppBuild: "1", AppPlatform: "ios"}); got == "" {
		t.Fatal("a subscribe is never exempt")
	}
	// Misconfigured too: the way out does not wait for the namespace's table.
	minimums(t, `{"rows":[]}`)
	if got := refusedWith(t, inboundFrame{ID: "w", Kind: "rpc", Op: "account.vanish"}); got != "" {
		t.Fatalf("account.vanish goes while the minimum is misconfigured: %q", got)
	}
}

// The exemption is the build's only: a removed device is refused a removal
// as it is everything else (accountMissing, deviceRefused run after it).
func TestWsFrame_aWayOutFromARemovedDeviceIsStillRefused(t *testing.T) {
	minimums(t, minRows("50", "50"))
	callerUserID, wallet, clientID, removedDevice = "u1", "w1", "c1", "d-gone"
	t.Cleanup(func() { callerUserID, wallet, clientID, removedDevice = "", "", "", "" })
	in := inboundFrame{ID: "r", Kind: "rpc", Op: "device.revoke", DeviceID: "d-gone", AppBuild: "1", AppPlatform: "ios"}
	// The router's own order (wsFrame). MUTATION: the exemption answering for
	// the whole frame — a removed phone revokes the owner's other devices on
	// an old build.
	if !(buildRefused(in) || accountMissing(in) || deviceRefused(in)) {
		t.Fatal("device.revoke from a removed device is refused")
	}
	if frame := oh.Host.Publishes[len(oh.Host.Publishes)-1].Data; !strings.Contains(frame, `"code":"DEVICE_REVOKED"`) {
		t.Fatalf("refused as a removed device: %s", frame)
	}
}

// A frame that names no device is judged as the device its session is bound
// to: a removed phone leaving the id out is the removed phone still.
func TestDeviceRefused_aFrameNamingNoDevice_isTheSessionsDevice(t *testing.T) {
	oh.ResetHost()
	callerUserID, wallet, clientID = "u1", "w1", "c1"
	t.Cleanup(func() { callerUserID, wallet, clientID, removedDevice = "", "", "", "" })
	oh.Host.BatchResults = []string{
		// The session's device: a phone the account removed.
		oh.BatchOf([]map[string]interface{}{{"device_id": "d-gone"}}),
		// Its standing: revoked.
		oh.BatchOf(oh.NoRows, []map[string]interface{}{{"device_id": "d-gone"}}, oh.NoRows, oh.NoRows,
			oh.BoundRows, []map[string]interface{}{{"device_id": "d-gone"}}),
	}
	// MUTATION: a frame with no device not asked about — the removed phone
	// changes the account's settings by leaving its id out.
	if !deviceRefused(inboundFrame{ID: "s", Kind: "rpc", Op: "user-settings.update"}) {
		t.Fatal("refused as the removed device it is")
	}
	if frame := oh.Host.Publishes[len(oh.Host.Publishes)-1].Data; !strings.Contains(frame, `"code":"DEVICE_REVOKED"`) {
		t.Fatalf("refused as a removed device: %s", frame)
	}

	// A session bound to no device names nothing yet: a phone provisioning.
	oh.ResetHost()
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows)}
	if deviceRefused(inboundFrame{ID: "t", Kind: "rpc", Op: "user.create"}) {
		t.Fatal("a session bound to no device is not refused for naming none")
	}
}

// The router is open to a device the namespace has yet to admit
// (function.yaml open_to_pending_devices), and it bridges topics ITSELF — no
// function hop the gateway would refuse. So it asks the gateway's question on
// every frame: a session the gateway holds pending is served the calls open to
// it (oh.OpOpenToPendingDevice) and nothing else.
func TestDeviceRefused_aSessionTheGatewayHoldsPendingIsServedOnlyTheOpenCalls(t *testing.T) {
	refusedAs := func(f inboundFrame) string {
		t.Helper()
		oh.Host.Publishes = nil
		if !deviceRefused(f) {
			return ""
		}
		frame := oh.Host.Publishes[len(oh.Host.Publishes)-1].Data
		for _, code := range []string{"DEVICE_PENDING_APPROVAL", "DEVICE_PENDING", "DEVICE_REVOKED"} {
			if strings.Contains(frame, `"code":"`+code+`"`) {
				return code
			}
		}
		return frame
	}
	pending := func() {
		oh.ResetHost()
		oh.Host.CallerDeviceState = oh.SessionDevicePending
		// No account resolved for the socket: the account's own rules pass.
		callerUserID, wallet, clientID = "", "w1", "c1"
		t.Cleanup(func() { callerUserID, wallet, clientID, removedDevice = "", "", "", "" })
	}

	pending()
	// MUTATION: the question not asked — a restricted session subscribes to the
	// account's own topics through the router, which no hop would refuse.
	if got := refusedAs(inboundFrame{ID: "s", Kind: "subscribe", Topics: []string{"user/u1/account"}}); got != "DEVICE_PENDING_APPROVAL" {
		t.Fatalf("a subscription from a restricted session is refused by the gateway's name; got %q", got)
	}
	for _, op := range []string{"message.create", "sync.deltas", "user-settings.update", "device.approve", "roster.publish"} {
		if got := refusedAs(inboundFrame{ID: "r", Kind: "rpc", Op: op}); got != "DEVICE_PENDING_APPROVAL" {
			t.Fatalf("%s from a restricted session is refused; got %q", op, got)
		}
	}
	// The frame says it can be asked again: a refresh after the approval ends it.
	if frame := oh.Host.Publishes[len(oh.Host.Publishes)-1].Data; !strings.Contains(frame, `"retryable":true`) {
		t.Fatalf("retryable: %s", frame)
	}
	// The calls open to it go through, every one the account's rules name.
	for _, op := range []string{
		"device.join-request", "device.join-status", "device.join-reveal", "roster.fetch", "roster.chain",
		"recovery.vault-status", "recovery.unlock", "recovery.start", "recovery.status", "recovery.complete",
	} {
		if got := refusedAs(inboundFrame{ID: "o", Kind: "rpc", Op: op}); got != "" {
			t.Fatalf("%s is open to a pending device and was refused: %q", op, got)
		}
	}

	// An admitted session, and one the gateway names no state for, are not
	// asked about here.
	for _, state := range []string{oh.SessionDeviceActive, ""} {
		pending()
		oh.Host.CallerDeviceState = state
		if got := refusedAs(inboundFrame{ID: "s", Kind: "subscribe", Topics: []string{"user/u1/account"}}); got != "" {
			t.Fatalf("state %q: not refused here; got %q", state, got)
		}
	}
}

// Two facts, two codes. A device no roster lists is told DEVICE_PENDING by the
// account's own rules — the fact the client waits on — before the gateway's
// question is asked; DEVICE_PENDING_APPROVAL is for the disagreement (the
// roster lists the device, or names none, and the gateway has not opened the
// session yet).
func TestDeviceRefused_theAccountsRulesAnswerBeforeTheGatewaysQuestion(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerDeviceState = oh.SessionDevicePending
	callerUserID, wallet, clientID = "u1", "w1", "c1"
	t.Cleanup(func() { callerUserID, wallet, clientID, removedDevice = "", "", "", "" })
	// The device it names has asked to join and nobody has answered: its standing.
	oh.Host.BatchResults = []string{oh.BatchOf(oh.NoRows, oh.NoRows, oh.NoRows,
		[]map[string]interface{}{{"status": "pending"}}, oh.NoRows, oh.NoRows)}

	if !deviceRefused(inboundFrame{ID: "s", Kind: "rpc", Op: "message.create", DeviceID: "d-new"}) {
		t.Fatal("refused")
	}
	frame := oh.Host.Publishes[len(oh.Host.Publishes)-1].Data
	// MUTATION: the gateway's question first — the client's wait for an
	// admission (DEVICE_PENDING) is never entered.
	if !strings.Contains(frame, `"code":"DEVICE_PENDING"`) || strings.Contains(frame, "DEVICE_PENDING_APPROVAL") {
		t.Fatalf("the account's refusal comes first; got %s", frame)
	}
}

// A group call's seat ops name functions that exist (`.` → `-`), are
// sent off (none overwrites a value an earlier send set), and are refused on a
// credential socket by name — there they would carry the seat's person.
func TestGroupCallOps_refusedOnACredentialSocket(t *testing.T) {
	for op := range callCapSocketOps {
		handler := opToHandlerName(op)
		if _, err := os.Stat(filepath.Join("..", handler, "function.go")); err != nil {
			t.Fatalf("%s routes to %s, which is no function: %v", op, handler, err)
		}
		if runsInOrder[op] {
			t.Fatalf("%s must be async-dispatched", op)
		}
		oh.ResetHost()
		handleRPC(inboundFrame{Kind: "rpc", ID: "g1", Op: op, Payload: []byte(`{}`)})
		// MUTATION: a seat op served on the account's socket.
		if len(oh.Host.AsyncInvokes) != 0 || len(oh.Host.Invokes) != 0 ||
			!strings.Contains(oh.Host.Publishes[0].Data, `"code":"SEAT_OP_NEEDS_CAP_SOCKET"`) {
			t.Fatalf("%s refused on a credential socket: %+v", op, oh.Host.Publishes)
		}
	}
	if len(callCapSocketOps) != 7 {
		t.Fatalf("the seven seat ops: %v", callCapSocketOps)
	}
	// The reaper is no op of anyone's; the old group call functions are gone.
	raw, err := os.ReadFile(filepath.Join("..", "group-call-reap", "function.yaml"))
	if err != nil || !strings.Contains(string(raw), "internal: true") {
		t.Fatalf("group-call-reap is internal: %v", err)
	}
	for _, gone := range []string{"group-call-escalate", "group-call-addable", "group-call-push-handler"} {
		if _, err := os.Stat(filepath.Join("..", gone)); err == nil {
			t.Fatalf("%s is deleted", gone)
		}
	}
}
