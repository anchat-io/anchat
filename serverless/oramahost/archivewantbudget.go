package oramahost

// THE ARCHIVE-WANT SIGNAL BUDGET.
//
// `archivekey.want` records a want and then signals it: the conversation's
// topic, the parent group's, the asker's own account topic and up to 20
// authors' — every listening device wakes and runs the wants read. The want
// itself is bounded (archivekey-want: a cap per device, a horizon); the signal
// was not, and one member looping a one-key call woke the whole group.
//
// What is charged is a SIGNAL, never the want: a call over the budget still
// records its want (it is what archivekey-wants and archivekey-wants-pending
// serve, so a holder still finds it) and is answered ok with `signal:
// "over_budget"`. Refusing the call would be wrong for the client that makes it:
// it asks from inside its archive reconcile, and a refused ask would end that
// reconcile before it answers other members' wants. Signals are charged only
// when the call has news (a want added, or a retry receipt), so an honest
// device re-asking for what is already waiting spends nothing.
//
// Generous for an honest device (a few chats opening unreadable history in an
// hour), a ceiling on a loop. Starting values, configuration, not protocol. The
// rows are the lookups' table and statement under a key of their own
// (userlookups.go).
const (
	// ArchiveWantSignalsPerHour: signalled wants an account may send in any rolling hour.
	ArchiveWantSignalsPerHour = 120
	archiveWantSignalsPerDay  = 600
)

func archiveWantSignalRowKey(userID string) string { return "archive-want:" + userID }

// ArchiveWantSignalRowKey is the caller_user_id the budget's rows carry, for
// the vanish that deletes them with the account.
func ArchiveWantSignalRowKey(userID string) string { return archiveWantSignalRowKey(userID) }

// archiveWantSignalSpendSQL is the lookups' spend (userLookupSpendSQL: both windows still have a
// slot, counted and recorded in one statement), recorded only where the call HAS NEWS: a retry
// receipt, or a want this call recorded (a row of the asking device in the conversation at the
// call's time). Arguments: the spend's, then receipt (1 or 0), conversation, device, the call's
// time.
const archiveWantSignalSpendSQL = userLookupSpendSQL + `
    AND (? = 1 OR EXISTS (SELECT 1 FROM archive_key_wants
                           WHERE conversation_id = ? AND requester_device_id = ? AND created_at = ?))`

// ArchiveWantSignalSpendOps charge one signal to the asker IN THE WANT'S COMMIT: the stamps past the day pruned, then the spend, only where the call has news. They
// go after the want rows, whose rows the spend reads, and before the holders' wakes
// (ArchiveWantWakeOps), which are owed only where the spend was recorded: the wakes and the
// charge are one commit, so neither is ever without the other. The spend's rows_affected is the
// answer: 1 spent, 0 over the budget or nothing new (ArchiveWantSignalSpent).
func ArchiveWantSignalSpendOps(userID string, nowMs int64, receipt bool, conversationID, deviceID string) []DBOp {
	key := archiveWantSignalRowKey(userID)
	news := 0
	if receipt {
		news = 1
	}
	return []DBOp{
		Exec(userLookupPruneSQL, key, nowMs-userLookupDayMs),
		Exec(archiveWantSignalSpendSQL, key, nowMs,
			key, nowMs-userLookupHourMs, ArchiveWantSignalsPerHour,
			key, nowMs-userLookupDayMs, archiveWantSignalsPerDay,
			news, conversationID, deviceID, nowMs),
	}
}

// ArchiveWantSignalSpent reads the spend of ArchiveWantSignalSpendOps, `first` being the index
// of its first statement in the commit.
func ArchiveWantSignalSpent(result DBTransactionResult, first int) bool {
	return result.At(first+1).RowsAffected > 0
}
