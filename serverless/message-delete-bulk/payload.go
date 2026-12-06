package main

// Payloads the deletion's commit builds from the rows it wrote, as SQL.

// stampedIDs is the JSON array, in order, of the messages of the conversation
// `conv` among `among` (a SELECT of ids) that this commit deleted: the rows it
// stamped with the seq it allocated on `topic`. Every message's `server_seq`
// is a seq of its conversation's topic, so only the rows this commit wrote
// carry that one. A json() value, so it nests as an array, never as text. Its
// placeholders, where `conv`, `among` and `topic` are ones, come in that order.
func stampedIDs(conv, topic, among string) string {
	return `json((SELECT json_group_array(x.message_id) FROM (
	          SELECT sm.message_id FROM messages sm
	           WHERE sm.conversation_id = ` + conv + ` AND sm.message_id IN ` + among + `
	             AND sm.server_seq = (SELECT next_seq FROM event_seq WHERE topic = ` + topic + `)
	           ORDER BY sm.message_id) x))`
}

// deletionJSON is `messages.deleted`'s payload over `d`, the row naming the
// conversation, the time and the ids (stampedIDs) — the shape
// applyMessagesDeleted reads.
func deletionJSON(d string) string {
	return `json_object('conversation_id', ` + d + `.conversation_id, 'message_ids', json(` + d + `.message_ids),
	                   'deleted_at', ` + d + `.deleted_at, 'server_timestamp', (unixepoch('now') * 1000))`
}
