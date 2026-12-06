package oramahost

import "strings"

// WHAT A CALLER MAY HEAR NOW, READ IN ONE BATCH.
//
// The router bridges a topic to a socket after TopicAccess said yes, and the
// gateway then forwards every event on it to that socket without asking again
// (Orama's ws_pubsub_bridge): a member removed, a DM blocked, an admin demoted
// kept hearing the topic for as long as the socket lived. And a subscribe frame
// was judged one read per topic, so a frame of thousands of topics was
// thousands of reads on a single-threaded socket.
//
// ReadableTopics answers the same question as TopicAccess for every topic at
// once, from two reads in one batch: the conversations the caller is a current,
// accepted member of, and the conversations whose admins' topic it may hear (an
// owner or admin of the governing group, IsAdminSQL's rule). The router judges a
// subscribe frame from it, and judges again, once a minute, every private bridge
// it holds, tearing down what no longer passes. No topic carries another
// account's presence: a contact reads it on the door it holds
// (`door.presence`).
//
// The rules are TopicAccess's, held equal by tests/specs/readable-topics-sql
// (the set statements against the per-topic ones, executed) and by
// readabletopics_test.go (Allows against TopicAccess, topic by topic).

// ParticipationSQL is the one read of "a current, accepted member of the
// conversation": ParticipationOf's. Args: the conversation, the user.
const ParticipationSQL = `SELECT 1 AS c FROM conversation_participants
		 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		   AND (acceptance_status IS NULL OR acceptance_status = 'ACCEPTED')
		 LIMIT 1`

// MemberConversationsSQL is ParticipationSQL for every conversation of the
// user at once (idx on user_id, left_at). Args: the user.
const MemberConversationsSQL = `SELECT conversation_id FROM conversation_participants
		 WHERE user_id = ? AND left_at IS NULL
		   AND (acceptance_status IS NULL OR acceptance_status = 'ACCEPTED')`

// AdministeredConversationsSQL is IsAdminSQL for every conversation at once:
// the conversations that are no room where the user is a current, accepted
// owner or admin, and the rooms of those groups. A room's own row grants
// nothing: only its group's does. Args: the user, twice.
const AdministeredConversationsSQL = `SELECT p.conversation_id AS conversation_id
		 FROM conversation_participants p
		 WHERE p.user_id = ? AND p.left_at IS NULL AND p.role IN ('OWNER', 'ADMIN')
		   AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
		   AND NOT EXISTS (SELECT 1 FROM group_rooms r WHERE r.conversation_id = p.conversation_id)
		UNION
		SELECT r.conversation_id AS conversation_id
		 FROM group_rooms r
		 JOIN conversation_participants p ON p.conversation_id = r.parent_group_id
		 WHERE p.user_id = ? AND p.left_at IS NULL AND p.role IN ('OWNER', 'ADMIN')
		   AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'`

// ReadableTopics is what a caller may hear, as read at one moment.
type ReadableTopics struct {
	caller  string
	members map[string]bool
	admins  map[string]bool
}

// ReadReadableTopics reads what `caller` may hear now. ok=false: a read
// failed, and nothing is known.
func ReadReadableTopics(caller string) (ReadableTopics, bool) {
	type idRow struct {
		ConversationID string `json:"conversation_id"`
	}
	var members, admins []idRow
	if err := DBQueryBatchInto(
		[]DBOp{Query(MemberConversationsSQL, caller), Query(AdministeredConversationsSQL, caller, caller)},
		[]interface{}{&members, &admins}); err != nil {
		return ReadableTopics{}, false
	}
	r := ReadableTopics{caller: caller, members: map[string]bool{}, admins: map[string]bool{}}
	for _, m := range members {
		r.members[m.ConversationID] = true
	}
	for _, a := range admins {
		r.admins[a.ConversationID] = true
	}
	return r, true
}

// Allows is TopicAccess's answer for `topic`, from what was read.
func (r ReadableTopics) Allows(topic string) bool {
	if r.caller == "" {
		return false
	}
	if strings.HasPrefix(topic, "user/") {
		rest := strings.TrimPrefix(topic, "user/")
		uid := rest
		if i := strings.Index(rest, "/"); i >= 0 {
			uid = rest[:i]
		}
		return uid == r.caller
	}
	if id := GroupAdminsTopicOf(topic); id != "" {
		return r.admins[id]
	}
	if strings.HasPrefix(topic, "conversation/") {
		rest := strings.TrimPrefix(topic, "conversation/")
		convID := rest
		if i := strings.Index(rest, "/"); i >= 0 {
			convID = rest[:i]
		}
		return r.members[convID]
	}
	return false
}

// NeedsRead reports whether judging `topic` for `caller` needs the reads of
// ReadReadableTopics; the caller's own topics are judged by name alone
// (TopicAccess, no read).
func NeedsRead(caller, topic string) bool {
	return IsRevocableTopic(caller, topic)
}

// IsRevocableTopic reports whether a bridge to `topic` can stop being the
// caller's while the socket lives: a conversation's, a group's admins'. A
// user's own topics are theirs for as long as they are.
func IsRevocableTopic(caller, topic string) bool {
	return GroupAdminsTopicOf(topic) != "" || strings.HasPrefix(topic, "conversation/")
}
