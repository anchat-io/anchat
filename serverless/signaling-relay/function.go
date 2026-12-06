// signaling-relay — ephemeral relay for live call signaling.
//
// Clients invoke this op to deliver opaque (caller-encrypted) signaling
// payloads. The gateway routes the call via the persistent WS rpc-router; this
// function publishes the message wrapped in the canonical `{kind:"event",
// topic, data}` envelope (WrapEvent) and any WS subscriber on the topic
// receives it as a kind:"event" frame.
//
// ENVELOPE CONTRACT (root cause of a past invite-drop): pubsub
// deliveries reach WS clients VERBATIM — the bridge does not wrap. Every
// publisher targeting a WS-bridged topic must therefore self-wrap (wakes do
// it via WrapWake/PublishWake). This relay used raw PubSubPublish, so its
// messages arrived kind-less and WsRpcClient.handleMessage dropped every
// one — callers' WS invites (and their 3s retransmits) never reached the
// callee, starving the deferred answer while the VoIP-push ring leg kept
// working (its publishers self-wrap).
//
// Why route ephemeral signaling through a function instead of a raw client
// "publish" frame:
//   - Gives the gateway one authn'd hop to decide who receives it.
//   - Single insertion point for rate-limiting and abuse detection later.
//
// ONE REQUEST (payloads are opaque blobs, E2E-encrypted by the caller — this
// layer does not inspect them):
//   - {call_id, message} — a Space's frame (its `call_id` is the Space's id:
//     SDP, ICE, mute, end), delivered to each CURRENT party of the Space but
//     the caller, on their own inbox `user/<uid>/call-signal`, decided here
//     when it is sent (oh.CallPartiesOf). There is no call topic:
//     `call/<id>` was a shared topic every party subscribed to, checked once at
//     subscribe, and a party who stopped being one kept hearing it for as long
//     as their socket stayed up. The router refuses it by name.
//
// A 1:1 call is not relayed here: its ring is a deposit through
// the callee's door and every later frame goes through the other party's door
// (`mailbox.relay`). The `topic` request that rang a callee's calls topic is
// gone with the 1:1 call's server row (call-start), which was what judged it.
// Nor is a group call: its seats name nobody, and its pairwise
// frames go through each pair's doors the same way. The `to` request that sent
// a group call's frame to one party went with it.
//
// No persistence, no events-log row — fire-and-forget pubsub.
//
// WHAT THIS RELAY VOUCHES FOR
//
//   - Who sent it. `userId` is the caller's JWT subject, written here over
//     whatever the client put there. Receivers open a frame on the sessions of
//     the account it names, so a name the sender chose would let one account
//     attribute its frames to another — refused by the crypto, but only after
//     the receiver spent a session lookup and logged a failure that was really
//     an impersonation.
//   - Which call a frame is of. `callId` is the call this relay delivered it
//     for, written over whatever the client put there: the inbox carries every
//     call's frames, and the receiver files a frame under the call the relay
//     checked, never under one the sender named.
//   - That a call's frame comes from a current party to it and reaches only its
//     current parties: as the server's committed state records them (a
//     Space's seated, current members while it is live),
//     never as the frame claims. A former party is told so
//     (`no_longer_a_party`) apart from one never a party
//     (`not_a_party_to_the_call`).
//
// The payloads stay opaque: sealed on the sender's device, opened on the
// recipient's, never read here.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	// CallID: a Space's frame, for its current parties.
	CallID  string                 `json:"call_id"`
	Message map[string]interface{} `json:"message"`
}

// serverEnvelopeFields are the fields a server event is recognised by
// (oramahost WakeUp / WrapEvent, and the gateway's `_orama` control events).
var serverEnvelopeFields = []string{"seq", "server_timestamp", "ids", "topic", "_orama"}

// reasonNotAPartyToCall — a frame for a call whose committed state never
// named the caller as a party: one answer for "no such call" and "not yours",
// so the caller learns nothing about which call ids exist.
const reasonNotAPartyToCall = "not_a_party_to_the_call"

// reasonNoLongerAParty — a frame from a former party: the call or the Space
// ended, the seat was left or kicked, the group membership ended. A fact of
// its own, told only to someone the call did name, so it reveals nothing to a
// prober; the sender's last frames racing the end hear it, and the ending's
// own event (call.ended, space.*, participant.removed-self) tells their device
// why.
const reasonNoLongerAParty = "no_longer_a_party"

// publishChunk bounds one pubsub_publish_batch call (the host takes about 100).
// A Space seats at most 100 people (SpaceLimits), so a frame is one call.
const publishChunk = 100

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.CallID == "" {
		oh.AckError("VALIDATION_FAILED", "a relay names its call", false)
		return
	}
	if req.Message == nil {
		oh.AckError("VALIDATION_FAILED", "message is required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	req.Message["userId"] = caller
	// A peer's frame never carries the fields the server's own events are
	// recognised by: a recipient reading `seq` from a frame written here took
	// it for a server event (security review of Spaces S2). The frames this
	// relay exists for use none of them.
	for _, k := range serverEnvelopeFields {
		delete(req.Message, k)
	}

	deliver(req, caller)
}

// deliver publishes a call's frame to each current party but the caller, on
// their own inbox — read now, from the committed state (oh.CallPartiesOf).
func deliver(req request, caller string) {
	parties, ok := oh.CallPartiesOf(caller, req.CallID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not check who is on that call", true)
		return
	}
	switch parties.Standing {
	case oh.NotACallParty:
		oh.AckReason("AUTH_FORBIDDEN", reasonNotAPartyToCall, false, nil)
		return
	case oh.FormerCallParty:
		oh.AckReason("AUTH_FORBIDDEN", reasonNoLongerAParty, false, nil)
		return
	}
	recipients := parties.Recipients
	req.Message["callId"] = req.CallID
	msgs := make([]oh.TopicMessage, 0, len(recipients))
	for _, uid := range recipients {
		topic := oh.CallSignalTopic(uid)
		// Canonical WS event envelope — see ENVELOPE CONTRACT in the header.
		msgs = append(msgs, oh.TopicMessage{Topic: topic, Data: oh.WrapEvent(topic, req.Message)})
	}
	for start := 0; start < len(msgs); start += publishChunk {
		end := start + publishChunk
		if end > len(msgs) {
			end = len(msgs)
		}
		if !oh.PubSubPublishBatch(msgs[start:end]) {
			oh.AckError("SERVER_ERROR", "publish failed", true)
			return
		}
	}
	// How many parties it went to: a count the read made, 0 when the caller is
	// alone in the call (a Space nobody else sits in yet).
	oh.AckOk(map[string]interface{}{"ok": true, "delivered": len(msgs)})
}
