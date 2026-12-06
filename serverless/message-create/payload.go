package main

// Payloads this send's commit builds from the row it wrote,
// as SQL over `messages` as the alias given. None takes an argument of its own
// except where said.

// pushTopic is the push trigger message-push-handler is subscribed to.
const pushTopic = "messages:new"

// pushWakeJSON is the wake published on `messages:new` exactly as
// message-push-handler parses it (`{kind:"event", topic, data:{topic, seq,
// type, ids, server_timestamp}}`, oh.WrapWake's shape): the ids it enriches
// from, and the seq where the message stands in its conversation.
func pushWakeJSON(m string) string {
	return `json_object('kind', 'event', 'topic', '` + pushTopic + `', 'data', json_object(
	          'topic', '` + pushTopic + `', 'seq', ` + m + `.created_seq, 'type', 'message.new',
	          'ids', json_object('message_id', ` + m + `.message_id, 'conversation_id', ` + m + `.conversation_id,
	                             'sender_id', ` + m + `.sender_id),
	          'server_timestamp', (unixepoch('now') * 1000)))`
}

// answerJSON is the send's answer, from its row: the message's id, its
// version and its place as the commit stamped them. Its two arguments, in
// order: the server timestamp the copies carry, and the recipients counted.
func answerJSON(m string) string {
	return `json_object('result', json_object(
	          'message_id', ` + m + `.message_id,
	          'server_seq', ` + m + `.server_seq,
	          'created_seq', ` + m + `.created_seq,
	          'server_timestamp', ?,
	          'recipients', ?))`
}
