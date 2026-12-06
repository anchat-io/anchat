package oramahost

// THE PUSH OF A DEPOSIT: ITS BUDGET AND ITS SOUND.
//
// Every urgent deposit pushes the mailbox's device (mailboxwake.go; through its
// push topic, pushtopic.go), and any
// holder of a door may send urgent deposits (DepositsPerDoorPerHour through
// each door). So the push has a budget of its own, per MAILBOX, and a quiet
// rule, both decided by mailbox-push-handler in the one commit that claims the
// deposit's position:
//
//   - the PUSH BUDGET: a mailbox is pushed at most MailboxPushesPerHour times an
//     hour and MailboxPushesPerDay a day. Over it the wake still reaches a
//     connected device (mailbox-deposit publishes it, unrecorded) and the next
//     pull finds the deposit; only the push is withheld. The claim still moves,
//     so a trigger delivered again does not push either. A push is stamped in
//     user_lookups under MailboxPushBudgetKey, a minute stamp like every budget
//     row of the delivery plane (mailboxbudget.go), pruned with them.
//   - the SOUND: an iPhone that is pushed again within the minute of the last
//     audible push shows the banner without a sound (one sound a minute,
//     nothing withheld). The last audible push's minute is
//     `mailbox_seq.audible_push_min` (migration 0211). The APNs leg alone is
//     quiet: an Android phone composes its own sound from the wake.
//
// What it leaves at rest, stated: up to MailboxPushesPerDay minute stamps per
// mailbox for a day, which say that something urgent was deposited into that
// mailbox at those minutes (the deposit budget already keeps the same minute
// per door), and the minute of the newest audible push. Nothing names a door, a
// sender or a pair.
//
// The figures are configuration, here and nowhere else.
const (
	// MailboxPushesPerHour / MailboxPushesPerDay: what one mailbox is pushed. A
	// person reading their phone does not get a hundred buzzes an hour from a
	// door holder who sends them. They sit BELOW the peek budget
	// (MailboxPeeksPerHour: a peek answers a push, and may also be repeated by
	// the extension), so the push budget, never the peek's, ends a flood.
	MailboxPushesPerHour = 60
	MailboxPushesPerDay  = 600

	// MailboxQuietPushesPerHour / MailboxQuietPushesPerDay: the ceiling a QUIET
	// wake (an own device's read, mailboxwake.go) must stay under, counted in
	// the same stamps as every push of the mailbox. Half the budget: however
	// many chats are read, the other half is left for the pushes a message, a
	// request or a pin needs.
	MailboxQuietPushesPerHour = MailboxPushesPerHour / 2
	MailboxQuietPushesPerDay  = MailboxPushesPerDay / 2

	// MailboxSoundQuietMin: how many minutes after an audible push the next one
	// is quiet. One minute (a minute bucket, never a
	// millisecond, because that is what the delivery plane keeps at rest).
	MailboxSoundQuietMin = 1
)

// MailboxPushBudgetKey is a mailbox's push budget in user_lookups. It begins
// with the deposit budget's `dep:`, so mailbox-prune's pass over that prefix
// range removes its stamps once past the day window. Mailbox ids are hex, so no
// id spells a prefix.
func MailboxPushBudgetKey(mailboxID string) string { return "dep:push:" + mailboxID }

const (
	// mailboxPushRoomSQL: one more push fits both windows of a mailbox. Args:
	// key, hour floor, hour limit, key, day floor, day limit.
	mailboxPushRoomSQL = `(SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
	   AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`
	// mailboxPushFreshSQL: this run's deposit is one nobody has claimed. Args:
	// the mailbox, the position.
	mailboxPushFreshSQL = `EXISTS (SELECT 1 FROM mailbox_seq WHERE mailbox_id = ? AND pushed_seq < ?)`

	// MailboxPushAudibleSQL marks the minute of an audible push, only where the
	// push is allowed (unclaimed position, room in the budget) and the last
	// audible one is NULL or from an earlier minute than the quiet window
	// reaches. Rows affected 1: audible; 0 with the stamp 1: quiet.
	// Args: the minute, the mailbox, the position, the mailbox, the quiet
	// floor, then the room's six.
	MailboxPushAudibleSQL = `UPDATE mailbox_seq SET audible_push_min = ?
	 WHERE mailbox_id = ? AND pushed_seq < ?
	   AND (audible_push_min IS NULL OR audible_push_min <= ?)
	   AND ` + mailboxPushRoomSQL

	// MailboxPushStampSQL records the push in the budget, only where it is
	// allowed (the same condition as the audible mark). Rows affected 1: the
	// push goes; 0: it is over budget, or this position was claimed already.
	// Args: key, minute stamp, the mailbox, the position, the room's six.
	MailboxPushStampSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at)
	 SELECT ?, ? WHERE ` + mailboxPushFreshSQL + ` AND ` + mailboxPushRoomSQL

	// MailboxPushPruneSQL ends the mailbox's stamps older than the day window,
	// in the commit that may add the next one. Args: key, the floor.
	MailboxPushPruneSQL = `DELETE FROM user_lookups WHERE caller_user_id = ? AND looked_up_at <= ?`
)

// MailboxPushClaimOps are the statements of the commit that claims the push of
// the deposit at `seq` in `mailboxID`, at `nowMs`, in this order:
//
//	0 prune      the day-old stamps of the budget
//	1 audible    MailboxPushAudibleSQL (not for a quiet wake: it makes no
//	             sound, and marking it would silence the next message)
//	2 stamp      MailboxPushStampSQL
//	3 claim      MailboxPushClaimSQL: raises the mark
//
// The audible mark and the stamp read the state BEFORE the claim moves the
// mark, in this order, so each answers from the same facts without reading a
// row count back: the claim goes last. The caller appends its own reads
// (MailboxPushClaimLen of them come first). A quiet wake is held to the quiet
// ceilings (MailboxQuietPushesPerHour/Day) in the same stamps.
func MailboxPushClaimOps(mailboxID string, seq int64, nowMs int64, quiet bool) []DBOp {
	now := minuteStamp(nowMs)
	key := MailboxPushBudgetKey(mailboxID)
	perHour, perDay := MailboxPushesPerHour, MailboxPushesPerDay
	if quiet {
		perHour, perDay = MailboxQuietPushesPerHour, MailboxQuietPushesPerDay
	}
	room := []interface{}{
		key, now - userLookupHourMs, perHour,
		key, now - userLookupDayMs, perDay,
	}
	minute := nowMs / 60000
	ops := []DBOp{Exec(MailboxPushPruneSQL, key, now-userLookupDayMs)}
	if !quiet {
		ops = append(ops, Exec(MailboxPushAudibleSQL, append([]interface{}{minute, mailboxID, seq, minute - MailboxSoundQuietMin}, room...)...))
	}
	return append(ops,
		Exec(MailboxPushStampSQL, append([]interface{}{key, now, mailboxID, seq}, room...)...),
		Exec(MailboxPushClaimSQL, seq, mailboxID, seq),
	)
}

// MailboxPushClaimLen is how many statements MailboxPushClaimOps returns.
func MailboxPushClaimLen(quiet bool) int {
	if quiet {
		return 3
	}
	return 4
}

// MailboxPushClaim is what that commit decided.
type MailboxPushClaim struct {
	// Claimed: this run moved the mark, so this run owns the deposit's push.
	Claimed bool
	// Push: the push goes (Claimed, and the mailbox's budget has room).
	Push bool
	// Audible: the push may make a sound on the APNs leg.
	Audible bool
}

// ReadMailboxPushClaim reads the answers of MailboxPushClaimOps' statements,
// in the commit's result starting at `first`. A quiet wake is never audible.
func ReadMailboxPushClaim(res DBTransactionResult, first int, quiet bool) MailboxPushClaim {
	if quiet {
		stamped := res.At(first+1).RowsAffected == 1
		claimed := res.At(first+2).RowsAffected == 1
		return MailboxPushClaim{Claimed: claimed, Push: claimed && stamped}
	}
	audible := res.At(first+1).RowsAffected == 1
	stamped := res.At(first+2).RowsAffected == 1
	claimed := res.At(first+3).RowsAffected == 1
	return MailboxPushClaim{Claimed: claimed, Push: claimed && stamped, Audible: audible}
}
