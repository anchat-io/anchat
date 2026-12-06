package oramahost

// A message version's id, and what a member is served of a message row
// (migrations 0114/0115).

// IsVersionID reports whether s is a version id as clients mint them: 128
// random bits, 32 lowercase hex digits. Checked by hand rather than with a
// regexp — TinyGo's regexp is slow to build and a counted repetition is not
// worth it for a fixed width.
func IsVersionID(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// MessageColumns is every `messages` column a member is served, by name. Never
// `SELECT *`: `sealed_by_device_id` and `created_ms` route and entitle a retry
// request and are not a member's to read, and a new column must be
// chosen for members rather than reach them by default.
const MessageColumns = `message_id, conversation_id, sender_id, encrypted_content,
	content_type, content_hash, reply_to_message_id, is_forwarded,
	forwarded_from_message_id, is_edited, metadata, encryption_version, sent_at,
	edited_at, deleted_at, server_seq, server_timestamp, client_status,
	client_failed_reason, created_seq, version_id`

// MessageColumnsM is MessageColumns qualified by the alias `m`.
const MessageColumnsM = `m.message_id, m.conversation_id, m.sender_id, m.encrypted_content,
	m.content_type, m.content_hash, m.reply_to_message_id, m.is_forwarded,
	m.forwarded_from_message_id, m.is_edited, m.metadata, m.encryption_version, m.sent_at,
	m.edited_at, m.deleted_at, m.server_seq, m.server_timestamp, m.client_status,
	m.client_failed_reason, m.created_seq, m.version_id`
