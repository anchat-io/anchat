// subscription-expiry-reminders — daily cron. For each user's EFFECTIVE
// (latest-expiry) subscription approaching or just past expiry, sends ONE
// reminder push per threshold (D-7 / D-3 / D-1 / expired), deduped by an
// idempotency ledger keyed on (subscription_id, slot).
//
// It also announces, once per row, the moment a subscription row STOPS granting, and the moment a PREMIUM or VIP test tier (tier_overrides, the
// development namespace only) ends by time: nothing writes at either moment, so
// the accounts related to the owner, who cached its tier for five minutes, would
// keep drawing the old badge until they restart. See announceEnded.
//
// Server-side single source: a reminder fires exactly once, on all the user's
// devices, and NEVER re-fires on a client re-import / backfill (unlike the old
// client-scheduled local reminders, which each device re-armed on login). See
package main

import (
	"encoding/json"
	"strconv"

	oh "anchat/serverless/oramahost"
)

// endedSubjectsPerRun bounds the accounts one run announces; the rest are the
// next run's (the answer says so). subjectsPerCommit keeps a commit's statements
// (one owed copy each, the two marks, the four that append them) under Orama's 100.
const (
	endedSubjectsPerRun = 1000
	subjectsPerCommit   = 40
)

func main() {

	var rows []struct {
		SubscriptionID string  `json:"subscription_id"`
		UserID         string  `json:"user_id"`
		Tier           string  `json:"tier"`
		DaysLeft       float64 `json:"days_left"`
		Preferences    string  `json:"preferences"`
	}
	// The user's EFFECTIVE coverage row = their subscription with the LATEST
	// expiry (NOT EXISTS a later one for the same user). Reminders track when that
	// coverage actually ends. A renewal creates a new row with a later expiry →
	// new subscription_id → fresh reminder slots, and the old row is no longer the
	// max so it stops generating reminders. Window: within 7 days of expiry, up to
	// ~2 days past (to catch the expired push even if a daily run was missed).
	// An ADMIN row is a grant, not a purchase: nothing to renew, so it is never
	// reminded — but it is still coverage, so a row it outlasts is not reminded
	// either. (A test tier is no row here: tier_overrides, never reminded.) A store
	// line that renews by itself (auto_renew = 1) is the store's to renew and is
	// never reminded; nor is one refunded or revoked. A store line
	// whose renewal failed is told by its own push (payment_issue, storeline.go).
	// The account's preferences come with each row (one read for the batch): an
	// NFT grant is coverage too (see nftCovers).
	oh.DBQueryInto(
		`SELECT s.subscription_id, s.user_id, s.tier,
		        julianday(s.expires_at) - julianday('now') AS days_left,
		        COALESCE(u.preferences, '') AS preferences
		 FROM subscriptions s
		 LEFT JOIN users u ON u.user_id = s.user_id
		 WHERE s.expires_at IS NOT NULL
		   AND s.source <> 'ADMIN'
		   AND NOT (s.source IN ('APPLE', 'GOOGLE') AND s.auto_renew = 1)
		   AND s.state <> 'REVOKED'
		   AND julianday(s.expires_at) - julianday('now') <= 7
		   AND julianday(s.expires_at) - julianday('now') > -2
		   AND NOT EXISTS (
		     SELECT 1 FROM subscriptions s2
		     WHERE s2.user_id = s.user_id AND s2.expires_at > s.expires_at
		   )`,
		nil, &rows,
	)

	sent, deduped, nftCovered := 0, 0, 0
	nowMs := oh.NowMillis()
	for _, r := range rows {
		slot := reminderSlot(r.DaysLeft)
		if slot == "" {
			continue
		}
		if nftCovers(r.Preferences, r.Tier, nowMs) {
			nftCovered++
			continue
		}
		won, err := claimReminder(r.SubscriptionID, slot)
		if err != nil {
			oh.LogError("subscription-expiry-reminders: claim error sub=" + r.SubscriptionID +
				" slot=" + slot + " err=" + err.Error())
			continue
		}
		if !won {
			deduped++
			continue
		}
		sendReminderPush(r.UserID, r.Tier, slot)
		sent++
	}

	announced, more, err := announceEnded()
	if err != nil {
		oh.AckDBError("announcing the subscriptions that ended", err)
		return
	}

	oh.AckOk(map[string]interface{}{
		"candidates":      len(rows),
		"sent":            sent,
		"deduped":         deduped,
		"nft_covered":     nftCovered,
		"ended_announced": announced,
		"ended_more":      more,
	})
}

// announceEnded tells the accounts related to each owner of a subscription row
// that stopped granting a tier, or of a test tier that ended by time, that its
// tier moved (`user.tier_changed`, oramahost/tierchanged.go), and marks the rows
// (`subscriptions.end_announced_at`, migration 0186;
// `tier_overrides.ended_announced_until`, migration 0311) in the SAME commit as
// the owed copies, so an end is announced once and a crash after the commit still
// delivers through fanout-sweep.
//
// A row has stopped granting exactly where the active-row predicate of every tier
// read is false for it (oh.SubscriptionEndedSQL): its access_until has passed —
// a crypto line's 7 days after its expiry, a store line's when the store said. A
// test tier has ended where oh.TierOverrideHoldsSQL stopped holding by time
// (oh.TierOverrideEndedUnannouncedSQL); a switch or a clear announces itself. One
// announcement per ACCOUNT, not per row, and whenever any of its rows ended — the
// receiver drops what it cached and asks again, so whether another row still
// grants the same tier is the answer's to give. More accounts than a run
// announces (`more`) are the next run's: nothing is dropped.
func announceEnded() (announced int, more bool, err error) {
	var subjects []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(
		`SELECT user_id FROM (
		   SELECT s.user_id AS user_id FROM subscriptions s
		    WHERE s.end_announced_at IS NULL
		      AND `+oh.SubscriptionEndedSQL+`
		   UNION
		   SELECT user_id FROM tier_overrides
		    WHERE `+oh.TierOverrideEndedUnannouncedSQL+`)
		 ORDER BY user_id LIMIT ?`,
		[]interface{}{endedSubjectsPerRun + 1}, &subjects,
	); err != nil {
		return 0, false, err
	}
	if len(subjects) > endedSubjectsPerRun {
		more = true
		subjects = subjects[:endedSubjectsPerRun]
	}
	runKey := strconv.FormatInt(oh.NowMillis(), 10)
	for start := 0; start < len(subjects); start += subjectsPerCommit {
		end := start + subjectsPerCommit
		if end > len(subjects) {
			end = len(subjects)
		}
		ids := make([]string, 0, end-start)
		for _, u := range subjects[start:end] {
			ids = append(ids, u.UserID)
		}
		list, mErr := json.Marshal(ids)
		if mErr != nil {
			return announced, more, mErr
		}
		changeKey := "tier.expired:" + runKey + ":" + strconv.Itoa(start/subjectsPerCommit)
		ops := []oh.DBOp{oh.Exec(
			`UPDATE subscriptions SET end_announced_at = ?
			 WHERE end_announced_at IS NULL
			   AND user_id IN (SELECT value FROM json_each(?))
			   AND `+oh.SubscriptionEndedSQL,
			oh.NowIso(), string(list),
		), oh.Exec(
			`UPDATE tier_overrides SET ended_announced_until = until
			 WHERE user_id IN (SELECT value FROM json_each(?))
			   AND `+oh.TierOverrideEndedUnannouncedSQL,
			string(list),
		)}
		ops = append(ops, oh.TierChangedOps(changeKey, ids...)...)
		if _, err := oh.DBTransaction(ops); err != nil {
			return announced, more, err
		}
		announced += len(ids)
		// Durable now; a wake that cannot be sent here is the sweep's.
		if dErr := oh.DeliverOwedInline(changeKey); dErr != nil {
			oh.LogError("subscription-expiry-reminders: tier announcements left to the sweep: " + dErr.Error())
		}
	}
	return announced, more, nil
}

// nftCovers reports whether the account's NFT grant keeps it at `tier` or
// higher at `nowMs`, by the rule every tier read applies (oh.NftTierAt: the
// grant counts only while its chain read is fresh). The account's tier is the
// highest of its granting lines and its NFT, so a line ending under such a
// grant changes nothing and is not reminded; a line above the NFT's tier still
// takes that tier away and is.
func nftCovers(preferences, tier string, nowMs int64) bool {
	nft := oh.NftTierAt(preferences, nowMs)
	return nft != "" && oh.TierRank(nft) >= oh.TierRank(tier)
}

// reminderSlot picks the SINGLE most-relevant slot for a coverage row with
// `daysLeft` remaining. Empty slot = nothing due. Only one slot fires per run so
// a subscription created inside the window can't emit several reminders at once;
// the ledger then keeps each slot to a single send. The slot is the ledger's
// key and, for "expired", the event: the other slots all wake as "expiring" and
// the device words the days left from the subscription row.
func reminderSlot(daysLeft float64) string {
	switch {
	case daysLeft <= 0:
		return "expired"
	case daysLeft <= 1:
		return "minus-1"
	case daysLeft <= 3:
		return "minus-3"
	case daysLeft <= 7:
		return "minus-7"
	}
	return ""
}

// claimReminder atomically reserves (subscription_id, slot) so each reminder
// fires exactly once. Returns true if WE won the claim (rows_affected == 1).
func claimReminder(subID, slot string) (bool, error) {
	rows, err := oh.DBExecuteV2(
		`INSERT INTO subscription_reminder_log (subscription_id, slot, sent_at)
		 VALUES (?, ?, ?) ON CONFLICT(subscription_id, slot) DO NOTHING`,
		[]interface{}{subID, slot, oh.NowMillis()},
	)
	if err != nil {
		return false, err
	}
	return rows == 1, nil
}

// sendReminderPush wakes every standing device of the user, each on its own
// push topic with its tag and no account, with the content-free
// subscription wake (oramahost.Wake): the event, the tier, no text and no date.
// Best effort: a failure is logged, and the slot stays claimed (a reminder is
// not worth a second ring).
func sendReminderPush(userID, tier, slot string) {
	event := oh.SubscriptionExpiring
	if slot == "expired" {
		event = oh.SubscriptionExpired
	}
	if _, err := oh.SendAccountWake("subscription-expiry-reminders", userID, "",
		oh.Wake{Type: oh.WakeSubscription, SubscriptionEvent: event, Tier: tier},
		oh.WakeOpts{}); err != nil {
		oh.LogError("subscription-expiry-reminders: wake not sent: " + err.Error())
	}
}
