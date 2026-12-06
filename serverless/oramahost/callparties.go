package oramahost

import "sort"

// A CALL'S FRAMES REACH ITS CURRENT PARTIES, DECIDED WHEN EACH IS SENT
// (the root fix).
//
// A call's live signaling (SDP, ICE, accept/reject, mute, end) used to ride a
// shared topic, `call/<id>`, that every party's socket subscribed to. The
// subscription was checked once, when it was made, and then the
// bridge lived as long as the socket: the gateway keeps bridges in memory on
// the node that holds the socket, and no function can reach a socket on
// another node to take one down. So a party who stopped being one — removed
// from the group, kicked from the Space, the call ended by a block — went on
// receiving the call's frames for as long as their socket stayed up. The
// payloads were sealed end to end throughout; what leaked was who spoke when,
// and how much.
//
// Revoking a standing capability across nodes is the hard problem. Deciding at
// delivery removes it: nobody subscribes to a call. signaling-relay reads who
// the call's parties are NOW, from the committed state, and publishes each
// frame to each one's own inbox, `user/<uid>/call-signal` — a topic under the
// user, so the router bridges it to that user's sockets alone (TopicAccess),
// like every other `user/<uid>/…` topic. A party whose partyhood ended is not
// in the next read, so their next frame never leaves the relay.
//
// Its own topic, not the user's calls topic: `user/<uid>/calls` carries the
// server's call.* events (seq'd, in the events log, applied by the SyncEngine)
// and the one peer frame allowed beside them, the invite. Every SDP and ICE
// frame on it would reach the SyncEngine's subscription too, and a peer's frame
// would share a channel with what only the server may say (security review of
// Spaces S2). The inbox carries peer frames only, never a seq, never an event.
//
// WHO IS A CURRENT PARTY — one statement, read on the relay's call:
//
//   - A 1:1 call: none here. Its frames travel between the
//     two devices through each other's doors (`mailbox.relay`), and the server
//     holds no row naming its parties.
//   - A group call: none here. Its seats name nobody; its
//     pairwise frames travel between the parties' devices through each pair's
//     doors (`mailbox.relay`), like a 1:1 call's.
//   - A Space: the members holding a seat in it — a seat not left (a kick
//     frees every seat of the person: space-kick writes left_at with
//     kicked_at) — while the Space is live (not ended, not past its time limit),
//     who are still accepted, current members of its GROUP. A member who never
//     took a seat is no party: the frames are about the room, and a member
//     outside it has no call to apply them to. Each ending is a commit with
//     its event on the members' feeds: space.ended (space-end, space-reap,
//     EndIfHostGone), space.kicked (space-kick), space.participant_left
//     (space-leave, space-reap's silent and removed seats, FreeRevokedSeats),
//     and the membership's own end, participant.removed-self (participant-
//     remove) — which ends the partyhood at once, before space-reap frees the
//     seat.
//
// WHY A READ IS SOUND HERE, though a read before a commit is the hazard this
// codebase forbids for writes: the relay writes nothing. A read-before-commit
// hazard is a decision read before a change and then written as if nothing had
// changed. Here the read decides one ephemeral delivery and is discarded. A
// frame whose read follows an ending commit sees the commit (DBQueryInto is
// the leader-routed db_query, never a follower's view) and is not delivered; a
// frame whose read precedes it by a moment was sent while its recipients were
// parties, and delivering it is the same as having delivered it a moment
// earlier — the ending's own notice follows it on each device. Nothing is
// cached between frames.
//
// WHAT A PARTY'S DEVICES SEE: the inbox is per user, the frame per device. A
// frame is sealed for exactly the devices it is for (CallSignaling: the peer's
// roster devices before an accept, the one that accepted after it; a Space's
// frame, the roster devices of each member this device holds as seated and
// current — the parties read here, never the whole group), so the user's other devices receive
// bytes holding no envelope of theirs and drop them, as they did on the shared
// topic. A removed device is not on the roster the sender seals to, the router
// refuses it every new subscription (deviceRefused), and the gateway's session
// sweeper closes a socket whose device was revoked, with its bridges
// (wssession.Registry).

// callSignalSuffix is what a user's call-signal inbox ends with.
const callSignalSuffix = "/call-signal"

// CallSignalTopic is the inbox a call's frames reach `userID` on.
func CallSignalTopic(userID string) string { return "user/" + userID + callSignalSuffix }

// CallStanding is the caller's relation to a call, as the read finds it: three
// facts, never two of them in one answer.
type CallStanding int

const (
	// NotACallParty: the call has no row, or names the caller nowhere — never
	// a party. One answer for both: a prober learns nothing about which call
	// ids exist.
	NotACallParty CallStanding = iota
	// CallParty: a party to the call now.
	CallParty
	// FormerCallParty: the caller was a party (held a seat in the Space) and
	// no longer is — the Space ended, the seat was left or kicked, or the
	// membership of the group ended. Told
	// apart from "never" so a sender whose last frames race the end hears
	// that, not a refusal it would read as a fault.
	FormerCallParty
)

// Args: the call (Space), the caller.
//
// `parties` is every current party; `former` every account the call has ever
// had as one. The caller's own row is the second half's: present when the
// caller is a former party and no current one.
const callPartiesSQL = `WITH
 room AS (
   SELECT s.space_id, s.conversation_id,
          CASE WHEN s.ended_at IS NULL
                AND (s.ends_at IS NULL OR s.ends_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
               THEN 1 ELSE 0 END AS live
     FROM spaces s JOIN conversations c ON c.conversation_id = s.conversation_id
    WHERE s.space_id = ? AND c.conversation_type = 'GROUP'),
 seated AS (
   SELECT p.user_id FROM space_participants p JOIN room r ON r.space_id = p.space_id
    WHERE r.live = 1 AND p.left_at IS NULL
      AND EXISTS (SELECT 1 FROM conversation_participants m
                   WHERE m.conversation_id = r.conversation_id AND m.user_id = p.user_id
                     AND m.left_at IS NULL
                     AND (m.acceptance_status IS NULL OR m.acceptance_status = 'ACCEPTED'))),
 parties AS (
   SELECT DISTINCT user_id FROM seated),
 former AS (
   SELECT DISTINCT p.user_id FROM space_participants p JOIN room r ON r.space_id = p.space_id)
SELECT user_id, 1 AS current FROM parties
UNION ALL
SELECT user_id, 0 AS current FROM former
 WHERE user_id = ? AND user_id NOT IN (SELECT user_id FROM parties)`

// CallPartiesSQL is the statement, for the executed-SQL vector.
func CallPartiesSQL() string { return callPartiesSQL }

// CallParties is the read's answer for one caller.
type CallParties struct {
	Standing CallStanding
	// Recipients: every current party but the caller, sorted — whom a frame of
	// the caller's is delivered to. Empty unless Standing is CallParty.
	Recipients []string
}

// CallPartiesOf reads the call's current parties as `caller` sees them, and
// apart from it whether that could be told (ok=false: the read failed). "Could
// not tell" is never "not a party": signaling-relay answers it retryable.
func CallPartiesOf(caller, callID string) (CallParties, bool) {
	if caller == "" || callID == "" {
		return CallParties{Standing: NotACallParty}, true
	}
	var rows []struct {
		UserID  string `json:"user_id"`
		Current int    `json:"current"`
	}
	if !DBQueryInto(callPartiesSQL, []interface{}{callID, caller}, &rows) {
		return CallParties{}, false
	}
	out := CallParties{Standing: NotACallParty}
	var others []string
	for _, r := range rows {
		switch {
		case r.UserID == caller && r.Current == 1:
			out.Standing = CallParty
		case r.UserID == caller:
			out.Standing = FormerCallParty
		case r.Current == 1:
			others = append(others, r.UserID)
		}
	}
	if out.Standing == CallParty {
		sort.Strings(others)
		out.Recipients = others
	}
	return out, true
}
