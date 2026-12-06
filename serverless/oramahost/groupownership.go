package oramahost

import (
	"encoding/json"
	"errors"
	"fmt"
)

// ErrNoConversationSeq: the change committed but its conversation topic's seq
// was not handed back — the caller cannot announce it, and answers retryably.
var ErrNoConversationSeq = errors.New("no seq allocated for the conversation topic")

// A GROUP CHANGES HANDS OR ENDS IN ONE PLACE.
//
// Two changes concern a whole group at once — its owner handing it over
// (conversation-transfer-owner) and its owner deleting it (conversation-delete)
// — and a third route takes both: a vanishing owner's groups
// go to an admin, or are deleted when there is none (account-vanish). Each
// writes the change and tells every member in ONE commit, the same events on
// the same topics. Written once here, so the three cannot drift into a group
// deleted one way by its owner and another way by a vanish.

// GroupAudience is everyone told of a change to a group: its conversation
// topic and the feed of every participant (pending invitees included — a
// cancelled invitation must reach them), the actor's own feed among them —
// never a join request's requester, who was never admitted and learns nothing
// of the group (a deleted group's requests end apart,
// OweRequestEndsOfDelete).
type GroupAudience struct {
	ConversationID string
	Actor          string
	ConvTopic      string
	FeedTopics     []string
}

// GroupAudienceFor reads the audience of a change to `conversationID` made by
// `actor`. ok=false when any of it could not be read: a change committed on an
// audience it could not read tells the members it missed nothing, ever — for a
// vanish there is no second run — and refusing costs
// nothing, since nothing is written before the commit.
func GroupAudienceFor(conversationID, actor string) (GroupAudience, bool) {
	a := GroupAudience{ConversationID: conversationID, Actor: actor, ConvTopic: "conversation/" + conversationID}
	var participants []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(groupAudienceSQL, []interface{}{conversationID}, &participants) {
		return a, false
	}
	a.FeedTopics = make([]string, 0, len(participants)+1)
	a.FeedTopics = append(a.FeedTopics, "user/"+actor+"/feed")
	for _, p := range participants {
		if p.UserID != actor {
			a.FeedTopics = append(a.FeedTopics, "user/"+p.UserID+"/feed")
		}
	}
	return a, true
}

// FeedCopy is the copy of a change to a group every member's feed is owed —
// the topic every device always holds. Canonical: it carries the conversation
// topic's seq as `server_seq`, for a member whose membership the change closes
// on the conversation axis.
func (a GroupAudience) FeedCopy(eventType string, data map[string]interface{}, ids map[string]string, canonical bool) Copy {
	c := Copy{Kind: CopyEvent, EventType: eventType, Data: data, IDs: ids}
	if canonical {
		c.Stamp = StampServerSeq
	}
	return c
}

// GroupChange is one group a vanish resolves (ResolveOwnedGroups): a part of
// the vanish's change, committed on its own before the vanish's record, its
// feed copies owed under the vanish's key.
type GroupChange struct {
	ChangeKey string
	// Owner: the vanishing owner. The change applies only while the group is
	// still theirs, read once as its commit starts (partRecordOp): a hand-over
	// from another of their devices landing after the group was read made it
	// another's, and the change then writes, announces and owes nothing.
	Owner string
	// Successor: for a hand-over, the admin it goes to — still one as the
	// commit starts, or nothing of it applies.
	Successor string
	Audience  GroupAudience
	EventType string
	Data      map[string]interface{}
	IDs       map[string]string
	Canonical bool
	State     []DBOp
	// DeletedAt: for a delete (`conversation.deleted`), the instant its
	// ConversationDeleteOps leaves every row at — what tells the join requests
	// it closed, whose requesters are told apart (OweRequestEndsOfDelete).
	DeletedAt string
}

// partRecordOp records, in a group change's own commit and before anything it
// changes, whether the group was still the owner's (applied) and the
// conversation topic's seq it then stands at, under a key of its own (the
// vanish's key and the group): written once, it is the one row a read after
// the commit finds this commit's outcome on (a
// participant row read back may already carry a later change's). Every
// statement after it is held to it (GroupPartApplied). Its read is partSeqOp.
func (c GroupChange) partRecordOp() DBOp {
	g := c.stillTheOwners()
	args := []interface{}{c.partKey()}
	args = append(args, g.Args...)
	args = append(args, g.Args...)
	args = append(args, c.Audience.ConvTopic)
	return Exec(
		`INSERT INTO idempotency_log (key, op, request_digest, applied, server_seq, answer, created_at)
		 VALUES (?, 'account.vanish.group', '', `+g.SQL+`, CASE WHEN `+g.SQL+` THEN `+SeqRefSQL()+` END,
		         '{"result":{}}', (unixepoch('now') * 1000))`,
		args...,
	)
}

// SuccessorAdminSQL: the successor is a current, accepted admin of the group —
// the one a group may be handed to. Args: the group, the successor.
const SuccessorAdminSQL = `EXISTS (SELECT 1 FROM conversation_participants
	WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND role = 'ADMIN'
	  AND ` + AcceptedMemberSQL + `)`

// stillTheOwners: the group is still the owner's — and, for a hand-over, the
// successor still one of its admins: one who left or was demoted after the
// group was read is never handed it.
func (c GroupChange) stillTheOwners() Cond {
	owned := `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ? AND deleted_at IS NULL)`
	if c.Successor == "" {
		return Cond{`(` + owned + `)`, []interface{}{c.Audience.ConversationID, c.Owner}}
	}
	return Cond{`(` + owned + ` AND ` + SuccessorAdminSQL + `)`,
		[]interface{}{c.Audience.ConversationID, c.Owner, c.Audience.ConversationID, c.Successor}}
}

func (c GroupChange) partKey() string { return groupPartKey(c.ChangeKey, c.Audience.ConversationID) }

func groupPartKey(changeKey, conv string) string { return changeKey + "#" + conv }

// GroupPartApplied holds a statement of the group `conv`'s part of the change
// `changeKey` to its record: it runs only where the group was still the
// owner's as the commit started.
func GroupPartApplied(changeKey, conv string) Cond {
	return Cond{`EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`,
		[]interface{}{groupPartKey(changeKey, conv)}}
}

func (c GroupChange) partSeqOp() DBOp {
	return Query(`SELECT server_seq AS next_seq, applied FROM idempotency_log WHERE key = ?`, c.partKey())
}

// Commit writes the change — only while the group is still the owner's — its
// event on the conversation topic and every feed copy in ONE commit whose
// size does not grow with the group. Returns the conversation topic's seq, or
// applied=false when the group was no longer the owner's: nothing written,
// nothing owed.
func (c GroupChange) Commit() (seq uint64, applied bool, err error) {
	a := c.Audience
	held := GroupPartApplied(c.ChangeKey, a.ConversationID)
	ops := make([]DBOp, 0, len(c.State)+12)
	ops = append(ops, seqAllocWhereOps(a.ConvTopic, c.stillTheOwners())...)
	recordAt := len(ops)
	ops = append(ops, c.partRecordOp())
	ops = append(ops, c.State...)
	stamp := Stamp(0)
	if c.Canonical {
		stamp = StampServerSeq
	}
	ops = append(ops, eventOp(a.ConvTopic, c.EventType, c.Data, stamp, held))
	feeds := a.FeedCopy(c.EventType, c.Data, c.IDs, c.Canonical)
	feeds.Part = a.ConversationID
	ops = append(ops, oweToOps(c.ChangeKey, a.ConvTopic, feeds, a.FeedTopics, held)...)
	if c.EventType == "conversation.deleted" {
		if c.DeletedAt == "" {
			return 0, false, fmt.Errorf("group %s: a delete with no instant", a.ConversationID)
		}
		// Each join request the delete closed ends on its requester's own
		// feed, and nowhere else: not in the audience above.
		ops = append(ops, requestEndsOfDeleteOps(c.ChangeKey, a.ConversationID, c.DeletedAt, held)...)
		// A deleted group's public avatar is released like a replaced one: the same job conversation-delete owes, in the same
		// commit, held to the part's record like the copies above.
		ops = append(ops, oweToOps(c.ChangeKey, "", releaseJob(AvatarOwnerOfConversation(a.ConversationID)),
			[]string{JobTopic}, held)...)
	}
	ops = append(ops, HomeWakeOp(c.ChangeKey, a.ConvTopic, c.EventType, c.IDs, held))
	ops = append(ops, AppendOwedEventsOps(c.ChangeKey)...)
	fetchIdx := len(ops)
	ops = append(ops, c.partSeqOp())
	result, err := DBTransaction(ops)
	if err != nil {
		if ConstraintFailedAt(err, recordAt) {
			// An earlier run of this vanish decided this group — refused, or
			// applied and since undone (handed back, the vanish itself never
			// committed) — and the group is the owner's again: that decision
			// is stale. A part record is read only in its own commit, so it is
			// cleared, and the vanish runs again on the group as it stands.
			if _, derr := DBExecuteV2(`DELETE FROM idempotency_log WHERE key = ? AND op = 'account.vanish.group'`,
				[]interface{}{c.partKey()}); derr != nil {
				return 0, false, derr
			}
			return 0, false, fmt.Errorf("group %s: an earlier decision of this vanish stood on a state since changed", a.ConversationID)
		}
		return 0, false, err
	}
	if fetchIdx >= len(result.Results) || len(result.Results[fetchIdx].Rows) != 1 {
		return 0, false, ErrNoConversationSeq
	}
	var part struct {
		NextSeq uint64 `json:"next_seq"`
		Applied int    `json:"applied"`
	}
	raw, _ := json.Marshal(result.Results[fetchIdx].Rows[0])
	if err := json.Unmarshal(raw, &part); err != nil {
		return 0, false, ErrNoConversationSeq
	}
	if part.Applied != 1 {
		return 0, false, nil
	}
	if part.NextSeq == 0 {
		return 0, false, ErrNoConversationSeq
	}
	return part.NextSeq, true, nil
}

// Deliver wakes the conversation topic and every feed the commit appended a
// copy to — all owed in the commit. A wake that fails stays owed, and is an
// error: the vanish answers retryably and its retry sends it. Wakes only: the
// vanish's avatar release (a job) is the sweep's, never waited on here.
func (c GroupChange) Deliver() error {
	// Past the invocation's publish budget (a group of 1024 members): what is
	// left is owed, and fanout-sweep's — not a failure to answer retryably.
	if err := DrainOwed(c.ChangeKey); err != nil && !errors.Is(err, errMoreOwed) {
		return err
	}
	return nil
}

// OwnerHandoverOps moves a group from `oldOwner` to `newOwner`, who leaves no
// one in two minds: created_by (the ownership authority) moves — guarded on the
// old owner, so a concurrent second hand-over is a no-op — the successor's role
// becomes OWNER, and the old owner leaves, demoted to MEMBER so their row says
// what the group is. A row that had already left (an owner an admin removed)
// is not touched here and keeps OWNER; a return resets it all the same
// (RoleOnReturnSQL names the owner by created_by, which has moved by then). The
// old owner's privacy exceptions end with their membership. Every
// statement holds only where `where` does: a client write's Applied(), so a
// hand-over its guard refused touches no row (a second
// hand-over to the same successor re-stamped their row with no event).
func OwnerHandoverOps(conversationID, oldOwner, newOwner, leftAt string, where Cond) []DBOp {
	ops := []DBOp{
		Exec(
			`UPDATE conversations SET created_by = ?, updated_at = ?
			 WHERE conversation_id = ? AND created_by = ? AND `+where.SQL,
			append([]interface{}{newOwner, NowIso(), conversationID, oldOwner}, where.Args...)...,
		),
		// The roles move only if the hand-over above took: a concurrent
		// hand-over that moved created_by first leaves this one a no-op, never
		// a second OWNER role beside the real owner.
		// Both rows record the conversation seq the hand-over is announced at,
		// allocated first in its commit.
		Exec(
			`UPDATE conversation_participants SET role = 'OWNER', server_seq = `+RowSeqSQL()+`
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
			   AND EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)
			   AND `+where.SQL,
			append([]interface{}{"conversation/" + conversationID, conversationID, newOwner, conversationID, newOwner},
				where.Args...)...,
		),
		Exec(
			`UPDATE conversation_participants SET left_at = ?, role = 'MEMBER', server_seq = `+RowSeqSQL()+`
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
			   AND EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)
			   AND `+where.SQL,
			append([]interface{}{leftAt, "conversation/" + conversationID, conversationID, oldOwner, conversationID, newOwner},
				where.Args...)...,
		),
	}
	ops = append(ops, EndMemberExceptionsOps(conversationID, oldOwner, where)...)
	// The old owner left: what it was charged for of the group's avatars moves
	// to the new owner in this commit (GroupAvatarChargeOp).
	return append(ops, GroupAvatarChargeOp(conversationID, where))
}

// ConversationDeleteOps ends a conversation for everyone in it: tombstoned,
// its slug released (0025), every member left, its blocks dropped, every
// member's privacy exceptions ended — and the same for each of its
// rooms, which clients cascade off the group's own event. (Every
// conversation deleted is a group: a DM, the one that had no rooms
// to cascade to, has no server row.) The rooms are ended by statements over
// the group's rooms as the commit finds them, a fixed number however many
// there are (one statement set per room grew the
// delete's commit past what a commit holds). Every statement holds only where
// `where` does.
func ConversationDeleteOps(conversationID, deletedAt string, where Cond) []DBOp {
	w, wa := where.SQL, where.Args
	with := func(args ...interface{}) []interface{} { return append(args, wa...) }
	ops := []DBOp{
		Exec(
			`UPDATE conversations SET status = 'DELETED', deleted_at = ?, slug = NULL
			 WHERE conversation_id = ? AND `+w,
			with(deletedAt, conversationID)...,
		),
		// The rows record the conversation seq the delete is announced at,
		// allocated first in its commit. A room's rows below are
		// not: the room gets no event of its own — its members cascade from
		// the group's — and a deleted room is never compared again.
		Exec(
			`UPDATE conversation_participants SET left_at = ?, server_seq = `+RowSeqSQL()+`
			 WHERE conversation_id = ? AND left_at IS NULL AND `+w,
			with(deletedAt, "conversation/"+conversationID, conversationID)...,
		),
		Exec(`DELETE FROM group_blocks WHERE conversation_id = ? AND `+w, with(conversationID)...),
		// And the memory of who decided those blocks last (migration 0184): the
		// group is gone, no block of it is written again.
		Exec(`DELETE FROM state_decisions WHERE kind = 'block-group' AND entity = ? AND `+w, with(conversationID)...),
	}
	// And the group's own ban list, with the memory of who decided it.
	ops = append(ops, GroupBanEndOps(conversationID, where)...)
	ops = append(ops, EndConversationExceptionsOps(conversationID, where)...)
	// A deleted group's avatars are charged to nobody from this commit: the release job it owes unpins them (GroupAvatarChargeOp, after the
	// tombstone above).
	ops = append(ops, GroupAvatarChargeOp(conversationID, where))
	const rooms = `(SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?)`
	return append(ops,
		Exec(
			`UPDATE conversations SET status = 'DELETED', deleted_at = ?, slug = NULL
			 WHERE conversation_id IN `+rooms+` AND `+w,
			with(deletedAt, conversationID)...,
		),
		Exec(
			`UPDATE conversation_participants SET left_at = ?
			 WHERE left_at IS NULL AND conversation_id IN `+rooms+` AND `+w,
			with(deletedAt, conversationID)...,
		),
		Exec(`DELETE FROM conversation_privacy_exceptions WHERE conversation_id IN `+rooms+` AND `+w,
			with(conversationID)...),
		Exec(
			`UPDATE conversation_participants SET ghost_trail_exempt = 0
			 WHERE ghost_trail_exempt != 0 AND conversation_id IN `+rooms+` AND `+w,
			with(conversationID)...,
		),
		// Last: the statements above find the rooms through these rows.
		Exec(`DELETE FROM group_rooms WHERE parent_group_id = ? AND `+w, with(conversationID)...),
	)
}

// GroupSuccessor is who takes a group whose owner can no longer hand it over
// (a vanish): the active, accepted ADMIN who has been in the group
// longest, and who holds the paid tier an owner must (conversation-transfer-
// owner's own gate). "" when the group has no such admin. ok=false when it
// could not be read.
//
// "LONGEST" IS join_seq, NEVER joined_at. joined_at is the
// time the CLIENT sent with its admission — an accept, an approval, an add —
// checked only for being present, so a member could backdate it (or send any
// string that sorts first) and put themselves at the head of the line for the
// group. join_seq is the conversation's position at the admission, written by
// the server alone (join-request-approve, message-request-accept; 0049). Ties
// — only members from before 0049, and the creator, hold 0 — break on user id,
// so every run picks the same one.
func GroupSuccessor(conversationID, owner string) (string, bool) {
	var admins []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(
		`SELECT user_id FROM conversation_participants
		 WHERE conversation_id = ? AND user_id != ? AND role = 'ADMIN'
		   AND left_at IS NULL AND acceptance_status = 'ACCEPTED'
		 ORDER BY join_seq ASC, user_id ASC`,
		[]interface{}{conversationID, owner}, &admins,
	) {
		return "", false
	}
	// Strict: an admin whose users row is missing is not judged FREE either,
	// for here FREE for every admin means DELETING the group — neither a database
	// hiccup nor a missing row may decide that. Could not tell is ok=false, and
	// the vanish is retried.
	for _, a := range admins {
		tier, ok := ResolveTierStrict(a.UserID)
		if !ok {
			return "", false
		}
		if RequiresPaidTier(tier) {
			return a.UserID, true
		}
	}
	return "", true
}

// stillOwned: whether `owner` still owns the live group `conv`. ok=false when
// it could not be read.
func stillOwned(conv, owner string) (still bool, ok bool) {
	var rows []struct {
		C int `json:"c"`
	}
	if !DBQueryInto(`SELECT COUNT(*) AS c FROM conversations WHERE conversation_id = ? AND created_by = ? AND deleted_at IS NULL`,
		[]interface{}{conv, owner}, &rows) || len(rows) != 1 {
		return false, false
	}
	return rows[0].C == 1, true
}

// ResolveOwnedGroups hands every live group `owner` owns to its successor, or
// deletes it when it has none — the vanish's answer to "an owner leaves only
// by handing over or deleting". One commit per group, each the
// size of a manual transfer or delete, its feed copies owed under the
// vanish's record key (`changeKey`), the group its part. Safe to run again: a
// group done is no longer this owner's. Returns how many groups went each way,
// or the first failure.
func ResolveOwnedGroups(owner, at, changeKey string) (handedOver, deleted int, err error) {
	// What an earlier run of this vanish committed but could not deliver — its
	// wakes; the avatar release it also owes is the sweep's (DrainOwed runs no
	// job), so a vanish never waits on the storage network.
	if err := DrainOwed(changeKey); err != nil && !errors.Is(err, errMoreOwed) {
		return 0, 0, err
	}
	var owned []struct {
		ConversationID string `json:"conversation_id"`
	}
	if !DBQueryInto(
		`SELECT conversation_id FROM conversations
		 WHERE created_by = ? AND conversation_type = 'GROUP' AND deleted_at IS NULL
		   AND (status IS NULL OR status != 'DELETED')`,
		[]interface{}{owner}, &owned,
	) {
		return 0, 0, fmt.Errorf("could not read the groups %s owns", owner)
	}
	// Every successor is read first, then every hand-over commits, and the
	// deletes — which nothing undoes — go last: this runs
	// before the vanish's own commit, so a vanish refused after it (a roster
	// published in that instant) keeps whatever it can of its groups.
	successors := make([]string, len(owned))
	for i, g := range owned {
		successor, ok := GroupSuccessor(g.ConversationID, owner)
		if !ok {
			return 0, 0, fmt.Errorf("could not read the admins of %s", g.ConversationID)
		}
		successors[i] = successor
	}
	order := make([]int, 0, len(owned))
	for i := range owned {
		if successors[i] != "" {
			order = append(order, i)
		}
	}
	for i := range owned {
		if successors[i] == "" {
			order = append(order, i)
		}
	}
	for _, i := range order {
		g, successor := owned[i], successors[i]
		var change GroupChange
		if successor != "" {
			change = GroupChange{
				ChangeKey: changeKey,
				EventType: "conversation.owner-changed",
				Data: map[string]interface{}{
					"conversation_id":   g.ConversationID,
					"new_owner_user_id": successor,
					"old_owner_user_id": owner,
					"server_timestamp":  NowMillis(),
				},
				IDs: map[string]string{
					"conversation_id":   g.ConversationID,
					"new_owner_user_id": successor,
					"old_owner_user_id": owner,
				},
				Canonical: true,
				State:     OwnerHandoverOps(g.ConversationID, owner, successor, at, GroupPartApplied(changeKey, g.ConversationID)),
			}
		} else {
			change = GroupChange{
				ChangeKey: changeKey,
				EventType: "conversation.deleted",
				Data: map[string]interface{}{
					"conversation_id":  g.ConversationID,
					"user_id":          owner,
					"deleted_at":       at,
					"server_timestamp": NowMillis(),
				},
				IDs:       map[string]string{"conversation_id": g.ConversationID, "user_id": owner},
				State:     ConversationDeleteOps(g.ConversationID, at, GroupPartApplied(changeKey, g.ConversationID)),
				DeletedAt: at,
			}
		}
		audience, ok := GroupAudienceFor(g.ConversationID, owner)
		if !ok {
			return handedOver, deleted, fmt.Errorf("could not read the members of %s", g.ConversationID)
		}
		change.Audience = audience
		change.Owner = owner
		change.Successor = successor
		_, applied, err := change.Commit()
		if err != nil {
			return handedOver, deleted, err
		}
		if !applied {
			still, ok := stillOwned(g.ConversationID, owner)
			if !ok {
				return handedOver, deleted, fmt.Errorf("could not read whether %s is still %s's", g.ConversationID, owner)
			}
			if still {
				// Still theirs: the successor read for it left, or was
				// demoted, meanwhile. Its refused part record cleared now, so
				// the vanish's next send decides the group afresh on its
				// admins as they then stand.
				if _, derr := DBExecuteV2(`DELETE FROM idempotency_log WHERE key = ? AND op = 'account.vanish.group'`,
					[]interface{}{change.partKey()}); derr != nil {
					return handedOver, deleted, derr
				}
				return handedOver, deleted, fmt.Errorf("group %s: its successor is no longer an admin", g.ConversationID)
			}
			// Another of the owner's devices handed it over meanwhile: no
			// longer theirs, and nothing of it is the vanish's.
			LogInfo("vanish: group " + g.ConversationID + " was no longer the owner's when its change committed")
			continue
		}
		if err := change.Deliver(); err != nil {
			return handedOver, deleted, err
		}
		if successor != "" {
			handedOver++
			LogInfo("vanish: group " + g.ConversationID + " handed to its longest-standing admin")
		} else {
			deleted++
			LogInfo("vanish: group " + g.ConversationID + " deleted, no admin to take it")
		}
	}
	return handedOver, deleted, nil
}
