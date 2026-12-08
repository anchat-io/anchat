package oramahost

import (
	"encoding/json"
	"fmt"
	"strings"
)

// ONE DEFINITION OF "HIDDEN", USED INSIDE THE COMMIT.
//
// Ghost Trail is one flag, `user_settings.ghost_trail_enabled`: the column
// `user-settings.update` writes and the owner's devices learn from their
// settings topic. An account is hidden in a conversation while the flag is on
// and it made no exception for that conversation's group. Read state used to
// decide on a second column (`read_receipts_enabled`, written by a second
// transaction of the same tap) and an exceptions table that a room never found,
// while cards and presence decided on this flag and the participant row: two
// definitions that could disagree about the same account in the same group.
//
// Every server site that asks the question builds its SQL here, and asks it in
// the statement that acts on the answer: a decision read before a commit and
// applied in it acts on a flag that may have moved in between.

// GhostTrailOnSQL: the account `user` (an SQL expression) has Ghost Trail on.
// An account with no settings row never turned it on.
func GhostTrailOnSQL(user string) string {
	return `(COALESCE((SELECT gs.ghost_trail_enabled FROM user_settings gs
	                    WHERE gs.user_id = ` + user + `), 0) = 1)`
}

// HiddenInSQL: the account `user` is hidden in the conversation `conv` (both
// SQL expressions): Ghost Trail on, and no exception for the conversation's
// group.
//
// The exception is the participant row's `ghost_trail_exempt` on the GROUP:
// `conversation-privacy-exception-set` writes it in the same commit as the
// granter's own record, and every departure resets both
// (privacyexceptions.go), so a left membership cannot carry a stale one —
// `left_at IS NULL` holds that even for a row a departure missed. A room asks
// for its group: the group is the unit of the decision, and a room's own row
// never carries the flag.
//
// Each expression appears more than once: a caller that passes `?` binds the
// user twice, then the conversation twice (HiddenIn does it).
func HiddenInSQL(user, conv string) string {
	return `(` + GhostTrailOnSQL(user) + `
	  AND NOT EXISTS (SELECT 1 FROM conversation_participants gx
	                   WHERE gx.user_id = ` + user + ` AND gx.ghost_trail_exempt = 1
	                     AND gx.left_at IS NULL
	                     AND gx.conversation_id = COALESCE(
	                       (SELECT gr.parent_group_id FROM group_rooms gr
	                         WHERE gr.conversation_id = ` + conv + `), ` + conv + `)))`
}

// HiddenIn is HiddenInSQL over two bound values, with its arguments in the
// order the expression takes them.
func HiddenIn(userID, conversationID string) Cond {
	return Cond{HiddenInSQL("?", "?"), []interface{}{userID, userID, conversationID, conversationID}}
}

// A HIDDEN MEMBER THAT SHOWED ITSELF IN A PUBLIC GROUP KEEPS ITS CARD THERE.
//
// A member hidden by Ghost Trail that wrote in a group, or reacted there, is
// already drawn beside what it wrote to every member who reads it: its card row
// (group-card-publish) tells them nothing the history does not, and lets a
// newcomer draw its name with no device of the member running. So a card may
// stand where the member is not hidden, OR where it showed itself. The server
// judges that, not the phone: a new or recovered phone holds only part of the
// history, while the server holds every message and reaction with its author.
// Read receipts, presence, mentions and the member list keep HiddenInSQL alone.

// ShowedInSQL: the account `user` showed itself in the GROUP `group` (both SQL
// expressions): it has a message of its own, placed and not deleted, in the
// group or one of its rooms, or a reaction of its own that is not removed, on
// such a message (a reaction row exists only once reaction-add placed it). The migration that keeps a card row with it
// (0360_group_card_shown_by_writing.sql) spells the same rule in its triggers.
//
// Each expression appears more than once: a caller that passes `?` binds the
// user, the group twice, the user, the group twice (ShowedIn does it).
func ShowedInSQL(user, group string) string {
	return `(EXISTS (SELECT 1 FROM messages sm
	                 WHERE sm.sender_id = ` + user + ` AND sm.deleted_at IS NULL
	                   AND sm.server_seq IS NOT NULL
	                   AND sm.conversation_id IN (SELECT ` + group + ` UNION ALL
	                         SELECT sg.conversation_id FROM group_rooms sg
	                          WHERE sg.parent_group_id = ` + group + `))
	  OR EXISTS (SELECT 1 FROM message_reactions sr
	               JOIN messages srm ON srm.message_id = sr.message_id
	              WHERE sr.user_id = ` + user + ` AND sr.removed = 0
	                AND srm.deleted_at IS NULL
	                AND srm.conversation_id IN (SELECT ` + group + ` UNION ALL
	                      SELECT sh.conversation_id FROM group_rooms sh
	                       WHERE sh.parent_group_id = ` + group + `)))`
}

// ShowedIn is ShowedInSQL over two bound values, with its arguments in the
// order the expression takes them.
func ShowedIn(userID, groupID string) Cond {
	return Cond{ShowedInSQL("?", "?"), []interface{}{userID, groupID, groupID, userID, groupID, groupID}}
}

// CardMayStandSQL: the account `user` may keep a card row in the GROUP `group`:
// it is not hidden there, or it showed itself there.
func CardMayStandSQL(user, group string) string {
	return `(NOT ` + HiddenInSQL(user, group) + ` OR ` + ShowedInSQL(user, group) + `)`
}

// CardMayStand is CardMayStandSQL over two bound values: HiddenIn's arguments,
// then ShowedIn's.
func CardMayStand(userID, groupID string) Cond {
	return Cond{CardMayStandSQL("?", "?"), append(HiddenIn(userID, groupID).Args, ShowedIn(userID, groupID).Args...)}
}

// MENTIONS ARE KEPT ONLY FOR WHO CAN BE MENTIONED, WHEN THE MESSAGE IS WRITTEN.
//
// A message's `metadata.mentioned_user_ids` is the sender's to write. Who it
// names decides a mention pill on every member's device, the mention badge on
// the named member's, and a push that rings through a muted conversation
// (message-push-handler reads the stored metadata). A modified client could
// name a member hidden by Ghost Trail and reach them through all three. So the
// list is cut, before the row is written, to the current accepted members of
// the conversation who are not hidden there; the row and its event carry the
// cut list, and every reader after that reads it.

// mentionableSQL: the ids of a JSON array (argument 1) that are current,
// accepted members of the conversation (argument 2) and not hidden in it
// (arguments 3 and 4, the conversation twice), in the order the sender wrote
// them.
const mentionableSQL = `SELECT j.value AS user_id FROM json_each(?) j
 WHERE EXISTS (SELECT 1 FROM conversation_participants mp
                WHERE mp.conversation_id = ? AND mp.user_id = j.value
                  AND mp.left_at IS NULL AND COALESCE(mp.acceptance_status, 'ACCEPTED') = 'ACCEPTED')
   AND NOT `

// MentionableQuery reads which of `ids` can be mentioned in the conversation:
// for a caller that batches its reads (message-create).
func MentionableQuery(conversationID string, ids []string) DBOp {
	raw, _ := json.Marshal(ids)
	return Query(mentionableSQL+HiddenInSQL("j.value", "?")+` ORDER BY j.key`,
		string(raw), conversationID, conversationID, conversationID)
}

// MentionableFrom is the ids MentionableQuery's rows keep.
func MentionableFrom(rows []map[string]interface{}) []string {
	kept := make([]string, 0, len(rows))
	for _, r := range rows {
		if id, ok := r["user_id"].(string); ok && id != "" {
			kept = append(kept, id)
		}
	}
	return kept
}

// MentionableAmong is the ids of `ids` that can be mentioned in the
// conversation. ok is false when the read failed: never taken for "all of
// them", which is the one answer the filter exists to refuse.
func MentionableAmong(conversationID string, ids []string) (kept []string, ok bool) {
	res, err := DBQueryBatch([]DBOp{MentionableQuery(conversationID, ids)})
	if err != nil || len(res.Results) != 1 || res.Results[0].Error != "" {
		return nil, false
	}
	return MentionableFrom(res.Results[0].Rows), true
}

// MentionsIn is the ids a message's metadata names in `mentioned_user_ids`.
// named is false when it names none (no metadata, no key): the filter, and its
// read, are skipped. A key that is not a list of ids is the sender's error.
func MentionsIn(metadata string) (ids []string, named bool, err error) {
	if strings.TrimSpace(metadata) == "" {
		return nil, false, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(metadata), &fields); err != nil {
		return nil, false, fmt.Errorf("metadata is not a JSON object")
	}
	raw, has := fields["mentioned_user_ids"]
	if !has || string(raw) == "null" {
		return nil, false, nil
	}
	if err := json.Unmarshal(raw, &ids); err != nil {
		return nil, false, fmt.Errorf("mentioned_user_ids is not a list of ids")
	}
	return ids, true, nil
}

// WithMentions is `metadata` with `mentioned_user_ids` replaced by `kept`, every
// other key's value as the sender wrote it (decoded raw, never re-read).
func WithMentions(metadata string, kept []string) (string, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(metadata), &fields); err != nil {
		return "", fmt.Errorf("metadata is not a JSON object")
	}
	if kept == nil {
		kept = []string{}
	}
	ids, _ := json.Marshal(kept)
	fields["mentioned_user_ids"] = ids
	out, err := json.Marshal(fields)
	if err != nil {
		return "", err
	}
	return string(out), nil
}
