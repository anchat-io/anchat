package oramahost

import (
	"encoding/json"
	"errors"
)

// THE SERVER ANNOUNCES A CHANGE OF TIER.
//
// The tier of ANOTHER account is the server's word (`user.tiers`, relation-gated
// by RelatedUsers, userrelation.go) and a device caches it for five minutes. A
// profile field reaches a contact as device mail; a tier is server-authored, so
// nothing but the server can tell the accounts that are related to its owner
// that it moved. Without that, a chats list that stays mounted drew the old
// badge until the app was restarted.
//
// The announcement is `user.tier_changed` on the feed of every account the
// subject is related to — and on the subject's own, for its other devices. It
// carries NO tier: `{"user_id": subject}` and nothing else. The receiver drops
// what it cached and asks `user.tiers` again, which judges the relation at read
// time; a tier in the payload would be a second answer to a question the gate
// already answers, and would outlive a relation that ended after the event.
//
// WHO IS TOLD is the reverse of RelatedUsers: R is told of S when
// `S ∈ RelatedUsers(R, [S])` — R is S, or a co-participant of S by exactly the
// participant term of RelatedUsers (restated with the two sides swapped).
// tests/specs/tier-changed-audience-sql executes both statements over every row
// state and fails if they differ. So a requester's change of tier is told to
// the admins deciding on its request (the requests screen draws its badge and
// refreshes on this event) and to no plain member of that group
// (RequestSeenOnlyByAdminsSQL); a requester
// is told of no member's change. A CONTACT is not told here: the
// subject's own device deposits `tier.changed` to its contacts, which re-read
// `door.profile` — the server no longer knows who they are.
//
// WHEN: in the commit of every writer of a tier input (a subscription row, the
// NFT collection in users.preferences) and, for the moment a row stops granting,
// from the cron that finds it (subscription-expiry-reminders: nothing writes at
// that moment). The copies are the ordinary owed copies (owed.go): appended to
// each feed in the commit, their wakes sent after it, by the writer, a retry or
// fanout-sweep.
//
// COST. One owed row and one event per receiver, written by set-based
// statements (no statement count grows with the audience). Wakes go out 99 to a
// claim; a request sends what its publish budget holds (owed.go, about 984)
// and the sweep up to sweepChunks claims a run of a change, once a minute, the
// rest of the audience on the runs after it — nothing is dropped, and a device
// that opens the app before its wake arrives reads the event from its feed's
// log all the same.

// TierChangedEvent is the feed event's type; the client registers a handler for
// it (applyHandlers/account.ts).
const TierChangedEvent = "user.tier_changed"

// tierChangedFeedsSQL selects the feed of every account `subject` is related
// to, as RelatedUsers reads it for that account. Args: the subject, twice. Read
// on the leader, in the commit, like the relation itself.
//
// The participant term is relatedUsersSQL's with me/them swapped: `them` is the
// subject, `me` the account that would ask.
var tierChangedFeedsSQL = `SELECT 'user/' || r.user_id || '/feed' AS topic FROM (
    SELECT ? AS user_id
    UNION
    SELECT me.user_id
      FROM conversation_participants them
      JOIN conversation_participants me ON me.conversation_id = them.conversation_id
     WHERE them.user_id = ?
       AND me.left_at IS NULL
       AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
       AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED'
            OR them.ever_member = 1
            OR (them.acceptance_status = 'PENDING' AND them.left_at IS NULL
                AND ` + RequestSeenOnlyByAdminsSQL("me", "them") + `))
  ) r`

// TierChangedFeedsSQL is the statement TierChangedFeeds runs, for the
// executed-SQL vector.
func TierChangedFeedsSQL() string { return tierChangedFeedsSQL }

// TierChangedFeeds selects, inside the commit, the feed topic of every account
// that `subject` is related to (itself included).
func TierChangedFeeds(subject string) Cond {
	return Cond{tierChangedFeedsSQL, []interface{}{subject, subject}}
}

// TierChangedCopy is the announcement of a change of `subject`'s tier: the
// subject alone, no tier. Its part is the subject, so one change that announces
// several subjects (the expiry cron) owes a feed one copy for each.
func TierChangedCopy(subject string) Copy {
	return Copy{
		Kind: CopyEvent, EventType: TierChangedEvent, Part: subject,
		Data: map[string]interface{}{"user_id": subject},
		IDs:  map[string]string{"user_id": subject},
	}
}

// OweTierChanged is the announcement of a change of `subject`'s tier to every
// account it is related to — for Write.Owe of a client write whose commit
// changed an input of that tier. It is owed only where the write applies.
func (w ClientWrite) OweTierChanged(home, subject string) []DBOp {
	return w.OweToSelected(home, TierChangedCopy(subject), TierChangedFeeds(subject))
}

// TierChangedOps is the same announcement for a writer that is not a client
// write (a payment settled by a cron or the site, an NFT reconcile, the expiry
// cron): the owed copies of each subject under `changeKey`, then their
// appending to the feeds' events — statements for the writer's own transaction,
// beside the change. `changeKey` must be unique to that commit (the owed table's
// key is the change, the part and the topic). Deliver it with DeliverOwedInline.
func TierChangedOps(changeKey string, subjects ...string) []DBOp {
	ops := make([]DBOp, 0, len(subjects)+4)
	for _, subject := range subjects {
		feeds := TierChangedFeeds(subject)
		c := TierChangedCopy(subject)
		data, _ := json.Marshal(c.Data)
		ops = append(ops, owedInsertOp(changeKey, c, string(data), "", feeds.SQL, feeds.Args, Always()))
	}
	return append(ops, AppendOwedEventsOps(changeKey)...)
}

// DeliverOwedInline sends what `changeKey` owes that a request may send before
// it answers (what the invocation's publish budget holds). What is left is the sweep's and is
// not an error: a nil return means everything owed is either sent or durably
// owed. A real failure is returned; what it did not send stays owed.
func DeliverOwedInline(changeKey string) error {
	if err := DrainOwedUpTo(changeKey, 0, 0); err != nil && !errors.Is(err, errMoreOwed) {
		return err
	}
	return nil
}
