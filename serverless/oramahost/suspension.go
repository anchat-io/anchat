package oramahost

// AN ACCOUNT THE OPERATOR SUSPENDED (table of migration 0324).
//
// A suspension never deletes anything: the account keeps every row it holds,
// reads its chats, receives, leaves, removes its own devices and settles what
// it already paid for. What it may no longer do is reach new people or write to
// what the server can see of a group: one gate in the router (rpc-router
// `suspensionRefused`) refuses every op this file does not name open
// (OpOpenToSuspended), and a few are judged by their payload where the op is
// both (OpJudgedByPayloadWhenSuspended: `door.mint` by kind in the router,
// `participant.remove` by its target in the router, `intro.issue` by purpose
// in intro-issue).
//
// WHAT IT CANNOT STOP, said where it is decided:
//   - a private group: its log (`group-log-*`) carries no account, and its
//     tokens (`log.issue`) are open, since reading a private group needs them;
//   - deposits to existing contacts: a door carries no account;
//   - blind tokens already held (they spend until used up, about a day);
//   - call and TURN capabilities already held (24 hours).
//
// THE PREDICATE IS ONE (SuspensionHoldsSQL), over the alias `s` of
// account_suspensions, on the database's clock: the router's read, the
// payload judgements, directory-find's hiding (AccountNotSuspendedSQL) and the
// admin function's `find` all take it from here, and
// tests/specs/account-suspension.test.ts fails on a copy of its text anywhere
// else.

// SuspensionHoldsSQL: the suspension row `s` holds now. No argument.
const SuspensionHoldsSQL = `s.lifted_at IS NULL AND (s.until IS NULL OR s.until > (unixepoch('now') * 1000))`

// AccountNotSuspendedSQL: the account of the users row `u` holds no
// suspension. directory-find answers a suspended account's tag as a tag with no
// account: a condition in its read, no log line, no query more.
const AccountNotSuspendedSQL = `NOT EXISTS (SELECT 1 FROM account_suspensions s WHERE s.user_id = u.user_id AND ` + SuspensionHoldsSQL + `)`

// CallerSuspendedSQL reads whether a suspension holds for one account. Args:
// the account.
const CallerSuspendedSQL = `SELECT EXISTS (SELECT 1 FROM account_suspensions s
	WHERE s.user_id = ? AND ` + SuspensionHoldsSQL + `) AS holds`

// The refusal a suspended account is answered (never retryable: a lift is an
// event the device hears, account.reinstated, not something a retry finds).
const (
	CodeAccountSuspended    = "ACCOUNT_SUSPENDED"
	ReasonAccountSuspended  = "account_suspended"
	AccountSuspendedMessage = "this account is suspended"
)

// The account topic's events of a suspension (`user/<id>/account`).
const (
	EventAccountSuspended  = "account.suspended"
	EventAccountReinstated = "account.reinstated"
)

// ReportKinds are what a report is about, and the reasons a suspension is made
// for: one list, the client's (src/features/reports/reportKinds.ts) held equal
// by tests/specs/account-suspension.test.ts.
var ReportKinds = []string{"spam", "impersonation", "asks_for_words", "scam", "harassment", "illegal", "other"}

// IsReportKind: `k` is one of ReportKinds.
func IsReportKind(k string) bool {
	for _, x := range ReportKinds {
		if x == k {
			return true
		}
	}
	return false
}

// CallerSuspended reads whether a suspension holds for `userID`. ok=false when
// the read failed: never "not suspended".
func CallerSuspended(userID string) (holds bool, ok bool) {
	var rows []struct {
		Holds int `json:"holds"`
	}
	if err := DBQueryV2(CallerSuspendedSQL, []interface{}{userID}, &rows); err != nil || len(rows) != 1 {
		return false, false
	}
	return rows[0].Holds == 1, true
}

// AckUnlessNotSuspended answers a suspended caller ACCOUNT_SUSPENDED, a failed
// read STORAGE_ERROR (retryable), and reports true when the caller may go on.
// For the payload judgements a function makes itself (intro-issue).
func AckUnlessNotSuspended(userID string) bool {
	holds, ok := CallerSuspended(userID)
	if !ok {
		AckError("STORAGE_ERROR", "suspension lookup failed", true)
		return false
	}
	if holds {
		AckReason(CodeAccountSuspended, ReasonAccountSuspended, false, nil)
		return false
	}
	return true
}

// OpOpenToSuspended — the router ops a suspended account may still make, by the
// FUNCTION each op reaches (rpc-router opToHandlerName: dots become hyphens),
// so no spelling of an op is judged apart from the function it runs. Every
// other op is refused ACCOUNT_SUSPENDED, so a new op is refused until someone
// decides (the list is held by rpc-router's tests against every op the router
// reaches, and by tests/specs/account-suspension.test.ts against the client's
// mirror, SUSPENSION_OPEN_OPS). Grouped by why:
//
//   - session and device upkeep, its own devices added, recovered and removed;
//   - receiving: the mailbox, device mail, keys handed to it;
//   - reads: sync, history, snapshots, rosters, profiles, tiers, public groups;
//   - its own state and defence: settings, records (a mute, a pin, a person's
//     block), a group's block, door flags, calls off, its read cursors;
//   - wallet reads and money already paid settling (a new purchase is refused);
//   - leaving: a group (participant.remove of itself, judged by payload), a
//     Space, deleting what it owns (conversation.delete, message.delete: they
//     remove and add nothing), the vanish;
//   - calls to existing contacts (call-cap.mint) and presence;
//   - report.create: a suspended person can still report abuse against them.
func OpOpenToSuspended(op string) bool {
	switch op {
	// Session, devices, recovery.
	case "device-bind", "device-register", "device-rename", "device-approve", "device-deny",
		"device-revoke", "device-session-ended", "device-sessions-owed",
		"device-join-challenge", "device-join-list", "device-join-request", "device-join-reveal",
		"device-join-status",
		"roster-publish", "roster-fetch", "roster-chain",
		"recovery-start", "recovery-status", "recovery-cancel", "recovery-complete",
		"recovery-unlock", "recovery-unlock-ack", "recovery-vault-put", "recovery-vault-confirm",
		"recovery-vault-status",
		"keyring-publish", "keyring-fetch", "profile-escrow-fetch",
		"prekeys-publish", "prekeys-count", "prekeys-fetch",
		"mailbox-register", "mailbox-push-topic", "tier-cert-issue", "log-issue",
		"group-index-put":
		return true
	// Receiving.
	case "mailbox-pull", "mailbox-ack", "device-mail-fetch", "device-mail-ack", "device-mail-send",
		"archivekey-ack-shares", "archivekey-fetch-shares", "archivekey-want",
		"archivekey-links", "archivekey-wants", "archivekey-wants-pending",
		"attachment-reserve", "attachment-claim", "attachment-release", "attachment-fetch-caps":
		return true
	// Reads.
	case "sync-deltas", "messages-history", "conversation-membership-snapshot",
		"conversation-participants-snapshot", "conversation-sync-summary", "group-state-fetch",
		"profile-fetch", "user-tiers", "storage-usage", "fx-rate",
		"discovery-find-by-slug", "discovery-search-groups", "account-records-list",
		"blocks-reconcile":
		return true
	// Its own state and defence.
	case "user-settings-update", "account-record-put", "account-record-delete",
		"block-group", "block-group-remove", "door-presence-flags", "door-ring-flags",
		"door-revoke", "mailbox-rings-off", "receipt-cursor-update", "participant-seen-cursor",
		"conversation-privacy-exception-set", "storage-clear-attachments", "nft-reconcile":
		return true
	// Wallet and money already paid.
	case "rpc-solana", "rpc-evm", "store-claim", "store-refresh", "subscription-crypto-confirm":
		return true
	// Leaving, removing what it owns.
	case "conversation-delete", "message-delete", "message-delete-bulk", "join-request-reject",
		"space-leave", "space-end", "account-vanish", "account-vanish-status":
		return true
	// Calls to existing contacts, presence, reporting.
	case "call-cap-mint", "presence-set", "report-create":
		return true
	}
	return false
}

// OpJudgedByPayloadWhenSuspended — the ops that are open or refused by what
// they carry, not by their name:
//
//   - door.mint: kind `contact` open (its existing contacts' doors), `intro`
//     and `qr` refused (a door to someone new); the router judges it
//     (handleDoorMint);
//   - participant.remove: open when the target is the caller (leaving),
//     refused when it removes someone else; the router judges it;
//   - intro.issue: purpose `link` open (its own new device), `intro`, `lookup`
//     and `verify` refused; intro-issue judges it.
func OpJudgedByPayloadWhenSuspended(op string) bool {
	switch op {
	case "door-mint", "participant-remove", "intro-issue":
		return true
	}
	return false
}

// DoorKindOpenToSuspended: a door of this kind may be minted by a suspended account.
func DoorKindOpenToSuspended(kind string) bool { return kind == "contact" }

// TokenPurposeOpenToSuspended: tokens of this purpose may be issued to a
// suspended account.
func TokenPurposeOpenToSuspended(purpose string) bool { return purpose == TokenPurposeLink }

// AccountSuspensionStateSQL is the snapshot's read of one account's suspension
// (sync-backfill `account_suspension`): the row as its last event left it —
// its reason, until when, whether it was lifted, and the seq of that event on
// the account's topic, by which the device lays it. Args: the account.
const AccountSuspensionStateSQL = `SELECT reason, until, (lifted_at IS NOT NULL) AS lifted, seq
	FROM account_suspensions WHERE user_id = ?`
