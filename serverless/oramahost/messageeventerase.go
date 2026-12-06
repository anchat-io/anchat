package oramahost

// A DELETED MESSAGE'S BODY LEAVES THE EVENTS LOG IN THE COMMIT THAT DELETES IT.
//
// The conversation's own events (`message.new`, `message.edited`) carry the
// whole row, the sealed body and its metadata (the attachment descriptors)
// included (MessageJSON). `sync.deltas` serves the events log as
// it is, and a public group's new member reads its conversation topic from the
// start: so a message deleted, or a vanished member's message, was handed to
// every member who joined within the log's 7 days, and opened with the group's
// archive key. Blanking the row was not enough: the body was kept in a second
// place.
//
// Every writer that leaves a message deleted rewrites, in its own commit, each
// event of the message on its conversation's topic to a TOMBSTONE: the ids, the
// positions, the time it was deleted, an empty body and no metadata. The
// event keeps its seq and its type, so a page from 0 is still whole (the
// client lays it in as the tombstone row a delete leaves, nothing opened). Not
// a filter in `sync.deltas`:
// that would keep the body on the server, and make the log and the page two
// representations of one fact.

// messageEventTombstone is the payload an erased message event becomes, built
// from the event's own `data`. Args: the deleted_at.
const messageEventTombstone = `json_object(
	'message_id', json_extract(data, '$.message_id'),
	'conversation_id', json_extract(data, '$.conversation_id'),
	'sender_id', json_extract(data, '$.sender_id'),
	'created_seq', json_extract(data, '$.created_seq'),
	'sent_at', json_extract(data, '$.sent_at'),
	'content_type', json_extract(data, '$.content_type'),
	'encryption_version', json_extract(data, '$.encryption_version'),
	'server_seq', json_extract(data, '$.server_seq'),
	'server_timestamp', json_extract(data, '$.server_timestamp'),
	'encrypted_content', '',
	'metadata', NULL,
	'deleted_at', ?)`

// ErasedMessageEventTypes are the events that carry a message's body.
const ErasedMessageEventTypes = `('message.new', 'message.edited')`

// EraseMessageEventsOp rewrites to its tombstone, deleted at `deletedAt`,
// every body-carrying event `scope` and `match` select. `scope` is over the
// key (topic, seq) and must bound both — the topic, and the seq from the
// message's position (MessageEventsFromSQL): the commit reads only that range
// of the log, never the topic's whole 7 days. `match` names the message(s) over
// the event's data and is read only for a row whose data is JSON (a row that
// is not carries no body a client can read: sync.deltas skips it). An event
// erased already keeps its first deletion time.
func EraseMessageEventsOp(deletedAt string, scope, match Cond) DBOp {
	args := append([]interface{}{deletedAt}, scope.Args...)
	return Exec(
		`UPDATE events SET data = `+messageEventTombstone+`
		 WHERE type IN `+ErasedMessageEventTypes+` AND (`+scope.SQL+`)
		   AND CASE WHEN json_valid(data)
		            THEN json_extract(data, '$.deleted_at') IS NULL AND (`+match.SQL+`)
		            ELSE 0 END`,
		append(args, match.Args...)...,
	)
}

// MessageEventsFromSQL is the lowest seq at which an event of the messages
// `idsSQL` selects (a subquery of message ids, its args the caller's) can stand
// on their conversation's topic: a message's events are at or after its
// `created_seq`, the seq its `message.new` took. A row with no position (from
// before migration 0067) bounds nothing: from 0.
func MessageEventsFromSQL(idsSQL string) string {
	return `(SELECT COALESCE(MIN(COALESCE(created_seq, 0)), 0) FROM messages WHERE message_id IN (` + idsSQL + `))`
}
