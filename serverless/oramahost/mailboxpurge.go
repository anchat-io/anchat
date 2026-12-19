package oramahost

// WHAT GOES WITH A DEVICE OR AN ACCOUNT.
//
// A mailbox is a device's, a door an account's (issued by one of its devices).
// A removed device's mailbox must not keep taking deposits nobody will ever
// pull, nor its doors stay open; a vanished account must leave nothing of the
// delivery plane behind but what tells its contacts that it vanished. These are
// the statements that remove it, for the writers that own those moments to put
// in their own commits: RevokePurgeOps (a device's removal) and account-vanish.
//
// A VANISHED ACCOUNT'S DOORS ARE CLOSED, NOT DELETED. A contact holds
// a door of the account and learns the vanish from it: its next door op is
// ACCOUNT_VANISHED with the signed statement (oh.AckAccountVanished), a fact
// apart from DOOR_CLOSED. So the doors are kept, closed (`revoked_min`) and
// marked (`vanished = 1`), until mailbox-prune removes them a day past their
// expiry like any door. A row of a door names its own account and nothing
// else: keeping it names no pair. Everything else of the delivery plane goes.
//
// In order, and the order is the point: a statement that finds its rows
// through a door or a mailbox runs while that door or mailbox still stands.

// MailboxDevicePurgeOps removes what the delivery plane holds of one device of
// an account: its mailbox (its doors' stored counts, deposits, position, the
// row), and the doors it
// issued with what hangs off them (the intro spends on them, their deposit
// budget stamps).
func MailboxDevicePurgeOps(userID, deviceID string) []DBOp {
	return []DBOp{
		// The doors' stored counts in it (mailboxrefund.go): no deposit is left to refund them.
		Exec(`DELETE FROM mailbox_door_stored WHERE mailbox_id IN
		        (SELECT mailbox_id FROM mailboxes WHERE user_id = ? AND device_id = ?)`, userID, deviceID),
		Exec(`DELETE FROM deposits WHERE mailbox_id IN
		        (SELECT mailbox_id FROM mailboxes WHERE user_id = ? AND device_id = ?)`, userID, deviceID),
		Exec(`DELETE FROM mailbox_seq WHERE mailbox_id IN
		        (SELECT mailbox_id FROM mailboxes WHERE user_id = ? AND device_id = ?)`, userID, deviceID),
		Exec(`DELETE FROM mailboxes WHERE user_id = ? AND device_id = ?`, userID, deviceID),
		Exec(`DELETE FROM intro_spent WHERE door_id IN
		        (SELECT door_id FROM mailbox_doors WHERE user_id = ? AND issued_by_device = ?)`, userID, deviceID),
		Exec(doorStampsPurgeSQL+`(SELECT door_id FROM mailbox_doors WHERE user_id = ? AND issued_by_device = ?)`,
			userID, deviceID),
		Exec(`DELETE FROM mailbox_doors WHERE user_id = ? AND issued_by_device = ?`, userID, deviceID),
	}
}

// doorStampsPurgeSQL deletes every budget stamp of the doors the subquery it
// is completed with selects: a deposit's (`dep:<door>`) and a read's
// (`dep:keys:<door>` and its siblings, DoorKeysBudgetKey). Every such key lies
// in the `dep:` prefix range (`;` follows `:`, so the read uses the lookups'
// index) and ends with the door's 32-hex id.
const doorStampsPurgeSQL = `DELETE FROM user_lookups
  WHERE caller_user_id >= 'dep:' AND caller_user_id < 'dep;'
    AND substr(caller_user_id, -32) IN `

// MailboxAccountPurgeOps removes what the delivery plane holds of a vanished
// account: every mailbox of it with its doors' stored counts, its deposits and its position row (the
// mailbox's relay counter, `relay_hour` / `relay_count`, is a column of that
// row and goes with it), the intro spends and deposit budget stamps of its
// doors (the `dep:` range), its issuance counts and its own budget stamps, its
// sealed records; it releases its DM files — and
// closes every door of it as vanished, kept until mailbox-prune's day
// past its expiry. NOT here, and gone within the hour all the same: its doors'
// ring and ring-end stamps (`ring:`, `ringm:`, `ringe:`, `ringem:`) and its
// mailboxes' ring push claims (`mailbox_rings`), which prune-ring-stamps
// deletes once they are an hour old. A door already closed by
// its owner keeps its closing minute and is marked too: whoever holds it is
// told the account vanished.
func MailboxAccountPurgeOps(userID string) []DBOp {
	return []DBOp{
		Exec(`DELETE FROM mailbox_door_stored WHERE mailbox_id IN (SELECT mailbox_id FROM mailboxes WHERE user_id = ?)`, userID),
		Exec(`DELETE FROM deposits WHERE mailbox_id IN (SELECT mailbox_id FROM mailboxes WHERE user_id = ?)`, userID),
		Exec(`DELETE FROM mailbox_seq WHERE mailbox_id IN (SELECT mailbox_id FROM mailboxes WHERE user_id = ?)`, userID),
		Exec(`DELETE FROM mailboxes WHERE user_id = ?`, userID),
		Exec(`DELETE FROM intro_spent WHERE door_id IN (SELECT door_id FROM mailbox_doors WHERE user_id = ?)`, userID),
		Exec(doorStampsPurgeSQL+`(SELECT door_id FROM mailbox_doors WHERE user_id = ?)`, userID),
		Exec(`UPDATE mailbox_doors SET revoked_min = COALESCE(revoked_min, ?), vanished = 1 WHERE user_id = ?`,
			NowMinute(), userID),
		Exec(`DELETE FROM intro_issued WHERE user_id = ?`, userID),
		Exec(`DELETE FROM user_lookups WHERE caller_user_id IN (?, ?, ?, ?, ?, ?, ?)`,
			DoorMintBudgetKey(userID), DoorIntroBudgetKey(userID), DoorQRBudgetKey(userID), DoorRevokeBudgetKey(userID),
			RecordPutBudgetKey(userID), DoorFlagsBudgetKey(userID), RingsOffBudgetKey(userID)),
		// The account's sealed records go; its DM files are released and
		// queued for erasure in the same commit, for storage-erase to delete
		// (erasures.go) — a delete is a storage call, never a commit's.
		Exec(`DELETE FROM account_records WHERE user_id = ?`, userID),
		Exec(`UPDATE file_claims SET released_min = COALESCE(released_min, ?) WHERE user_id = ?`, NowMinute(), userID),
		QueueReleasedClaimsOp(userID),
	}
}
