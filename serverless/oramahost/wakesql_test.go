//go:build !wasip1

// Each payload a commit builds from its rows (wakesql.go) carries exactly the
// keys a device's apply handler reads for it. The keys are
// those the Build*Wake readers carried when the commits replaced them, frozen
// here: a key the client reads and a commit drops is stored on the device as
// "not said".
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var payloadKey = regexp.MustCompile(`'([a-z_]+)', `)

// keysOf: the top-level keys of a json_object expression — those before its
// first nested SELECT.
func keysOf(sql string) []string {
	seen := map[string]bool{}
	for _, m := range payloadKey.FindAllStringSubmatch(sql, -1) {
		seen[m[1]] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// frozen: the keys each reader returned, server_seq and server_timestamp
// among them, when the commits replaced it.
var frozen = map[string][]string{
	"conversation": {"avatar_encryption_key", "avatar_url", "background_id", "conversation_id", "conversation_type",
		"created_at", "created_by", "crypto_model", "deleted_at", "description", "encryption_version", "is_public",
		"join_allowed_tiers", "last_message_at", "last_seq", "max_participants", "member_list_hidden", "name",
		"public_avatar_cid", "public_description", "screenshot_block_enabled", "server_seq", "server_timestamp",
		"settings", "slug", "status", "updated_at"},
	// posting_admins_only was added since: who may post in the room, which a
	// device closes its composer by.
	"room": {"conversation_id", "created_at", "created_by", "description", "emoji", "is_default", "name",
		"parent_group_id", "posting_admins_only", "room_id", "server_seq", "server_timestamp", "sort_order"},
	"message": {"content_hash", "content_type", "conversation_id", "created_seq", "deleted_at", "edited_at",
		"encrypted_content", "encryption_version", "forwarded_from_message_id", "is_edited", "is_forwarded",
		"message_id", "metadata", "reply_to_message_id", "sender_id", "sent_at", "server_seq", "server_timestamp",
		"version_id"},
	"reaction": {"created_at", "emoji", "message_id", "reaction_id", "server_seq", "server_timestamp", "user_id"},
	// ghost_trail_exempt was added since: the flag a device learns from a
	// snapshot of the row, not only from its own event. And four keys left, as
	// a member's own state served to every other member: the read time, the
	// two seen watermarks and the mute (ParticipantJSON's header). The client
	// reads each of them as "not said".
	"participant": {"acceptance_status", "conversation_id", "ghost_trail_exempt", "invited_by", "join_seq",
		"joined_at", "last_read_message_id", "last_read_seq", "left_at", "participant_id", "requested_by", "role",
		"server_seq", "server_timestamp", "user_id"},
	// The members an admission snapshot lists (CurrentParticipantsJSON): the row
	// as the apply of `conversation.created`/`.updated` reads it, with no seq of
	// its own (the apply stamps the admission's) and no read state.
	"admitted participant": {"acceptance_status", "conversation_id", "ghost_trail_exempt", "invited_by", "joined_at",
		"left_at", "participant_id", "requested_by", "role", "user_id"},
}

func TestWakeSQL_eachPayloadCarriesItsReadersKeys(t *testing.T) {
	cases := []struct {
		name  string
		sql   string
		extra []string // stamped by the commit that builds it
		want  []string
	}{
		{"conversation", ConversationJSON("c"), []string{"server_seq"}, frozen["conversation"]},
		{"participant", ParticipantJSON("p"), nil, frozen["participant"]},
		{"admitted participant", CurrentParticipantsJSON("c.conversation_id"), nil, frozen["admitted participant"]},
		{"room", RoomJSON("r"), []string{"server_seq"}, frozen["room"]},
		{"message", MessageJSON("m"), []string{"server_seq"}, frozen["message"]},
		{"reaction", ReactionJSON("r"), []string{"server_seq"}, frozen["reaction"]},
	}
	for _, c := range cases {
		got := keysOf(c.sql)
		got = append(got, c.extra...)
		sort.Strings(got)
		// MUTATION: a key dropped from a payload — a device stores "not said"
		// as off (member_list_hidden, background_id).
		if strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s: the commit's payload keys\n  %v\nare not its reader's\n  %v", c.name, got, c.want)
		}
	}
}

// A member's row as every other member is served it: the published cursor,
// under the cursor's own keys, and none of the member's own state.
func TestParticipantJSON_servesThePublishedCursorAndNoOwnState(t *testing.T) {
	sql := ParticipantJSON("p")
	// MUTATION: `p.last_read_message_id` in place of the published column — a
	// Ghost Trail member's own cursor, read while hidden, goes out with every
	// membership event.
	if !strings.Contains(sql, "'last_read_message_id', p.published_read_message_id, ") ||
		!strings.Contains(sql, "'last_read_seq', p.published_read_seq, ") {
		t.Fatalf("the cursor keys carry the published cursor: %s", sql)
	}
	for _, own := range []string{"p.last_read_message_id", "p.last_read_seq", "last_read_at",
		"last_seen_reaction_at", "last_seen_mention_at", "notifications_enabled", "p.*"} {
		if strings.Contains(sql, own) {
			t.Errorf("a member's own state reaches every member: %q in %s", own, sql)
		}
	}
}

// A backfill serves the caller its own cursor and watermarks, and every other
// member the published cursor and no watermark: four places the caller is bound.
func TestParticipantColumnsFor_theOwnValuesOnTheCallersRowOnly(t *testing.T) {
	sql := ParticipantColumnsFor("p")
	// MUTATION: the caller test dropped from a watermark — every member's
	// device is handed the others' seen positions.
	if strings.Count(sql, "CASE WHEN p.user_id = ? THEN") != 4 || strings.Count(sql, "?") != 4 {
		t.Fatalf("each own value is the caller's alone: %s", sql)
	}
	for _, want := range []string{"ELSE p.published_read_message_id END AS last_read_message_id",
		"ELSE p.published_read_seq END AS last_read_seq",
		"THEN p.last_seen_reaction_at END AS last_seen_reaction_at",
		"THEN p.last_seen_mention_at END AS last_seen_mention_at"} {
		if !strings.Contains(sql, want) {
			t.Errorf("missing %q in %s", want, sql)
		}
	}
	for _, never := range []string{"p.*", "notifications_enabled", "last_read_at"} {
		if strings.Contains(sql, never) {
			t.Errorf("%q is served to nobody: %s", never, sql)
		}
	}
}

// The two payloads that hand a device a member's row, as shared vectors
// (tests/vectors/participant-payload-ops.json) EXECUTED on a real SQLite by
// tests/specs/participant-payload-sql.test.ts: whether the flag a
// member lifted Ghost Trail with reaches the payload is decided by these
// expressions and nothing else. Regenerate after a deliberate change:
// WRITE_PARTICIPANT_PAYLOAD_VECTORS=1 go test -count=1 -run TestParticipantPayload_vectors .
func TestParticipantPayload_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{
			"name": "participant row",
			"sql": `SELECT ` + ParticipantJSON("p") + ` AS payload
			          FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`,
			"args": []string{"conv-1", "user-2"},
		},
		{
			"name": "admitted participants",
			"sql":  `SELECT ` + CurrentParticipantsJSON("?") + ` AS payload`,
			"args": []string{"conv-1"},
		},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "participant-payload-ops.json")
	if os.Getenv("WRITE_PARTICIPANT_PAYLOAD_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("a participant payload changed: WRITE_PARTICIPANT_PAYLOAD_VECTORS=1 go test -count=1 -run TestParticipantPayload_vectors .")
	}
}

// NO PROFILE RIDES AN EVENT. A snapshot or a bundle
// that named a user's profile put a plaintext name into `events` and
// `fanout_owed` for a week. The snapshot lists the members and nothing about
// who they are.
func TestConversationSnapshot_carriesNoProfile(t *testing.T) {
	sql := ConversationSnapshotJSON("c")
	for _, banned := range []string{"user_profiles", "display_name", "profile_picture_url", "FROM users"} {
		// MUTATION: a profile bundle back in the snapshot.
		if strings.Contains(sql, banned) {
			t.Errorf("the conversation snapshot names %q", banned)
		}
	}
	if !strings.Contains(sql, "'$.participants'") {
		t.Error("the snapshot lost its member list")
	}
}

// A FEED COPY OF A MESSAGE IS A NOTICE: the keys a device's
// notice handler reads, and never a key of the body. The body is the
// conversation's own event's and the row's; on a feed it is N+1 copies in the
// events log and a second download beside the owed queue.
func TestMessageNotices_carryIdsNeverTheBody(t *testing.T) {
	cases := []struct {
		name  string
		sql   string
		extra []string // stamped by the commit that builds it
		want  []string
	}{
		{"message.notice", MessageNoticeJSON("m", "c"), []string{"created_seq", "server_seq"},
			[]string{"conversation_id", "created_seq", "crypto_model", "message_id", "sender_id", "sent_at",
				"server_seq", "server_timestamp", "version_id"}},
		{"message.edit-notice", MessageEditNoticeJSON("m", "c"), []string{"server_seq"},
			[]string{"conversation_id", "created_seq", "crypto_model", "edited_at", "message_id", "server_seq",
				"server_timestamp", "version_id"}},
	}
	body := map[string]bool{"encrypted_content": true, "metadata": true, "content_hash": true,
		"content_type": true, "reply_to_message_id": true, "forwarded_from_message_id": true}
	for _, c := range cases {
		got := append(keysOf(c.sql), c.extra...)
		sort.Strings(got)
		if strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s: keys %v, want %v", c.name, got, c.want)
		}
		for _, k := range got {
			// MUTATION: a key of the body added to a notice.
			if body[k] {
				t.Errorf("%s carries %q, a part of the message's body", c.name, k)
			}
		}
	}
}

// oweCall: the text of every `.OweTo(`, `.OweToSelected(` and `.OweRows(` call
// in `src`, to its closing parenthesis.
func oweCalls(src string) []string {
	var out []string
	for _, opener := range []string{".OweTo(", ".OweToSelected(", ".OweRows("} {
		for i := 0; ; {
			at := strings.Index(src[i:], opener)
			if at < 0 {
				break
			}
			start := i + at + len(opener)
			depth := 1
			end := start
			for ; end < len(src) && depth > 0; end++ {
				switch src[end] {
				case '(':
					depth++
				case ')':
					depth--
				}
			}
			out = append(out, src[start:end])
			i = end
		}
	}
	return out
}

// NO FUNCTION OWES A FEED THE MESSAGE ITSELF. The only events
// that carry a body are the conversation's own `message.new` and
// `message.edited` (Write.Event); a copy any function owes elsewhere — a feed,
// an inbox — never is one of them, never is built from MessageJSON and never
// names the body's column.
func TestNoOwedCopyCarriesAMessageBody(t *testing.T) {
	files, err := filepath.Glob("../*/function.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("no functions found: %v", err)
	}
	seen := 0
	for _, f := range files {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, call := range oweCalls(string(src)) {
			seen++
			bodyEvent := strings.Contains(call, "CopyEvent") &&
				(strings.Contains(call, `"message.new"`) || strings.Contains(call, `"message.edited"`))
			// MUTATION: message-create owes the feeds `message.new` with the
			// message again, or message-edit MessageJSON.
			if bodyEvent || strings.Contains(call, "MessageJSON(") || strings.Contains(call, "encrypted_content") {
				t.Errorf("%s owes a copy that carries a message's body: %s", f, call)
			}
		}
	}
	if seen == 0 {
		t.Fatal("no owed copy found: the scan reads nothing")
	}
}
