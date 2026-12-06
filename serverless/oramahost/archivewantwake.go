package oramahost

import "fmt"

// A NEW WANT WAKES THE HOLDERS IT SIGNALS (option A).
//
// A want (`archive_key_wants`) is durable, but `archivekey-want` announced it only by an
// ephemeral frame to the sockets open at that instant. A holder whose app was not running
// learned of it at its next connect (`archivekey.wants-pending`, once per connection), so a
// device that joined an account — a recovery with no sibling, or any member's holders offline —
// waited for a public group's key until some holder's app happened to come to the front. Work
// that waits is written down: the want's commit now OWES each holder account it signals a
// silent wake, the way a fetch that leaves a prekey pool low owes its device one (prekeywake.go):
//
//   - a `fanout_owed` row in the want's commit, a publish to the push trigger topic
//     `archive:wanted` that `archive-want-push-handler` is subscribed to; claimed once, sent by
//     the want, by a later run or by fanout-sweep;
//   - the handler sends a SILENT wake by tag to every standing device of the holder account,
//     `{v, type, t}` and nothing else (type `archive_wants`): no conversation, no key, no asker;
//   - the device's background wake runs its wants-pending pass, which says where wants wait.
//
// ONE WAKE PER HOLDER ACCOUNT PER ArchiveWantRewakeMs. `archive_want_wake` (migration 0333) is
// the note of when the account was last woken, written in the same commit as the wake. A holder
// never woken is woken by a NEW want, under the asker's signal budget (the charge recorded in the
// same commit, archivewantbudget.go). One woken more than ArchiveWantRewakeMs ago is woken again
// by any ask of a want still standing — a re-ask included, charged or not — because a wake that
// was lost (a push that never arrived, a pass that died, iOS dropping it) must not leave the want
// with nobody to wake. The note is NOT cleared when the holder looks: clearing at the look let a
// pass that died after it leave a standing want that no re-ask could wake again (a re-ask is not
// news). The bound is the note: at most one wake per holder account per ArchiveWantRewakeMs,
// whatever the asker does.
//
// THE ASKER'S OWN ACCOUNT is woken only when another of its devices stands and named a push topic
// (PushStandingSQL): a recovering phone with no sibling has nobody of its own to wake.

// The asker's own account, when woken, is woken on every standing device, the asking one
// included, whose pass finds nothing of its own to answer (wants-pending leaves out the caller's
// device).

const (
	// ArchiveWantedTopic is the push-trigger topic archive-want-push-handler is subscribed to.
	// Nothing is appended to it and no seq is taken: no device reads it from an events log.
	ArchiveWantedTopic = "archive:wanted"
	// ArchiveWantedEvent is the trigger's type.
	ArchiveWantedEvent = "archive.wanted"
)

// ArchiveWantRewakeMs: how long a holder account's last wake stands before an ask of a want
// still standing wakes it again. 15 minutes: iOS rations background (content-available) pushes
// to a few an hour per app and throttles an app sent more, and the low-pool and badge wakes share
// that ration, so four an hour per holder at most keeps this wake from costing the others; a
// woken holder's pass takes at most 45 s (HEADLESS_WANTS_BUDGET_MS, the iPhone's 20 s), so a wake
// that worked has long answered before its note is stale; and a want left unanswered (the push
// lost, the pass dead) waits at most this long past the asker's next ask.
const ArchiveWantRewakeMs = int64(15 * 60 * 1000)

// archiveWantWakeBody holds where a holder's wake is due: the asking device has a want standing
// in the conversation, and either the holder was never woken and this call ADDED a want and
// recorded its charge, or the holder's last wake is older than ArchiveWantRewakeMs.
// Arguments: conversation, device, holder, conversation, device, the call's time, the asker's
// budget key, the call's time, holder, the call's time minus ArchiveWantRewakeMs.
const archiveWantWakeBody = `EXISTS (SELECT 1 FROM archive_key_wants
	 WHERE conversation_id = ? AND requester_device_id = ?)
	AND ((NOT EXISTS (SELECT 1 FROM archive_want_wake WHERE user_id = ?)
	      AND EXISTS (SELECT 1 FROM archive_key_wants
	                   WHERE conversation_id = ? AND requester_device_id = ? AND created_at = ?)
	      AND EXISTS (SELECT 1 FROM user_lookups WHERE caller_user_id = ? AND looked_up_at = ?))
	     OR EXISTS (SELECT 1 FROM archive_want_wake WHERE user_id = ? AND woken_at < ?))`

// archiveWantOwnSibling holds, for the asker's own account, where another of its devices stands
// and named a push topic: the wake would reach someone but the asker. Arguments: the asker, the
// asking device.
const archiveWantOwnSibling = `
	AND EXISTS (SELECT 1 FROM mailboxes m
	             WHERE m.user_id = ? AND m.device_id != ?
	               AND m.push_topic_id != '' AND m.push_provider != '' AND m.push_tag != ''
	               AND ` + PushStandingSQL + `)`

const archiveWantOweHead = `INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at, ` + owedCarryCols + `)
 SELECT ?, '', ?, 'publish', ?, ?, '{}', (unixepoch('now') * 1000), ` + owedCarry + `
  WHERE `

const archiveWantOweTail = `
 ON CONFLICT(change_key, part, topic) DO NOTHING`

// ArchiveWantOweSQL owes an author's wake: one `fanout_owed` row, a publish of `data` to the
// trigger topic. Arguments: change key, topic, event type, data, the change key twice more
// (owedCarry), then the condition's. A wake already owed under the key (a sweep that has not sent
// it yet) is left alone: it will be sent. ArchiveWantOweOwnSQL is the asker's own account's, with
// the sibling condition (its two arguments last).
const (
	ArchiveWantOweSQL    = archiveWantOweHead + archiveWantWakeBody + archiveWantOweTail
	ArchiveWantOweOwnSQL = archiveWantOweHead + archiveWantWakeBody + archiveWantOwnSibling + archiveWantOweTail
)

const archiveWantMarkHead = `INSERT INTO archive_want_wake (user_id, woken_at)
 SELECT ?, ?
  WHERE `

const archiveWantMarkTail = `
 ON CONFLICT(user_id) DO UPDATE SET woken_at = excluded.woken_at`

// ArchiveWantMarkSQL notes when the holder was woken, where a wake was due: an upsert, so a
// re-wake moves the note on. Arguments: holder, the call's time, then the condition's (and the
// sibling's, for ArchiveWantMarkOwnSQL).
const (
	ArchiveWantMarkSQL    = archiveWantMarkHead + archiveWantWakeBody + archiveWantMarkTail
	ArchiveWantMarkOwnSQL = archiveWantMarkHead + archiveWantWakeBody + archiveWantOwnSibling + archiveWantMarkTail
)

// ArchiveWantChangeKey names the change a holder's wake is owed under: one key a holder
// account, so the wake is one.
func ArchiveWantChangeKey(holderUserID string) string { return "archive-want-wake:" + holderUserID }

// ArchiveWant is the call a wake is owed for.
type ArchiveWant struct {
	ConversationID string
	DeviceID       string
	Caller         string
	NowMs          int64
}

// ArchiveWantWakeOps are the statements the want's commit adds, AFTER its want rows and its
// signal charge (ArchiveWantSignalSpendOps), to owe each holder its wake: per holder the owed row
// and then the note, because the owed row's condition reads the note before it is moved.
// Holders are given once each; ArchiveWantOwed reads the answers.
func ArchiveWantWakeOps(w ArchiveWant, holders []string) []DBOp {
	ops := make([]DBOp, 0, 2*len(holders))
	budgetKey := archiveWantSignalRowKey(w.Caller)
	for _, holder := range holders {
		cond := []interface{}{w.ConversationID, w.DeviceID, holder,
			w.ConversationID, w.DeviceID, w.NowMs, budgetKey, w.NowMs,
			holder, w.NowMs - ArchiveWantRewakeMs}
		oweSQL, markSQL := ArchiveWantOweSQL, ArchiveWantMarkSQL
		if holder == w.Caller {
			oweSQL, markSQL = ArchiveWantOweOwnSQL, ArchiveWantMarkOwnSQL
			cond = append(cond, w.Caller, w.DeviceID)
		}
		// The shape every trigger handler reads (OwePushTrigger's), without a seq of its own:
		// the holder alone, the account the wake goes to. Never pushed as it is.
		trigger := WrapEvent(ArchiveWantedTopic, map[string]interface{}{
			"topic": ArchiveWantedTopic,
			"seq":   0,
			"type":  ArchiveWantedEvent,
			"ids":   map[string]string{"user_id": holder},
		})
		key := ArchiveWantChangeKey(holder)
		owe := append([]interface{}{key, ArchiveWantedTopic, ArchiveWantedEvent, string(trigger), key, key}, cond...)
		mark := append([]interface{}{holder, w.NowMs}, cond...)
		ops = append(ops, Exec(oweSQL, owe...), Exec(markSQL, mark...))
	}
	return ops
}

// ArchiveWantOwed names the holders whose wake the commit owed: `first` is the index of the
// first statement of ArchiveWantWakeOps in the commit.
func ArchiveWantOwed(result DBTransactionResult, first int, holders []string) []string {
	owed := make([]string, 0, len(holders))
	for i, holder := range holders {
		if result.At(first+2*i).RowsAffected > 0 {
			owed = append(owed, holder)
		}
	}
	return owed
}

// SendArchiveWantWakes sends the wakes a commit owed. A failure is said and never returned: the
// want is recorded, and what was not sent stays owed for fanout-sweep. Counts only: this runs in
// the asker's invocation, and a holder's id beside it would name who asked whom.
func SendArchiveWantWakes(holders []string) {
	sent, failed := 0, 0
	for _, holder := range holders {
		if err := DrainOwed(ArchiveWantChangeKey(holder)); err != nil {
			failed++
			continue
		}
		sent++
	}
	if failed > 0 {
		LogError(fmt.Sprintf("archivekey-want: step:wakes_not_sent count=%d; they stay owed for fanout-sweep", failed))
	}
	if sent > 0 {
		LogInfo(fmt.Sprintf("archivekey-want: wakes_sent count=%d", sent))
	}
}
