package main

// attachmentJSON is the `attachment.uploaded` payload over `message_attachments`
// as `a` and its message, `messages` as `m`: the row as the commit stored it,
// in the keys the event has always carried — size_bytes is the row's
// file_size; no file name, which only the sealed body carries — and where its message was created
// (created_seq). Its server_seq is the commit's stamp
// (oh.StampServerSeq). No arguments: it is placed inside ClientWrite.EventFrom.
// For wakesql.go, where the other payload expressions live.
func attachmentJSON(a, m string) string {
	return `json_object(
	          'attachment_id', ` + a + `.attachment_id,
	          'message_id', ` + a + `.message_id,
	          'conversation_id', ` + m + `.conversation_id,
	          'file_id', ` + a + `.file_id,
	          'mime_type', ` + a + `.mime_type,
	          'size_bytes', ` + a + `.file_size,
	          'attachment_type', ` + a + `.attachment_type,
	          'created_seq', ` + m + `.created_seq,
	          'server_timestamp', (unixepoch('now') * 1000))`
}
