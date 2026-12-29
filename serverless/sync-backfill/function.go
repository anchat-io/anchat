// sync-backfill — handler for `sync.backfill`. READ side.
//
// Initial bootstrap for a fresh device: returns the conversations the user
// is a member of, with their participants and most-recent N messages each.
// Cursor-paginated by conversation count.
package main

import (
	"sort"
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Cursor            int `json:"cursor,omitempty"`
	ConversationLimit int `json:"conversation_limit,omitempty"`
	MessagesPerConv   int `json:"messages_per_conversation,omitempty"`
	// DeviceID is REQUIRED — "" for an install that has not provisioned yet.
	// A pointer so an absent field is told apart from that: an old client that
	// does not send it is refused rather than served a removed device's history
	// (oramahost.DeviceSyncFloor).
	DeviceID *string `json:"device_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "device_id required (empty for an unprovisioned install)", false)
		return
	}
	if req.ConversationLimit <= 0 || req.ConversationLimit > 100 {
		req.ConversationLimit = 50
	}
	if req.MessagesPerConv <= 0 || req.MessagesPerConv > 200 {
		req.MessagesPerConv = 50
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	// User-global state — gathered ONLY on the first page (cursor 0), since it is
	// not paginated by conversation, and BEFORE the conversations query so the
	// empty-conversations early-return still carries it (a fresh device can have
	// a subscription and settings but zero accepted chats). The client reconciles each set when
	// its key is present.
	// No call history: it is the device's own, kept on the
	// device the call was on and never on the server.
	// Blocks are not here: the blocks reconcile (blocks-reconcile, every
	// connect) is their one authoritative writer.
	// Per-set success flags. A set is attached to the response ONLY if its read
	// SUCCEEDED: an errored/partial read must NOT surface as an empty array.
	// Omitting the key on error makes the client skip that set; the next
	// backfill heals it. (decodeBatchInto returns before touching the dest on
	// error, so the slices also stay nil, but we gate explicitly.)
	var subscriptions, tierOverrides, userSettings []map[string]interface{}
	// No group calls: a group call's seats name nobody, so
	// the server holds no call of the account's to hand over.
	var subsOK, settingsOK bool
	// AnChat's notices to the caller, read below.
	var systemNotices []map[string]interface{}
	var noticesOK bool
	// The caller's suspension, read below.
	var suspension []map[string]interface{}
	var suspensionOK bool
	// The caller's privacy exceptions: page 0 only, and NEVER omitted
	// on a read that failed — that fails the page, so "none" ([]) and "not read"
	// (no key) are not both an absent key.
	var privacyExceptions []map[string]interface{}
	// The conversations where the caller's own row still stands (page 0 only):
	// see ownOpenConversationsSQL. Never omitted on a read that failed, as the
	// exceptions it is read with.
	var ownOpenConversations []string
	// The cursor each topic may be
	// seeded at, so a fresh device skips replaying what the snapshot already
	// holds. NEVER from a read apart from the state it seeds for: it used to be
	// one LEADER read of every user topic on page 0, while the state was read
	// from followers, partly on later pages — a follower behind the leader
	// served rows from before events the cursor had already passed, and they
	// were never pulled. Every read that carries a topic's state now reads the
	// topic's tip FIRST in its own batch, at its own consistency (`topicTips`),
	// and the page reports the LOWEST tip each topic was read at; the client
	// seeds each topic once, at the lowest any page reported, after the last
	// page. A topic whose read failed is reported unread and seeded nowhere.
	//
	// Which topics the snapshot carries the state of: the feed (conversations,
	// memberships, messages, receipts, reactions, pins, rooms, privacy
	// exceptions), each conversation's topic (its
	// state), settings (the settings row), the
	// account (the subscriptions) and the requests (an own request's end is
	// the list of conversations the caller's row stands in; its approval and
	// what the admins are told are the participants read). NOT the profile's
	// state (pulled by ProfileSync) or the blocks' (blocks-reconcile is their
	// one writer). Their topics are reported at their pruned marks alone
	// (readWithMarks), so a device past the prune pulls every event left above
	// each mark instead of meeting the same gap on every launch.
	feedTopic := "user/" + caller + "/feed"
	requestsTopic := "user/" + caller + "/requests"
	tips := newTopicTips()
	// The page-0 user-global sets, each only when its read succeeded (see the
	// success-flag rationale above): one place for the empty page and the full
	// one, so neither carries a set the other leaves out.
	userGlobal := func(page map[string]interface{}) {
		if subsOK {
			page["subscriptions"] = subscriptions
			page["tier_overrides"] = tierOverrides
		}
		if settingsOK {
			page["user_settings"] = userSettings
		}
		if privacyExceptions != nil {
			page["privacy_exceptions"] = privacyExceptions
		}
		if ownOpenConversations != nil {
			page["own_open_conversations"] = ownOpenConversations
		}
		if noticesOK {
			page["system_notices"] = systemNotices
		}
		if suspensionOK {
			if len(suspension) == 1 {
				page["account_suspension"] = suspension[0]
			} else {
				page["account_suspension"] = nil
			}
		}
	}
	if req.Cursor == 0 {
		// Subscriptions: the caller's ACTIVE subscription row(s) so
		// a fresh / beyond-7d-retention / 2nd device learns its paid tier from the
		// DURABLE snapshot, not just the prunable subscription.created event (which a
		// beyond-retention device never replays): the lines that grant
		// (oh.SubscriptionGrantsSQL), each with exactly the fields every line's
		// event carries (oh.SubscriptionLineColumns — never a store id, a payment
		// reference or the server's bookkeeping). consistency:"none" —
		// tier self-heals via the live event and the gateway's auto-degrade covers a
		// lagging follower; UPSERT-only client-side.
		subsOK = tips.read([]interface{}{"user/" + caller + "/account"},
			[]oh.DBOp{oh.Query(
				`SELECT `+oh.SubscriptionLineColumns+` FROM subscriptions
				 WHERE user_id = ?
				   AND `+oh.SubscriptionGrantsSQL+`
				 ORDER BY CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC,
				          (expires_at IS NULL) DESC, expires_at DESC`,
				caller),
				// And the account's test tier (oramahost/tieroverride.go, devnet
				// only: the table is empty elsewhere), the row as its event
				// carries it, a cleared one included: its seq orders it on the
				// device, so a snapshot read before a later switch never undoes it.
				oh.Query(
					`SELECT user_id, tier, until, updated_at, server_seq FROM tier_overrides WHERE user_id = ?`,
					caller)},
			[]interface{}{&subscriptions, &tierOverrides},
			"none",
		) == nil
		// The caller's OWN settings row: privacy / notifications /
		// theme / DM background, so a beyond-retention device learns them durably
		// instead of via a prunable user-settings.updated event. `invite_code_set`:
		// whether a pair code is held at this version, the event's own field, so a device drops a code the server cleared.
		// An explicit list, never `*`: the pair code's tag is the server's, and
		// `read_receipts_enabled` is served as Ghost Trail decides it (the
		// retired switch an older build still binds and gates its receipts on),
		// as the settings event serves it, never as stored.
		settingsOK = tips.read([]interface{}{"user/" + caller + "/settings"},
			[]oh.DBOp{oh.Query(
				`SELECT user_id, notifications_enabled, invite_only_enabled, ghost_trail_enabled,
				        screenshot_block_enabled, touch_reveal_enabled, voice_mask_enabled,
				        message_preview, typing_indicators_enabled, privacy_level,
				        allow_group_invites, theme, dm_background_id, wallet_cloak_enabled,
				        updated_at, server_seq,
				        CASE WHEN ghost_trail_enabled = 1 THEN 0 ELSE 1 END AS read_receipts_enabled,
				        CASE WHEN invite_code_tag IS NULL THEN 0 ELSE 1 END AS invite_code_set
				 FROM user_settings WHERE user_id = ?`,
				caller)},
			[]interface{}{&userSettings},
			"none",
		) == nil

	}

	// AnChat's notices to the caller: every one not expired, the
	// withdrawn ones too, so a device past the events log's 7 days learns both a
	// notice and its withdrawal. Their copies ride the account topic, so its tip
	// is read first in the same batch, at the leader: a notice does not heal by
	// itself the way a tier does. Attached only when the read succeeded,
	// like the subscriptions: the device's writer is order-free and upsert-only,
	// so a page without the key changes nothing and the next snapshot heals it.
	if req.Cursor == 0 {
		noticesOK = tips.read([]interface{}{"user/" + caller + "/account"},
			[]oh.DBOp{oh.Query(oh.SystemNoticesOfSQL, caller, oh.NowMillis())},
			[]interface{}{&systemNotices},
			"",
		) == nil
		if noticesOK && systemNotices == nil {
			systemNotices = []map[string]interface{}{}
		}
	}

	// The caller's suspension: `account_suspension` null
	// (none was ever made) or {reason, until, lifted, seq}, the row as the last
	// account.suspended / account.reinstated left it. Those events ride the
	// account topic, so its tip is read first in the same batch, at the leader:
	// the device lays the state by its seq (never under an event it already
	// applied), and a null is laid at the tip this read reports. Attached only
	// when the read succeeded.
	if req.Cursor == 0 {
		// And the pruned marks of the profile and blocks topics, in
		// the same statement as the account's tip (see readWithMarks).
		suspensionOK = tips.readWithMarks([]interface{}{"user/" + caller + "/account"},
			// MUTATION: one of them left out — reported nowhere, pulled from
			// below its mark, a gap and a snapshot on every launch.
			[]interface{}{
				"user/" + caller + "/profile",
				"user/" + caller + "/blocks",
			},
			[]oh.DBOp{oh.Query(oh.AccountSuspensionStateSQL, caller)},
			[]interface{}{&suspension},
			"",
		) == nil
	}

	// The caller's privacy exceptions. They reach a device only as
	// `conversation.privacy-exception-set` events on the caller's feed, which are
	// pruned after 7 days: a device whose cursor fell behind that (or a new one)
	// otherwise shows an empty exceptions list while the server still enforces
	// them, and the user cannot revoke what the device does not list.
	//
	// Read at the leader, with the feed's tip read first in the same batch: the
	// feed cursor is seeded at no more than what THIS read saw, so a row is here
	// or its event is pulled. Not swallowed: a failure fails the page, so the client leaves its one-shot done
	// marker unset and asks again rather than settling on a list that is not the
	// server's.
	//
	// And in the same batch, the conversations where the caller's own row still
	// stands (ownOpenConversationsSQL): a device closes its own pending request
	// or invitation that this list leaves out. At the leader on purpose: the
	// device closes rows on this list's word, so a follower that has not applied
	// a recent write must not answer it.
	if req.Cursor == 0 {
		privacyExceptions = []map[string]interface{}{}
		var ownOpen []struct {
			ConversationID string `json:"conversation_id"`
		}
		// The requests' tip read first too: the list carries the state of an
		// own request's end, which rides that topic alone.
		// MUTATION: the requests topic left out — seeded from the
		// participants reads alone, or (an empty page) nowhere.
		if err := tips.read([]interface{}{feedTopic, requestsTopic},
			[]oh.DBOp{
				oh.Query(
					`SELECT * FROM conversation_privacy_exceptions WHERE user_id = ?`,
					caller),
				oh.Query(ownOpenConversationsSQL, caller),
			},
			[]interface{}{&privacyExceptions, &ownOpen},
			"",
		); err != nil {
			oh.AckDBError("backfill privacy exceptions read failed", err)
			return
		}
		if privacyExceptions == nil {
			privacyExceptions = []map[string]interface{}{}
		}
		// MUTATION: nil served on none — "none" read as "not said", and a
		// device holding a closed request keeps it.
		ownOpenConversations = make([]string, 0, len(ownOpen))
		for _, r := range ownOpen {
			ownOpenConversations = append(ownOpenConversations, r.ConversationID)
		}
	}

	// NO MUTES, CONVERSATION PINS, FOLDERS OR BACKGROUNDS.
	// They are the account's own records now, sealed to its own devices
	// (`account-records.list`), for every conversation: the server cannot read
	// them, so a snapshot cannot carry them. Nor DMs, nor a person's blocks: a DM
	// has no server row, and a block is a record too.

	// Fetch conversation rows the caller is in.
	// consistency:"none" — pure read-only bootstrap gather (local
	// follower read ~1ms vs ~273ms leader-forward). Cold-start backfill reads
	// historical rows, not same-session writes, so a lagging follower is fine;
	// anything just-missed lands on the next sync.deltas pull.
	var conversations []map[string]interface{}
	// Do NOT swallow this read error. A swallowed failure left
	// `conversations` nil → the len==0 branch below returned an AckOk empty page
	// → the client treated it as authoritative and set its one-shot
	// initial_backfill_done marker → every group/DM was permanently lost until a
	// manual logout/login re-ran the backfill. Surface it as a retryable error so
	// the client leaves the marker unset and retries on the next boot. Plain
	// "none" already routes through the gateway auto-degrade gate (commit-applied-gap check → leader-read on a lagging follower), so this only
	// fires on a genuine transport/storage failure, not on follower staleness.
	if err := tips.read([]interface{}{feedTopic},
		[]oh.DBOp{oh.Query(
			// The conversation topic's newest event, in the SAME statement as
			// the row: one snapshot (see topicTips).
			//
			// A group the caller only ASKED to join is listed —
			// its own request shows on a new device — flagged, with no tip: the
			// group's activity is not the requester's to learn, and its row is
			// cut to what discovery shows anyone (servedToRequester).
			//
			// And the topic's pruned mark beside it, in the same statement: a
			// topic whose every event was pruned has no newest event, and
			// its position is still what was cleared (see topicTips). Only for
			// a caller ACCEPTED in the conversation, the one sync.deltas serves
			// the topic to (oh.ParticipationSQL): a requester or an invitee who
			// has not accepted learns nothing of it here.
			`SELECT c.*, CASE WHEN `+oh.JoinRequestRowSQL("cp")+` THEN NULL
			                 ELSE (SELECT MAX(e.seq) FROM events e
			                        WHERE e.topic = 'conversation/' || c.conversation_id) END AS `+topicTipColumn+`,
			        CASE WHEN COALESCE(cp.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
			                 THEN (SELECT s.pruned_through FROM event_seq s
			                        WHERE s.topic = 'conversation/' || c.conversation_id) END AS `+topicPrunedColumn+`,
			        `+oh.JoinRequestRowSQL("cp")+` AS `+callerRequestsColumn+`
			 `+standingRowsSQL+`
			 ORDER BY c.last_message_at DESC
			 LIMIT ? OFFSET ?`,
			caller, req.ConversationLimit, req.Cursor)},
		[]interface{}{&conversations},
		"none",
	); err != nil {
		oh.AckDBError("backfill conversations read failed", err)
		return
	}

	if len(conversations) == 0 {
		empty := map[string]interface{}{
			"conversations": []interface{}{},
			"participants":  []interface{}{},
			"messages":      []interface{}{},
			// A page with no group states no list: said, so a device knows this
			// server states them (and a run of empty pages writes its mark).
			"participant_lists": []string{},
			"cursor":            nil,
		}
		if req.Cursor == 0 {
			userGlobal(empty)
		}
		tips.attach(empty)
		oh.AckOk(empty)
		return
	}

	convIDs := make([]string, 0, len(conversations))
	placeholders := make([]string, 0, len(conversations))
	args := make([]interface{}, 0, len(conversations))
	for _, c := range conversations {
		if id, ok := c["conversation_id"].(string); ok {
			convIDs = append(convIDs, id)
			placeholders = append(placeholders, "?")
			args = append(args, id)
		}
	}
	in := strings.Join(placeholders, ",")

	// The watermark, conversation half: the cursor each conversation topic
	// is seeded at, so a fresh device pulls only the events newer than this
	// snapshot. NOT `conversations.server_seq` (no function writes it) and not
	// `last_seq` (a lower bound only): the tip is MAX(seq) over the events log,
	// or the topic's pruned mark where that is higher (see topicTips).
	//
	// AND NEVER FROM ANOTHER READ THAN THE STATE IT SEEDS FOR.
	// The tip used to be one leader read made before the state, which was read
	// from the gateway's follower: a follower behind the leader served rows from
	// before events the cursor had already passed, and the device never pulled
	// them — a message, a membership change, a receipt lost for good. Every read
	// of this page that carries a conversation's state now reads the topic's tip
	// in the same batch, FIRST, on the same node (`topicTips`), and the cursor
	// seeded is the LOWEST of them: every read saw at least that much, so nothing
	// at or below it is missing from the snapshot, and the events above it are
	// pulled by sync.deltas (idempotent on what the snapshot already wrote).
	// What every conversation-state read below covers: each conversation's
	// topic and the feed, which carries a copy of every membership, message and
	// receipt of them; and the requests, which carry an approval of the
	// caller's and the departures its admins are told of, both stated by the
	// participants read.
	// MUTATION: the requests topic left out — its cursor seeded past an
	// approval a lagging participants read did not see.
	stateTopics := []interface{}{feedTopic, requestsTopic}
	for _, id := range convIDs {
		stateTopics = append(stateTopics, "conversation/"+id)
	}
	for _, c := range conversations {
		servedToRequester(c)
		tips.noteRow(c)
	}

	// Participants — structural backbone of a conversation (membership, roles,
	// acceptance). Same no-swallow rule as the conversations read: a
	// page with conversations but a silently-failed participants read would
	// render chats with no members / undecryptable group keys, and the client
	// would still set the done-marker. Fail the page so it retries.
	// Participant rows carry the caller's OWN read-your-own-writes state on the
	// caller's own row: its own cursor and seen watermarks
	// (oh.ParticipantColumnsFor), acceptance_status, role. `"none"` is DELIBERATE and CORRECT here — do NOT
	// "fix" it to `weak`/leader or rqlite `freshness`:
	//   - `"none"` already routes through the gateway auto-degrade gate, which checks the commit-APPLIED gap and degrades to a leader
	//     read when this follower is behind. That is strictly STRONGER than
	//     rqlite `freshness`, which only checks last-leader-CONTACT
	//     time and passes a follower that received but hasn't APPLIED the log
	//     (apply-lag — the cause of stale follower reads). So `"none"` is read-your-own-writes
	//     safe; `weak` would just pay an unconditional ~273ms leader round-trip
	//     even when the follower is fresh, for zero correctness gain.
	//   - A fresh import occasionally showing a few ALREADY-seen reactions/mentions
	//     is NOT follower lag (auto-degrade covers that). It is the source device's
	//     seen-cursor outbox op not yet FLUSHED to the server at snapshot time —
	//     the data simply isn't on the leader yet, so no read consistency can help.
	//     It self-heals: when the source flushes, participant-seen-cursor fans the
	//     advance out on `user/<uid>/feed` (an always-subscribed idle topic), and
	//     the imported device applies it.
	var participants []map[string]interface{}
	if err := tips.read(stateTopics,
		[]oh.DBOp{oh.Query(
			// An explicit list, never `p.*`: every other member's row carries
			// the membership and the PUBLISHED cursor, the one its reads were
			// allowed to show when they were made (migration 0346), with its
			// position (`last_read_seq`), which a device that does not hold the
			// cursor's message cannot work out for itself. The caller's own row
			// carries its own cursor and seen watermarks instead. A column
			// added to the table reaches nobody until it is named here.
			//
			// Never another person's join request: a pending request is
			// admins-only data, served to an owner or admin of the group in
			// `group_join_requests` below — and to nobody else. The caller's own
			// request is theirs, and stays.
			//
			// And to a caller who only ASKED to join, its own row alone: a requester is no member and learns nothing of
			// the group — not who is in it, who runs it, or how far each has read.
			`SELECT `+oh.ParticipantColumnsFor("p")+`
			   FROM conversation_participants p
			  WHERE p.conversation_id IN (`+in+`) AND p.left_at IS NULL
			    AND `+oh.NotOthersJoinRequestSQL("p")+`
			    AND (p.user_id = ? OR NOT EXISTS (
			          SELECT 1 FROM conversation_participants me
			           WHERE me.conversation_id = p.conversation_id AND me.user_id = ?
			             AND me.left_at IS NULL AND `+oh.JoinRequestRowSQL("me")+`))`,
			append(append([]interface{}{caller, caller, caller, caller}, args...), caller, caller, caller)...)},
		[]interface{}{&participants},
		"none",
	); err != nil {
		oh.AckDBError("backfill participants read failed", err)
		return
	}

	// WHAT IS SERVED AT ALL. A conversation's messages are served only where
	// this caller's membership row was READ, and only to a member: an invitee or
	// a join requester still PENDING in a group is listed (so the invitation
	// shows) but handed none of its messages, pins, receipts or reactions. The
	// join floor and the device floor that also stood here left the server with the private groups (migration 0212):
	// every conversation it holds is an archive, whose whole history every member
	// on every device is promised.
	var memberRows []struct {
		ConversationID   string  `json:"conversation_id"`
		AcceptanceStatus *string `json:"acceptance_status"`
	}
	if err := tips.read(stateTopics,
		[]oh.DBOp{oh.Query(
			`SELECT p.conversation_id, p.acceptance_status
			   FROM conversation_participants p
			  WHERE p.user_id = ? AND p.left_at IS NULL
			    AND p.conversation_id IN (`+in+`)`,
			append([]interface{}{caller}, args...)...)},
		[]interface{}{&memberRows},
		"none",
	); err != nil {
		// Refused, not defaulted: a failed read must not serve every
		// conversation, pending ones included.
		oh.AckDBError("backfill membership read failed", err)
		return
	}
	// A device its account removed is served nothing — see oh.DeviceSyncFloor.
	device, ok := oh.DeviceSyncFloor(caller, *req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "backfill device read failed", true)
		return
	}
	if device.Revoked {
		oh.AckError("DEVICE_REVOKED", "this device was removed from the account", false)
		return
	}
	served := make(map[string]bool, len(memberRows))
	for _, r := range memberRows {
		if r.AcceptanceStatus != nil && *r.AcceptanceStatus == "PENDING" {
			continue
		}
		served[r.ConversationID] = true
	}
	participantLists := statedMemberLists(conversations, served)

	// Recent messages per conversation. We do one query per conversation to
	// honor the per-conv LIMIT (RQLite/SQLite have no LATERAL JOIN).
	//
	// The NEWEST BY POSITION, and the interval they cover: the
	// device records [from_seq, to_seq] as held, so the chat opens on these rows
	// as one contiguous range that reaches the sync cursor seeded above. One
	// more row than is served is read, to tell "exactly N" from "N and more";
	// the conversation topic's tip is read FIRST in the same batch, so every
	// message placed at or below it is among what the rows read sees.
	var messages []map[string]interface{}
	messageRanges := make(map[string]map[string]uint64, len(convIDs))
	for _, cid := range convIDs {
		if !served[cid] {
			continue
		}
		var tip []struct {
			NextSeq uint64 `json:"next_seq"`
		}
		var rows []map[string]interface{}
		err := tips.read([]interface{}{feedTopic, "conversation/" + cid},
			[]oh.DBOp{
				oh.Query(`SELECT next_seq FROM event_seq WHERE topic = ?`, "conversation/"+cid),
				oh.Query(
					`SELECT `+oh.MessageColumns+` FROM messages
					 WHERE conversation_id = ? AND deleted_at IS NULL
					 ORDER BY created_seq DESC
					 LIMIT ?`,
					cid, req.MessagesPerConv+1),
			},
			[]interface{}{&tip, &rows},
			"none",
		)
		if err != nil {
			// Nothing served for it, and nothing claimed: its messages arrive by
			// the sync and the history pages instead. Said, not silent.
			oh.LogError("sync-backfill: messages read FAILED for conversation " + cid + ": " + err.Error())
			continue
		}
		messageRanges[cid] = servedRange(tip, rows, req.MessagesPerConv)
		if len(rows) > req.MessagesPerConv {
			rows = rows[:req.MessagesPerConv]
		}
		messages = append(messages, rows...)
	}

	// Receipts for those messages (so unread counts compute correctly client-side).
	var receipts []map[string]interface{}
	if len(messages) > 0 {
		mph := make([]string, 0, len(messages))
		mArgs := make([]interface{}, 0, len(messages))
		for _, m := range messages {
			if id, ok := m["message_id"].(string); ok {
				mph = append(mph, "?")
				mArgs = append(mArgs, id)
			}
		}
		_ = tips.read(stateTopics,
			[]oh.DBOp{oh.Query(
				`SELECT * FROM message_receipts WHERE message_id IN (`+strings.Join(mph, ",")+`)`,
				mArgs...)},
			[]interface{}{&receipts},
			"none",
		)
	}

	// Reactions for those messages.
	var reactions []map[string]interface{}
	if len(messages) > 0 {
		mph := make([]string, 0, len(messages))
		mArgs := make([]interface{}, 0, len(messages))
		for _, m := range messages {
			if id, ok := m["message_id"].(string); ok {
				mph = append(mph, "?")
				mArgs = append(mArgs, id)
			}
		}
		_ = tips.read(stateTopics,
			[]oh.DBOp{oh.ReactionsOfMessagesOp(mArgs)},
			[]interface{}{&reactions},
			"none",
		)
	}

	// Message_pins are CHAT-WIDE (pinned for everyone) — so key on the
	// conversation ids (args), not the caller. No snapshot path carried these, so a member who joined after a pin
	// was created (its message.pinned event pruned past 7d) never saw the pinned
	// banner. Ship the pin rows here + the pinned MESSAGES themselves (below) so
	// the banner resolves even when the pinned message predates the recent-N
	// message window. Client upsert is idempotent (dedupes with the message set).
	//
	// Per-conversation loops rather than one IN-query, because only the
	// conversations whose messages are served (not a pending invitation's) are
	// asked.
	var messagePins []map[string]interface{}
	var pinnedMessages []map[string]interface{}
	for _, cid := range convIDs {
		if !served[cid] {
			continue
		}
		var pinRows []map[string]interface{}
		_ = tips.read([]interface{}{feedTopic, "conversation/" + cid},
			[]oh.DBOp{oh.Query(
				`SELECT p.* FROM message_pins p
				 JOIN messages m ON m.message_id = p.message_id
				 WHERE p.conversation_id = ?`,
				cid)},
			[]interface{}{&pinRows},
			"none",
		)
		messagePins = append(messagePins, pinRows...)

		var bodyRows []map[string]interface{}
		_ = tips.read([]interface{}{feedTopic, "conversation/" + cid},
			[]oh.DBOp{oh.Query(
				`SELECT `+oh.MessageColumnsM+` FROM messages m
				 JOIN message_pins p ON p.message_id = m.message_id AND p.conversation_id = m.conversation_id
				 WHERE p.conversation_id = ? AND m.deleted_at IS NULL`,
				cid)},
			[]interface{}{&bodyRows},
			"none",
		)
		pinnedMessages = append(pinnedMessages, bodyRows...)
	}

	// What the storage network has released, on each message served.
	// `attachment.freed` reaches a device only while the 7-day events log keeps
	// it; a device offline longer learns it here or never, and a file it holds
	// would be taken for one the network still has. A failed read fails the
	// page (like the others above): "none released" ([]) and "not read" (no key)
	// must not be the same answer.
	if err := oh.AttachUnpinnedAttachmentsWith(func(ops []oh.DBOp, dests []interface{}) error {
		// `attachment.freed` rides the conversation's topic: read with its tip.
		return tips.read(stateTopics, ops, dests, "none")
	}, messages, pinnedMessages); err != nil {
		oh.AckDBError("backfill released-attachments read failed", err)
		return
	}

	// NO USER PROFILES. This page used to carry a
	// `users` set: every co-participant's public row, plaintext. A profile is now
	// an encrypted blob a device pulls (`profile.fetch`) for the accounts it is
	// related to, with the key it was granted; the participants above make the
	// device a stub row to draw a placeholder on until it has one (a
	// peer the device has no row for learns the profile from the pull, not from a
	// broadcast it may have missed).

	// group_rooms for any CHANNEL (room) conversations in this page.
	//
	// A room is its own conversation and carries no key of its own: it keeps the
	// PARENT group's bargain, resolved through group_rooms.parent_group_id. A
	// fresh device used to rely on `room.created` feed events for that mapping,
	// which are pruned after 7 days — without it `getParentGroupId` returns null
	// and the room resolves to nothing. Shipping the mapping in the snapshot is
	// what makes room→parent work on the first import.
	var groupRooms []map[string]interface{}
	_ = tips.read(stateTopics,
		[]oh.DBOp{oh.Query(`SELECT * FROM group_rooms WHERE conversation_id IN (`+in+`)`, args...)},
		[]interface{}{&groupRooms},
		"none",
	)

	// The ban lists of the groups on this page THIS CALLER ADMINISTERS (the list is secret at the data level). A ban is state
	// and a 7-day event log cannot carry state, so a new, recovered or lagging
	// admin device reads it here — but only an owner or admin is served a row:
	// a member's device never receives one. Which groups the caller administers
	// is read at the leader's consistency (a demotion is not served a list from a
	// follower that has not heard of it), and the lists come with the tip of each
	// group's ADMINS topic read first in the same batch (`group/<id>/admins`), so
	// the cursor the device seeds is never past a ban the rows lack.
	//
	// `group_ban_lists` names the groups whose list the page STATES (the ones the
	// caller administers): an empty list for one of them is "nobody is banned",
	// and a group not named is one the caller may not read — the device holds
	// nothing of its bans. A failed read leaves both keys OUT and reports the
	// admin topics unread (tips.read): "nobody is banned" and "not read" are two
	// answers, and the device changes what it holds only on the first.
	//
	// THE OPEN JOIN REQUESTS GO THE SAME WAY: a pending request is
	// admins-only data, as a ban is. The participants read above leaves other
	// people's requests out for everyone; an owner's or admin's page carries the
	// open ones of the groups it administers in `group_join_requests`, read in the
	// bans' batch — the same admins' topic's tip first, since that topic is where
	// the requests' events ride — and `join_request_lists` names the groups whose
	// open requests the page STATES: none listed for one of them is "nobody is
	// asking", a group not named is one whose requests this caller may not hold.
	// Read with the bans or not at all: both keys out with them on a failure.
	var adminRows []struct {
		ConversationID string `json:"conversation_id"`
	}
	groupBans := []map[string]interface{}{}
	banLists := []string{}
	joinRequests := []map[string]interface{}{}
	bansRead := true
	if err := oh.DBQueryBatchInto(
		[]oh.DBOp{oh.Query(
			`SELECT conversation_id FROM conversation_participants
			 WHERE user_id = ? AND left_at IS NULL AND role IN ('OWNER', 'ADMIN')
			   AND `+oh.AcceptedMemberSQL+` AND conversation_id IN (`+in+`)`,
			append([]interface{}{caller}, args...)...)},
		[]interface{}{&adminRows},
	); err != nil {
		bansRead = false
		oh.LogError("backfill administered groups read failed: " + err.Error())
	}
	if bansRead && len(adminRows) > 0 {
		adminTopics := make([]interface{}, 0, len(adminRows))
		adminPlaceholders := make([]string, 0, len(adminRows))
		adminArgs := []interface{}{caller}
		for _, r := range adminRows {
			banLists = append(banLists, r.ConversationID)
			adminTopics = append(adminTopics, oh.GroupAdminsTopic(r.ConversationID))
			adminPlaceholders = append(adminPlaceholders, "?")
			adminArgs = append(adminArgs, r.ConversationID)
		}
		var rows, requests []map[string]interface{}
		if err := tips.read(adminTopics,
			[]oh.DBOp{
				oh.Query(
					`SELECT b.* FROM group_bans b
					 JOIN conversation_participants me
					   ON me.conversation_id = b.conversation_id AND me.user_id = ?
					  AND me.left_at IS NULL AND me.role IN ('OWNER', 'ADMIN') AND `+oh.AcceptedMemberAsMeSQL+`
					 WHERE b.conversation_id IN (`+strings.Join(adminPlaceholders, ",")+`)`,
					adminArgs...),
				// The open requests, the requester's row as it stands: no read
				// cursor, which a request has none of to show.
				oh.Query(
					`SELECT p.participant_id, p.conversation_id, p.user_id, p.role, p.acceptance_status,
					        p.joined_at, p.left_at, p.invited_by, p.requested_by, p.server_seq
					 FROM conversation_participants p
					 JOIN conversation_participants me
					   ON me.conversation_id = p.conversation_id AND me.user_id = ?
					  AND me.left_at IS NULL AND me.role IN ('OWNER', 'ADMIN') AND `+oh.AcceptedMemberAsMeSQL+`
					 WHERE p.conversation_id IN (`+strings.Join(adminPlaceholders, ",")+`)
					   AND p.left_at IS NULL AND p.user_id != me.user_id AND `+oh.JoinRequestRowSQL("p"),
					adminArgs...),
			},
			[]interface{}{&rows, &requests},
			"",
		); err != nil {
			bansRead = false
			banLists = banLists[:0]
			oh.LogError("backfill group bans and join requests read failed: " + err.Error())
		} else {
			if rows != nil {
				groupBans = rows
			}
			if requests != nil {
				joinRequests = requests
			}
		}
	}

	nextCursor := req.Cursor + len(conversations)
	hasMore := len(conversations) >= req.ConversationLimit

	result := map[string]interface{}{
		"conversations":   conversations,
		"participants":    participants,
		"messages":        messages,
		"message_ranges":  messageRanges,
		"receipts":        receipts,
		"reactions":       reactions,
		"message_pins":    messagePins,
		"pinned_messages": pinnedMessages,
		// `group_keys` / `group_key_shares` USED TO SHIP HERE and deliberately no
		// longer do. They were the v1 group-key stack, replaced by sender keys and, for a public group, by content-addressed archive keys —
		// neither of which a snapshot delivers. A device asks for what it is
		// missing and any holder answers, so there is nothing here to attach.
		"group_rooms": groupRooms,
		// The groups whose member list above is COMPLETE (see statedMemberLists): a
		// device closes the members it holds active that the list leaves out. A build
		// that does not know the key reads none of it.
		"participant_lists": participantLists,
		"cursor":            nil,
	}
	if bansRead {
		// Page-scoped, never null, the administered groups' alone.
		result["group_bans"] = groupBans
		result["group_ban_lists"] = banLists
		result["group_join_requests"] = joinRequests
		result["join_request_lists"] = banLists
	}
	if hasMore {
		result["cursor"] = nextCursor
	}
	// Only attach the user-global sets on page 0, and only those whose read
	// succeeded (see the success-flag rationale above).
	if req.Cursor == 0 {
		userGlobal(result)
	}
	tips.attach(result)
	oh.AckOk(result)
}

// standingRowsSQL is the caller's rows that still stand, in a conversation that
// still stands: the one predicate of the conversations the pages serve and of
// the list page 0 states of them. One text, so the two can never disagree.
const standingRowsSQL = `FROM conversations c
			 INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
			 WHERE cp.user_id = ? AND cp.left_at IS NULL
			   AND (c.status IS NULL OR c.status IN ('ACTIVE', 'PENDING_ACCEPTANCE'))
			   AND (cp.acceptance_status IS NULL OR cp.acceptance_status IN ('ACCEPTED', 'PENDING'))`

// ownOpenConversationsSQL is every GROUP where the caller's own row still
// stands — a membership, its own pending request, an invitation to it — whole,
// without the pages' order or bounds: the groups among the ids the pages go on
// to serve the same caller, once more. One column: no status, no seq, no time,
// and nothing of anyone else. A device that holds its own row pending in a
// group this list leaves out learns it ended, never how or when.
//
// Groups alone: a room carries no pending own row, and an account's rooms
// (every room of every group it is in) would only grow the list toward the
// store's per-statement row cap, where page 0 would fail for every build.
const ownOpenConversationsSQL = `SELECT cp.conversation_id
			 ` + standingRowsSQL + `
			   AND c.conversation_type = 'GROUP'`

// clearedBefore is how far the account cleared its call history, or nil when it
// never cleared: a key present on page 0 whenever the calls are, so "never
// cleared" (null) and "not read" (no key) are two answers.
// servedRange is the interval of positions a conversation's served messages
// cover: from the lowest position served when more lie below it, else
// from the start (0); up to the topic's tip, which nothing served can exceed
// except a message placed between the two reads of the batch.
//
// A row without a position sorts last: when one is among the rows served, every
// positioned row was served, and the range reaches the start.
func servedRange(tip []struct {
	NextSeq uint64 `json:"next_seq"`
}, rows []map[string]interface{}, served int) map[string]uint64 {
	var to uint64
	if len(tip) > 0 {
		to = tip[0].NextSeq
	}
	for _, m := range rows {
		if s := createdSeqOf(m); s > to {
			to = s
		}
	}
	var from uint64
	if len(rows) > served {
		from = createdSeqOf(rows[served-1])
	}
	return map[string]uint64{"from_seq": from, "to_seq": to}
}

// createdSeqOf reads a row's position (JSON numbers decode as float64); 0 for
// a row without one.
func createdSeqOf(m map[string]interface{}) uint64 {
	switch v := m["created_seq"].(type) {
	case float64:
		return uint64(v)
	case int64:
		return uint64(v)
	case uint64:
		return v
	}
	return 0
}

// topicTipColumn carries a conversation topic's newest event seq on the
// conversation row it was read with, and topicPrunedColumn the topic's pruned
// mark; both taken off before the row is served.
const (
	topicTipColumn    = "backfill_topic_tip"
	topicPrunedColumn = "backfill_topic_pruned"
)

// tipRow is one position of a topic as one read saw it: its newest event, or
// what the prune cleared of it. A topic answers with up to one of each.
type tipRow struct {
	Topic  string `json:"topic"`
	MaxSeq uint64 `json:"max_seq"`
}

// topicTips is what this page reports for each topic whose state it read: the LOWEST tip among the reads that carried the topic's
// state, each tip read in the same batch as that state, FIRST, at that read's
// consistency. A read answered by a follower behind the leader then lowers the
// tip to what that follower held, instead of a cursor passing events the rows
// do not reflect. A topic whose read failed is reported unread instead: what
// was not read cannot be stepped over.
//
// A topic's tip is the HIGHER of its newest event and its pruned mark
// (`event_seq.pruned_through`), both read in that one statement. The newest
// event alone is 0 for a topic whose every event was pruned, and a cursor
// seeded there stays below the mark for good: every sync of it answers "gap",
// and every gap asks for this whole snapshot again. The mark never passes an
// event a pull could still hand over: it is read on the same node, in the same
// statement, as the newest event, and the prune that set it deleted every event
// of the topic at or below it in that same commit (prune-events-log). That
// delete is all its soundness rests on, not how a seq is taken: the one seq
// taken apart from the commit that writes its event (`space-start`'s, through
// NextSeq) is a wake's on `spaces:push`, which logs no event, and a mark is
// never read as a position of that topic.
type topicTips struct {
	tips   map[string]uint64
	unread map[string]bool
}

func newTopicTips() *topicTips {
	return &topicTips{tips: map[string]uint64{}, unread: map[string]bool{}}
}

func (c *topicTips) lower(topic string, seq uint64) {
	if cur, ok := c.tips[topic]; !ok || seq < cur {
		c.tips[topic] = seq
	}
}

// noteRow takes the tip read with a conversation row and removes it from the row.
func (c *topicTips) noteRow(row map[string]interface{}) {
	id, _ := row["conversation_id"].(string)
	tip, _ := row[topicTipColumn].(float64)       // NULL (no events yet) is 0
	pruned, _ := row[topicPrunedColumn].(float64) // NULL (nothing pruned, or not the caller's to learn) is 0
	delete(row, topicTipColumn)
	delete(row, topicPrunedColumn)
	// MUTATION: the newest event alone — a topic pruned whole reported at 0.
	if pruned > tip {
		tip = pruned
	}
	if id != "" {
		c.lower("conversation/"+id, uint64(tip))
	}
}

// read runs one state read with the tips of `topics` read FIRST in the same
// batch: one node, one order, so the rows read after it reflect at least every
// event at or below the tip.
func (c *topicTips) read(topics []interface{}, ops []oh.DBOp, dests []interface{}, consistency string) error {
	return c.readWithMarks(topics, nil, ops, dests, consistency)
}

// placeholders is `?, ?, …`, one per value.
func placeholders(n int) string {
	ph := make([]string, n)
	for i := range ph {
		ph[i] = "?"
	}
	return strings.Join(ph, ",")
}

// readWithMarks is `read`, and in the same statement the pruned mark ALONE of
// each of `marks`: topics whose state the snapshot does not carry. Such a topic
// is reported at its mark, never at its newest event: every event at or below
// the mark is gone from the log (the prune deletes them in the commit that
// sets it, and no event is ever given a seq at or below it after), so a cursor
// there passes nothing a pull could still hand over; every event above it is
// pulled. A topic with no mark, or a mark of 0, is reported nowhere: nothing
// was pruned, and it is pulled from 0 as before.
func (c *topicTips) readWithMarks(topics, marks []interface{}, ops []oh.DBOp, dests []interface{}, consistency string) error {
	in := placeholders(len(topics))
	sql := `SELECT topic, MAX(seq) AS max_seq FROM events
			 WHERE topic IN (` + in + `) GROUP BY topic
			 UNION ALL
			 SELECT topic, pruned_through AS max_seq FROM event_seq
			 WHERE topic IN (` + in + `)`
	args := append(append([]interface{}{}, topics...), topics...)
	if len(marks) > 0 {
		// MUTATION: the newest event of a mark-only topic read too — a cursor
		// past events the snapshot does not carry; or `> 0` dropped — a topic
		// never pruned reported at 0.
		sql += `
			 UNION ALL
			 SELECT topic, pruned_through AS max_seq FROM event_seq
			 WHERE topic IN (` + placeholders(len(marks)) + `) AND pruned_through > 0`
		args = append(args, marks...)
	}
	var tips []tipRow
	err := oh.DBQueryBatchIntoConsistency(
		// MUTATION: the pruned mark left out, or read in a statement of its own.
		append([]oh.DBOp{oh.Query(sql, args...)}, ops...),
		append([]interface{}{&tips}, dests...),
		consistency,
	)
	if err != nil {
		// MUTATION: the mark-only topics left out — one seeded from a read that failed.
		for _, t := range append(append([]interface{}{}, topics...), marks...) {
			c.unread[t.(string)] = true
		}
		return err
	}
	seen := make(map[string]uint64, len(tips))
	for _, t := range tips {
		// MUTATION: the last row kept — the newest event over a higher mark.
		if t.MaxSeq > seen[t.Topic] {
			seen[t.Topic] = t.MaxSeq
		}
	}
	for _, t := range topics {
		topic := t.(string)
		c.lower(topic, seen[topic]) // a topic with no events read at 0
	}
	for _, t := range marks {
		topic := t.(string)
		// MUTATION: a topic with no mark reported at 0.
		if mark, ok := seen[topic]; ok && mark > 0 {
			c.lower(topic, mark)
		}
	}
	return nil
}

// attach puts the page's report on the answer: `topic_tips` for every topic
// read whole, `topic_tips_unread` for every topic a failed read covered.
func (c *topicTips) attach(page map[string]interface{}) {
	read := map[string]uint64{}
	for t, v := range c.tips {
		if !c.unread[t] {
			read[t] = v
		}
	}
	unread := make([]string, 0, len(c.unread))
	for t := range c.unread {
		unread = append(unread, t)
	}
	sort.Strings(unread)
	page["topic_tips"] = read
	page["topic_tips_unread"] = unread
	if len(unread) > 0 {
		oh.LogError("sync-backfill: reads failed for " + strings.Join(unread, ",") +
			" — those topics are seeded nowhere and pulled from 0")
	}
}

// statedMemberLists names the groups of the page whose member list the
// participants read states COMPLETELY: every row not left, every other person's
// join request aside (admins-only data, served apart). That holds where the
// caller's own row was read as a member, ACCEPTED (`served`) — never a group it
// only asked to join or is only invited to, where it is served its own row alone
// — and only for a GROUP: a room's members are its group's. A device closes the
// members it holds active that such a list leaves out, at or below the
// conversation's tip; a group not named closes nothing, so an absent key (an
// older server) and an unnamed group are the same answer: unknown is not "left".
func statedMemberLists(conversations []map[string]interface{}, served map[string]bool) []string {
	out := []string{}
	for _, c := range conversations {
		id, _ := c["conversation_id"].(string)
		kind, _ := c["conversation_type"].(string)
		if id != "" && kind == "GROUP" && served[id] {
			out = append(out, id)
		}
	}
	return out
}
