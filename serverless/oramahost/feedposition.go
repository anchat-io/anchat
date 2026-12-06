package oramahost

import (
	"encoding/json"
	"fmt"
)

// A WAKE NAMES A POSITION ON ITS RECIPIENT'S OWN TOPIC, NEVER A SHARED ID.
//
// Apple, Google and the ntfy server see every wake. A conversation, message,
// Space, group, request or device id in the wakes of a public group's members
// is one value in all of them: whoever reads the providers' logs groups the
// members by it. So an account wake carries, where the device needs to know
// what it is about, `p`: the seq of the event the wake is about AS IT LANDED ON
// THE RECIPIENT'S OWN TOPIC (`user/<uid>/feed`, or `user/<uid>/account` for a
// security alert). Two accounts' topics are two counters: the members of one
// group get unrelated numbers for one message. The device maps the position to
// the item by reading its own topic there (the extension: `mailbox-peek` with
// `feed_seq`; the app: `sync.deltas`), through one projection (FeedPeekItemSQL).
//
// The search is BOUNDED: the newest matching event among the last
// FeedPositionWindow events of the topic, walked down from its tip on the
// (topic, seq) key. A wake is sent right after its event's commit, so the event
// is at or near the tip; one that is not there (pruned, a member who joined
// after the message, a busy topic past the window) is no position — absent,
// never 0 and never a guess. The wake then goes without `p` and the device
// shows the type's generic wording.

// FeedPositionWindow: how many of a topic's newest events a position is looked
// for in. Configuration: wide enough for the events a busy account's feed takes
// between a commit and its push (the push trigger is sent with the commit's own
// wakes), narrow enough that a miss costs a bounded read.
const FeedPositionWindow = 256

// The two of an account's topics a wake's position is on.
const (
	// PositionFeed is `user/<uid>/feed`: every account wake's but the security alert's.
	PositionFeed = "feed"
	// PositionAccount is `user/<uid>/account`: the security alert's (the device
	// join and recovery events).
	PositionAccount = "account"
)

// FeedRef says which event a wake is about, as each recipient's own topic
// holds it: the topic kind (PositionFeed, PositionAccount), the event's type
// ("" for any type), and the value one field of its data has (Field is a JSON
// path, `$.message_id`). A plain value: the server SQL lint reads it.
type FeedRef struct {
	Topic     string
	EventType string
	Field     string
	Value     string
}

// The fields a position is found by.
const (
	FieldMessageID      = "$.message_id"
	FieldConversationID = "$.conversation_id"
	FieldSpaceID        = "$.space_id"
	FieldDeviceID       = "$.device_id"
)

// The events the wakes are about, as they land on a member's own topic.
const (
	EventMessageNotice       = "message.notice"
	EventConversationCreated = "conversation.created"
	EventSpaceStarted        = "space.started"
	EventCursorAdvanced      = "receipt.cursor.advanced"
)

// FeedPositionsSQL reads, for every account of a JSON array, the seq of the
// newest event on its own topic of the ref's kind that matches the ref (0 when
// none in the window). One statement for a fan-out's chunk.
// Args: the topic suffix ("/feed" or "/account") twice, the event type twice,
// the field path, the value, the window, the accounts as a JSON array.
const FeedPositionsSQL = `SELECT u.value AS user_id, COALESCE((SELECT e.seq FROM events e
	 WHERE e.topic = 'user/' || u.value || ?
	   AND e.seq > COALESCE((SELECT s.next_seq FROM event_seq s WHERE s.topic = 'user/' || u.value || ?), 0) - ?
	   AND (? = '' OR e.type = ?)
	   AND json_extract(e.data, ?) = ?
	 ORDER BY e.seq DESC LIMIT 1), 0) AS seq
	 FROM json_each(?) u`

// validRef panics on a ref built wrong: this code's fault, which a test meets.
func validRef(ref FeedRef) {
	if ref.Topic != PositionFeed && ref.Topic != PositionAccount {
		panic("feed position: unknown topic kind " + ref.Topic)
	}
	if ref.Field == "" || ref.Value == "" {
		panic("feed position: a ref names no field or no value")
	}
}

// FeedPositionsOp is FeedPositionsSQL for `userIDs`.
func FeedPositionsOp(ref FeedRef, userIDs []string) DBOp {
	validRef(ref)
	list, _ := json.Marshal(userIDs)
	suffix := "/" + ref.Topic
	return Query(FeedPositionsSQL, suffix, suffix, FeedPositionWindow,
		ref.EventType, ref.EventType, ref.Field, ref.Value, string(list))
}

// FeedPositions reads each account's position of the ref's event: an account
// whose topic holds none in the window is absent. A failed read is an error,
// never "no position".
func FeedPositions(ref FeedRef, userIDs []string) (map[string]int64, error) {
	out := map[string]int64{}
	if len(userIDs) == 0 {
		return out, nil
	}
	op := FeedPositionsOp(ref, userIDs)
	var rows []struct {
		UserID string `json:"user_id"`
		Seq    int64  `json:"seq"`
	}
	if err := DBQueryV2(op.SQL, op.Args, &rows); err != nil {
		return nil, fmt.Errorf("feed positions read: %w", err)
	}
	for _, r := range rows {
		if r.Seq > 0 {
			out[r.UserID] = r.Seq
		}
	}
	return out, nil
}

// FeedPosition is one account's position of the ref's event, 0 when its topic
// holds none in the window.
func FeedPosition(ref FeedRef, userID string) (int64, error) {
	got, err := FeedPositions(ref, []string{userID})
	if err != nil {
		return 0, err
	}
	return got[userID], nil
}

// THE ONE PROJECTION A DEVICE MAPS A POSITION WITH (FeedPeekItemSQL).
//
// The event at (topic, seq), reduced to what a notification needs and nothing
// else — never a sender, a body, a name or a time:
//
//	message.notice           conversation_id (a room's PARENT group), room_conversation_id
//	                         (the room, only for a room's message), message_id
//	conversation.created     conversation_id (the group invited to)
//	space.started            conversation_id, space_id
//	receipt.cursor.advanced  conversation_id (the chat read, as read: a room's own)
//	any event naming a device (the account topic) device_id
//	any other event          kind "other"
//	nothing at that seq      kind "absent"
//
// `kind` is the event's type. The device composes from these exactly the keys
// a wake used to carry (conversationId, roomConversationId,
// messageId, spaceId, deviceId); the app's own reader of `sync.deltas`
// (src/infrastructure/notify/wakePosition.ts) maps the same table.

// FeedItem is a position read: the kind and the ids of the event there.
type FeedItem struct {
	Seq                int64  `json:"seq"`
	Kind               string `json:"kind"`
	ConversationID     string `json:"conversation_id,omitempty"`
	RoomConversationID string `json:"room_conversation_id,omitempty"`
	MessageID          string `json:"message_id,omitempty"`
	SpaceID            string `json:"space_id,omitempty"`
	DeviceID           string `json:"device_id,omitempty"`
}

// The kinds of a position read that name no item.
const (
	FeedItemAbsent = "absent"
	FeedItemOther  = "other"
)

// FeedPeekItemSQL reads the event at a position of an account's own topic.
// Args: the topic ("user/<uid>/feed" or "/account"), the seq.
const FeedPeekItemSQL = `SELECT e.type AS type,
	        COALESCE(json_extract(e.data, '$.conversation_id'), '') AS conversation_id,
	        COALESCE(json_extract(e.data, '$.message_id'), '') AS message_id,
	        COALESCE(json_extract(e.data, '$.space_id'), '') AS space_id,
	        COALESCE(json_extract(e.data, '$.device_id'), '') AS device_id,
	        COALESCE((SELECT gr.parent_group_id FROM group_rooms gr
	                   WHERE gr.conversation_id = json_extract(e.data, '$.conversation_id')), '') AS parent_group_id
	   FROM events e WHERE e.topic = ? AND e.seq = ?`

// FeedPeekRow is a row of FeedPeekItemSQL.
type FeedPeekRow struct {
	Type           string `json:"type"`
	ConversationID string `json:"conversation_id"`
	MessageID      string `json:"message_id"`
	SpaceID        string `json:"space_id"`
	DeviceID       string `json:"device_id"`
	ParentGroupID  string `json:"parent_group_id"`
}

// FeedItemOf is the projection of the rows FeedPeekItemSQL read at `seq` on a
// topic of kind `topicKind`: one row or none.
func FeedItemOf(topicKind string, seq int64, rows []FeedPeekRow) FeedItem {
	if len(rows) == 0 {
		return FeedItem{Seq: seq, Kind: FeedItemAbsent}
	}
	r := rows[0]
	item := FeedItem{Seq: seq, Kind: r.Type}
	if topicKind == PositionAccount {
		if r.DeviceID == "" {
			return FeedItem{Seq: seq, Kind: FeedItemOther}
		}
		item.DeviceID = r.DeviceID
		return item
	}
	switch r.Type {
	case EventMessageNotice:
		if r.ConversationID == "" || r.MessageID == "" {
			return FeedItem{Seq: seq, Kind: FeedItemOther}
		}
		item.ConversationID, item.MessageID = r.ConversationID, r.MessageID
		if r.ParentGroupID != "" {
			// A room's message: the tap opens its group with the room selected.
			item.ConversationID, item.RoomConversationID = r.ParentGroupID, r.ConversationID
		}
	case EventConversationCreated, EventCursorAdvanced:
		if r.ConversationID == "" {
			return FeedItem{Seq: seq, Kind: FeedItemOther}
		}
		item.ConversationID = r.ConversationID
	case EventSpaceStarted:
		if r.ConversationID == "" || r.SpaceID == "" {
			return FeedItem{Seq: seq, Kind: FeedItemOther}
		}
		item.ConversationID, item.SpaceID = r.ConversationID, r.SpaceID
	default:
		return FeedItem{Seq: seq, Kind: FeedItemOther}
	}
	return item
}

// OwnTopic is an account's own topic of a kind: `user/<uid>/feed` or
// `user/<uid>/account`.
func OwnTopic(userID, topicKind string) string { return "user/" + userID + "/" + topicKind }

// THE PEEK OF ONE POSITION (`mailbox-peek` with `feed_seq`, the iPhone's
// notification extension). The extension holds the mailbox's peek key and no
// session; it signs, under a label of its own (a page's signature is never a
// position read's, nor the reverse),
//
//	CanonicalBytes(LabelFeedPeek, mailbox_id, topic, feed_seq, at_min)
//
// and is answered the FeedItem at that seq of the mailbox's OWNER's topic
// (`mailboxes.user_id`): its own account's feed or account topic, one event at
// a time, as ids. The rest is the page peek's: one refusal for every
// credential failure, the window, the mailbox's budget.

// LabelFeedPeek is the first field of the bytes a position read signs.
const LabelFeedPeek = "anchat-feed-peek-v1"

// CanonicalFeedPeek — the exact bytes a position read signs.
func CanonicalFeedPeek(mailboxID, topicKind string, feedSeq, atMin int64) []byte {
	return CanonicalBytes(LabelFeedPeek, mailboxID, topicKind, feedSeq, atMin)
}

// VerifyFeedPeek reports whether `sig` is the peek key's signature over this
// position read's bytes.
func VerifyFeedPeek(peekPub, sig []byte, mailboxID, topicKind string, feedSeq, atMin int64) bool {
	return VerifyEd25519Strict(sig, CanonicalFeedPeek(mailboxID, topicKind, feedSeq, atMin), peekPub)
}

// MailboxOwnerKeySQL reads a mailbox's peek key and its owner. Args: the mailbox.
const MailboxOwnerKeySQL = `SELECT peek_pub, user_id FROM mailboxes WHERE mailbox_id = ?`

// THE PEEK OF A RANGE OF POSITIONS (`mailbox-peek` with `through_seq`, the
// iPhone's catch-up). APNs keeps only the LAST notification it holds for a
// device it cannot reach: a phone back from a while offline is handed one
// `message.new` of many, and every other chat goes untold. The wake's `p` says
// where the newest is on the account's own feed; the extension keeps the
// newest position it told and reads what lies between, in ONE request, signed
// under a label of its own (a single read's signature never reads a range, nor
// the reverse),
//
//	CanonicalBytes(LabelFeedPeekRange, mailbox_id, topic, after_seq, through_seq, limit, at_min)
//
// and is answered, for every position of the window (after_seq, through_seq]
// it covers, the FeedItem the single read answers there — `absent` named where
// the topic holds nothing, never left out — and, for a message's notice, the
// two of the server's own push gates the extension cannot judge from its
// directory: the account wrote it (`own`), or the account switched its
// notifications off for that conversation or for everything
// (`notifications_off`, message-push-handler's `selectRecipients`). A sender's
// id is never answered. The window covers at most `limit` (≤ FeedPeekRangeMax)
// positions, the newest: a longer one is `clipped` and its floor is said
// (`from_seq`). The rest is the single read's: the owner from
// `mailboxes.user_id`, one refusal, the window of minutes, the budget.

// LabelFeedPeekRange is the first field of the bytes a range read signs.
const LabelFeedPeekRange = "anchat-feed-peek-range-v1"

// FeedPeekRangeMax: the most positions one range read answers. The Android
// catch-up's window (wakePosition.ts CATCH_UP_WINDOW): a page of a JSON answer a
// notification extension parses in its memory budget.
const FeedPeekRangeMax = 200

// CanonicalFeedPeekRange — the exact bytes a range read signs.
func CanonicalFeedPeekRange(mailboxID, topicKind string, afterSeq, throughSeq, limit, atMin int64) []byte {
	return CanonicalBytes(LabelFeedPeekRange, mailboxID, topicKind, afterSeq, throughSeq, limit, atMin)
}

// VerifyFeedPeekRange reports whether `sig` is the peek key's signature over
// this range read's bytes.
func VerifyFeedPeekRange(peekPub, sig []byte, mailboxID, topicKind string, afterSeq, throughSeq, limit, atMin int64) bool {
	return VerifyEd25519Strict(sig, CanonicalFeedPeekRange(mailboxID, topicKind, afterSeq, throughSeq, limit, atMin), peekPub)
}

// FeedPeekRangeSQL reads the events of an account's own topic in a window, with
// FeedPeekItemSQL's columns and the two push gates of the event's conversation
// (its own: a room's row for a room's message, as the server gates it).
// Args: the owner (the sender test), the owner (the Settings switch), the owner
// (its participant row), the topic, the window's floor (exclusive), its top.
var FeedPeekRangeSQL = `SELECT e.seq AS seq, e.type AS type,
	        COALESCE(json_extract(e.data, '$.conversation_id'), '') AS conversation_id,
	        COALESCE(json_extract(e.data, '$.message_id'), '') AS message_id,
	        COALESCE(json_extract(e.data, '$.space_id'), '') AS space_id,
	        COALESCE(json_extract(e.data, '$.device_id'), '') AS device_id,
	        COALESCE((SELECT gr.parent_group_id FROM group_rooms gr
	                   WHERE gr.conversation_id = json_extract(e.data, '$.conversation_id')), '') AS parent_group_id,
	        CASE WHEN json_extract(e.data, '$.sender_id') = ? THEN 1 ELSE 0 END AS own,
	        CASE WHEN ` + NotificationsOffSQL("?") + `
	               OR EXISTS (SELECT 1 FROM conversation_participants cp
	                           WHERE cp.conversation_id = json_extract(e.data, '$.conversation_id')
	                             AND cp.user_id = ?
	                             AND COALESCE(cp.notifications_enabled, 1) = 0)
	             THEN 1 ELSE 0 END AS notifications_off
	   FROM events e WHERE e.topic = ? AND e.seq > ? AND e.seq <= ? ORDER BY e.seq`

// FeedPeekRangeRow is a row of FeedPeekRangeSQL.
type FeedPeekRangeRow struct {
	Seq int64 `json:"seq"`
	FeedPeekRow
	Own              int `json:"own"`
	NotificationsOff int `json:"notifications_off"`
}

// FeedRangeItem is one position of a range read: the single read's item, and
// for a message's notice the two gates.
type FeedRangeItem struct {
	FeedItem
	Own              bool `json:"own,omitempty"`
	NotificationsOff bool `json:"notifications_off,omitempty"`
}

// FeedRange is a range read's answer: every position of (FromSeq, ThroughSeq],
// oldest first.
type FeedRange struct {
	FromSeq    int64           `json:"from_seq"`
	ThroughSeq int64           `json:"through_seq"`
	Clipped    bool            `json:"clipped"`
	Items      []FeedRangeItem `json:"items"`
}

// FeedRangeFloor is the window a range read covers: (floor, through], at most
// `limit` positions, the newest; clipped when the asked window was longer.
func FeedRangeFloor(afterSeq, throughSeq, limit int64) (floor int64, clipped bool) {
	if throughSeq-afterSeq > limit {
		return throughSeq - limit, true
	}
	return afterSeq, false
}

// FeedRangeOf projects the rows FeedPeekRangeSQL read over (floor, through] of
// a topic of kind `topicKind`: one item per position, `absent` where no row
// is. A row outside the window, or two at one seq, is a broken read (an error).
func FeedRangeOf(topicKind string, floor, through int64, clipped bool, rows []FeedPeekRangeRow) (FeedRange, error) {
	bySeq := make(map[int64]FeedPeekRangeRow, len(rows))
	for _, r := range rows {
		if r.Seq <= floor || r.Seq > through {
			return FeedRange{}, fmt.Errorf("feed range: a row at %d outside (%d, %d]", r.Seq, floor, through)
		}
		if _, dup := bySeq[r.Seq]; dup {
			return FeedRange{}, fmt.Errorf("feed range: two rows at %d", r.Seq)
		}
		bySeq[r.Seq] = r
	}
	out := FeedRange{FromSeq: floor, ThroughSeq: through, Clipped: clipped,
		Items: make([]FeedRangeItem, 0, through-floor)}
	for seq := floor + 1; seq <= through; seq++ {
		r, held := bySeq[seq]
		if !held {
			out.Items = append(out.Items, FeedRangeItem{FeedItem: FeedItemOf(topicKind, seq, nil)})
			continue
		}
		item := FeedRangeItem{FeedItem: FeedItemOf(topicKind, seq, []FeedPeekRow{r.FeedPeekRow})}
		if item.Kind == EventMessageNotice {
			item.Own, item.NotificationsOff = r.Own == 1, r.NotificationsOff == 1
		}
		out.Items = append(out.Items, item)
	}
	return out, nil
}
