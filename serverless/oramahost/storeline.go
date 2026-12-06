package oramahost

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
)

// WRITING A STORE LINE: ONE COMMIT, NEWEST ANSWER WINS.
//
// Every path that learns a store subscription's state — a claim (store.claim),
// a refresh (store.refresh), the cron (store-sync) — writes it through
// CommitStoreLine, and nothing else writes an APPLE or GOOGLE line:
//
//   - one commit holds the line, the binding reference it consumed, the line it
//     replaced (a Google plan change), the `subscription.updated` event of each
//     on the owner's account topic, and the `user.tier_changed` announcement
//     when what the line grants moved;
//   - a line holds the time of the authority answer it was written from
//     (last_verified_at), and a write lands only with a LATER one: two pulls
//     racing, the older committing last, cannot undo the newer;
//   - what the events carry is the row as the commit wrote it
//     (SubscriptionEventJSON), never a store id, a reference or a token;
//   - a pull that changed nothing a device sees records the verification and
//     sends nothing.
//
// BINDING. A line belongs to one account for its life: the one that
// holds it already; else, for a Google plan change, the one that held the line
// it replaces; else the account that minted the reference the purchase carries
// (Apple appAccountToken, Google obfuscatedExternalAccountId); else — a
// purchase with no reference, or one the server never minted or has pruned — the
// account that claims it, from a device signed in to the buyer's store account.
// A line bound to another account is refused (STORE_PURCHASE_OTHER_ACCOUNT); it
// is released only when that account vanishes (account-vanish deletes it).

// StoredLine is what the server holds of a store line.
type StoredLine struct {
	SubscriptionID   string  `json:"subscription_id"`
	UserID           string  `json:"user_id"`
	Tier             string  `json:"tier"`
	State            string  `json:"state"`
	StartsAt         string  `json:"starts_at"`
	ExpiresAt        *string `json:"expires_at"`
	AccessUntil      *string `json:"access_until"`
	AutoRenew        *int    `json:"auto_renew"`
	RevokedAt        *string `json:"revoked_at"`
	RevokeReason     *string `json:"revoke_reason"`
	StoreProductID   *string `json:"store_product_id"`
	StorePeriod      *string `json:"store_period"`
	StoreEnvironment *string `json:"store_environment"`
	StoreOffer       *string `json:"store_offer"`
	PendingProductID *string `json:"pending_product_id"`
	PendingTier      *string `json:"pending_tier"`
	LastVerifiedAt   *int64  `json:"last_verified_at"`
	NotifiedState    *string `json:"notified_state"`
	Grants           int     `json:"granting"`
}

const storedLineSQL = `SELECT subscription_id, user_id, tier, state, starts_at, expires_at, access_until,
	        auto_renew, revoked_at, revoke_reason, store_product_id, store_period, store_environment,
	        store_offer, pending_product_id, pending_tier, last_verified_at, notified_state,
	        ` + SubscriptionGrantsSQL + ` AS granting
	   FROM subscriptions WHERE source = ? AND store_id = ?`

// ReadStoredLine reads the line held for a store id: nil when none. ok=false
// when the read failed.
func ReadStoredLine(source, storeID string) (line *StoredLine, ok bool) {
	var rows []StoredLine
	if err := DBQueryV2(storedLineSQL, []interface{}{source, storeID}, &rows); err != nil {
		// Named: a failed read answered STORAGE_ERROR and said nothing else
		// (a sandbox claim refused with no cause in any log).
		LogError("store line " + RedactID(storeID) + ": read failed: " + err.Error())
		return nil, false
	}
	if len(rows) == 1 {
		return &rows[0], true
	}
	return nil, true
}

// IntentOwner is the account that minted the binding reference `ref` for
// `store`: "" when no such reference exists. ok=false when the read failed.
func IntentOwner(store, ref string) (owner string, ok bool) {
	if ref == "" {
		return "", true
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := DBQueryV2(`SELECT user_id FROM store_purchase_intents WHERE ref = ? AND store = ?`,
		[]interface{}{ref, store}, &rows); err != nil {
		LogError("store intent: read failed: " + err.Error())
		return "", false
	}
	if len(rows) == 1 {
		return rows[0].UserID, true
	}
	return "", true
}

// Binding outcomes.
const (
	BoundRefreshed = "refreshed" // the line was the account's already
	BoundNew       = "bound"     // the line is bound to the account now
)

// ErrStoreOtherAccount: the purchase is another account's.
var ErrStoreOtherAccount = errors.New("the purchase belongs to another account")

// ErrStoreUnbound: the cron found a purchase no account has claimed and whose
// reference names none — it waits for its claim.
var ErrStoreUnbound = errors.New("no account to bind the purchase to")

// DecideBinding is the binding rule as a pure function. `caller` is "" for the cron.
// `held` is the account holding the line, `linkedHeld` the account holding the
// line it replaces, `minted` the account that minted its reference ("" each
// for none).
func DecideBinding(caller, held, linkedHeld, minted string) (owner, outcome string, err error) {
	for _, bound := range []string{held, linkedHeld, minted} {
		if bound == "" {
			continue
		}
		if caller != "" && caller != bound {
			return "", "", ErrStoreOtherAccount
		}
		if bound == held {
			return bound, BoundRefreshed, nil
		}
		return bound, BoundNew, nil
	}
	if caller == "" {
		return "", "", ErrStoreUnbound
	}
	return caller, BoundNew, nil
}

// noticeStates: the store states the owner is pushed about, once each time the
// line enters one.
func noticeEvent(state string) string {
	switch state {
	case StateGrace, StateBillingRetry, StateOnHold:
		return SubscriptionPaymentIssue
	case StateRevoked:
		return SubscriptionExpired
	}
	return ""
}

// lineRow is a line as the columns hold it.
type lineRow struct {
	expiresAt, accessUntil, revokedAt string
	autoRenew                         int
	revokeReason, offer, pendingProd  interface{}
	pendingTier, linked               interface{}
}

func nullable(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

func rowOf(l StoreLine) lineRow {
	r := lineRow{
		expiresAt: SQLiteTime(l.ExpiresAt), accessUntil: SQLiteTime(l.AccessUntil),
		revokeReason: nullable(l.RevokeReason), offer: nullable(l.Offer),
		pendingProd: nullable(l.PendingProductID), pendingTier: nullable(l.PendingTier),
		linked: nullable(l.LinkedStoreID),
	}
	if l.RevokedAt > 0 {
		r.revokedAt = SQLiteTime(l.RevokedAt)
	}
	if l.AutoRenew {
		r.autoRenew = 1
	}
	return r
}

func strOr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func anyStr(v interface{}) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// lineChanged reports whether `l` differs from what is held in anything a
// device sees.
func lineChanged(prev *StoredLine, l StoreLine, owner string) bool {
	if prev == nil {
		return true
	}
	r := rowOf(l)
	auto := -1
	if prev.AutoRenew != nil {
		auto = *prev.AutoRenew
	}
	return prev.UserID != owner || prev.Tier != l.Tier || prev.State != l.State ||
		strOr(prev.ExpiresAt) != r.expiresAt || strOr(prev.AccessUntil) != r.accessUntil ||
		auto != r.autoRenew || strOr(prev.RevokedAt) != r.revokedAt ||
		strOr(prev.RevokeReason) != anyStr(r.revokeReason) ||
		strOr(prev.StoreProductID) != l.ProductID || strOr(prev.StorePeriod) != l.Period ||
		strOr(prev.StoreEnvironment) != l.Environment || strOr(prev.StoreOffer) != anyStr(r.offer) ||
		strOr(prev.PendingProductID) != anyStr(r.pendingProd) || strOr(prev.PendingTier) != anyStr(r.pendingTier)
}

// StoreLineEvent is the event every store line change is.
const StoreLineEvent = "subscription.updated"

// upsertStoreLineSQL writes a line; an existing one only from a later answer
// and only for its own account.
const upsertStoreLineSQL = `INSERT INTO subscriptions
	    (subscription_id, user_id, tier, source, starts_at, expires_at, access_until, auto_renew, state,
	     revoked_at, revoke_reason, store_id, store_product_id, store_period, store_environment,
	     store_offer, pending_product_id, pending_tier, linked_store_id, last_verified_at,
	     notified_state, created_at, updated_at, end_announced_at)
	 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
	         CASE WHEN ? > datetime('now') THEN NULL ELSE ? END)
	 ON CONFLICT(subscription_id) DO UPDATE SET
	     tier = excluded.tier, expires_at = excluded.expires_at, access_until = excluded.access_until,
	     auto_renew = excluded.auto_renew, state = excluded.state, revoked_at = excluded.revoked_at,
	     revoke_reason = excluded.revoke_reason, store_product_id = excluded.store_product_id,
	     store_period = excluded.store_period, store_environment = excluded.store_environment,
	     store_offer = excluded.store_offer, pending_product_id = excluded.pending_product_id,
	     pending_tier = excluded.pending_tier,
	     linked_store_id = COALESCE(excluded.linked_store_id, subscriptions.linked_store_id),
	     last_verified_at = excluded.last_verified_at, notified_state = excluded.notified_state,
	     updated_at = excluded.updated_at,
	     end_announced_at = CASE WHEN excluded.access_until > datetime('now') THEN NULL
	                             ELSE COALESCE(subscriptions.end_announced_at, excluded.end_announced_at) END
	 WHERE subscriptions.user_id = excluded.user_id
	   AND (subscriptions.last_verified_at IS NULL OR subscriptions.last_verified_at < excluded.last_verified_at)`

// verifiedOnlySQL records a pull that changed nothing a device sees.
const verifiedOnlySQL = `UPDATE subscriptions SET last_verified_at = ?
	 WHERE subscription_id = ? AND user_id = ? AND (last_verified_at IS NULL OR last_verified_at < ?)`

// closeReplacedSQL ends the Google line a plan change replaced (its
// linkedPurchaseToken): access ends now, it renews no more, from this answer on.
const closeReplacedSQL = `UPDATE subscriptions
	    SET access_until = CASE WHEN access_until IS NULL OR access_until > ? THEN ? ELSE access_until END,
	        state = 'EXPIRED', auto_renew = 0, pending_product_id = NULL, pending_tier = NULL,
	        last_verified_at = ?, updated_at = ?,
	        end_announced_at = COALESCE(end_announced_at, ?)
	  WHERE source = 'GOOGLE' AND store_id = ? AND user_id = ?
	    AND (last_verified_at IS NULL OR last_verified_at < ?)`

// consumeIntentSQL marks the reference the purchase carried as used, by the
// store id's hash.
const consumeIntentSQL = `UPDATE store_purchase_intents SET consumed_store_hash = ?
	  WHERE ref = ? AND user_id = ? AND consumed_store_hash IS NULL`

// lineEventFrom selects a line the commit wrote (at this answer's time) for its
// event; args: the subscription id, the answer's time.
const lineEventFrom = `FROM subscriptions s WHERE s.subscription_id = ? AND s.last_verified_at = ?`

const lineEventTopic = `'user/' || s.user_id || '/account'`

const lineEventIDs = `json_object('subscription_id', s.subscription_id, 'user_id', s.user_id, 'tier', s.tier, 'source', s.source)`

// lineWrittenSQL holds when the commit wrote the line at this answer's time.
const lineWrittenSQL = `EXISTS (SELECT 1 FROM subscriptions WHERE subscription_id = ? AND last_verified_at = ?)`

// StoreCommit is the outcome of a line's commit.
type StoreCommit struct {
	SubscriptionID string
	Owner          string
	Outcome        string
	// Applied: this answer is the one the line now holds (false: a later one
	// landed first, which said everything this one would).
	Applied bool
	Changed bool
	// Notice is the push the owner is owed now ("" for none).
	Notice string
}

// StoreLineOps builds the commit of `l` for `owner` (see the top of this file).
// `prev` is the line as read before, `linkedPrev` the line it replaces (nil for
// none), `ref` the reference to consume ("" for none). It returns the ops,
// the change key, and the index of the read-back query.
func StoreLineOps(owner string, l StoreLine, prev, linkedPrev *StoredLine, ref string) (ops []DBOp, changeKey string, readAt int, changed bool, notice string) {
	subID := l.SubscriptionID()
	t := l.VerifiedAt
	changeKey = "store:" + subID + ":" + strconv.FormatInt(t, 10)
	nowIso := NowIso()
	changed = lineChanged(prev, l, owner) || linkedPrev != nil
	if !changed {
		ops = append(ops, Exec(verifiedOnlySQL, t, subID, owner, t))
	} else {
		r := rowOf(l)
		notice = noticeEvent(l.State)
		var notified interface{}
		if notice != "" {
			notified = l.State
			if prev != nil && strOr(prev.NotifiedState) == l.State {
				notice = ""
			}
		}
		var revokedAt interface{}
		if r.revokedAt != "" {
			revokedAt = r.revokedAt
		}
		ops = append(ops, Exec(upsertStoreLineSQL,
			subID, owner, l.Tier, l.Source, SQLiteTime(l.StartsAt), r.expiresAt, r.accessUntil, r.autoRenew,
			l.State, revokedAt, r.revokeReason, l.StoreID, l.ProductID, l.Period, l.Environment, r.offer,
			r.pendingProd, r.pendingTier, r.linked, t, notified, nowIso, nowIso, r.accessUntil, nowIso))
		if linkedPrev != nil {
			nowSQL := SQLiteTime(t)
			ops = append(ops, Exec(closeReplacedSQL, nowSQL, nowSQL, t, nowIso, nowIso, l.LinkedStoreID, owner, t))
		}
		ops = append(ops, oweRowsOps(changeKey, "", Copy{Kind: CopyEvent, EventType: StoreLineEvent, Part: subID},
			RowData{Topic: lineEventTopic, JSON: SubscriptionEventJSON, IDs: lineEventIDs, From: lineEventFrom,
				Args: []interface{}{subID, t}}, Always())...)
		if linkedPrev != nil {
			ops = append(ops, oweRowsOps(changeKey, "", Copy{Kind: CopyEvent, EventType: StoreLineEvent, Part: linkedPrev.SubscriptionID},
				RowData{Topic: lineEventTopic, JSON: SubscriptionEventJSON, IDs: lineEventIDs, From: lineEventFrom,
					Args: []interface{}{linkedPrev.SubscriptionID, t}}, Always())...)
		}
		if grantMoved(prev, l) || linkedPrev != nil {
			c := TierChangedCopy(owner)
			feeds := TierChangedFeeds(owner)
			data, _ := json.Marshal(c.Data)
			ops = append(ops, owedInsertOp(changeKey, c, string(data), "", feeds.SQL, feeds.Args,
				Cond{lineWrittenSQL, []interface{}{subID, t}}))
		}
		ops = append(ops, AppendOwedEventsOps(changeKey)...)
	}
	if ref != "" {
		ops = append(ops, Exec(consumeIntentSQL, RedactIDLong(l.StoreID), ref, owner))
	}
	readAt = len(ops)
	ops = append(ops, Query(`SELECT last_verified_at FROM subscriptions WHERE subscription_id = ?`, subID))
	return ops, changeKey, readAt, changed, notice
}

// grantMoved: the line starts or stops granting, or grants another tier.
func grantMoved(prev *StoredLine, l StoreLine) bool {
	now := NowMillis()
	if prev == nil {
		return l.Grants(now)
	}
	return (prev.Grants == 1) != l.Grants(now) || (l.Grants(now) && prev.Tier != l.Tier)
}

// CommitStoreLine binds, writes and announces one line the authority described
// (`caller` "" for the cron). After the commit: what it owes is sent (the rest
// is fanout-sweep's), the owner's push when a notice is owed, and a Google
// purchase not yet acknowledged is acknowledged (`g` nil for Apple).
func CommitStoreLine(caller string, l StoreLine, g *GoogleConfig) (StoreCommit, error) {
	prev, ok := ReadStoredLine(l.Source, l.StoreID)
	if !ok {
		return StoreCommit{}, errStoreRead
	}
	var linkedPrev *StoredLine
	linkedHeld := ""
	if l.LinkedStoreID != "" {
		lp, ok := ReadStoredLine(SourceGoogle, l.LinkedStoreID)
		if !ok {
			return StoreCommit{}, errStoreRead
		}
		if lp != nil {
			linkedHeld = lp.UserID
			// Closed once: a line it already ended needs no second end.
			if lp.Grants == 1 {
				linkedPrev = lp
			}
		}
	}
	minted, ok := IntentOwner(l.Store, l.AccountToken)
	if !ok {
		return StoreCommit{}, errStoreRead
	}
	held := ""
	if prev != nil {
		held = prev.UserID
	}
	owner, outcome, err := DecideBinding(caller, held, linkedHeld, minted)
	if err != nil {
		return StoreCommit{}, err
	}
	ref := ""
	if minted == owner {
		ref = l.AccountToken
	}
	ops, changeKey, readAt, changed, notice := StoreLineOps(owner, l, prev, linkedPrev, ref)
	res, err := DBTransaction(ops)
	if err != nil {
		return StoreCommit{}, err
	}
	out := StoreCommit{SubscriptionID: l.SubscriptionID(), Owner: owner, Outcome: outcome, Changed: changed}
	if rows := res.At(readAt).Rows; len(rows) == 1 {
		if v, isNum := rows[0]["last_verified_at"].(float64); isNum && int64(v) == l.VerifiedAt {
			out.Applied = true
		}
	}
	if !out.Applied {
		// A later answer landed first: it holds what this one would have
		// said, or newer. Nothing of this one is owed.
		return out, nil
	}
	if changed {
		if err := DeliverOwedInline(changeKey); err != nil {
			LogError("store line " + RedactID(l.StoreID) + ": what it owes is left to the sweep: " + err.Error())
		}
	}
	if notice != "" {
		out.Notice = notice
		sendStoreNotice(owner, l.Tier, notice)
	}
	if l.NeedsAck && g != nil && l.Grants(NowMillis()) {
		if err := GoogleAcknowledge(*g, l.ProductID, l.StoreID); err != nil {
			// The line is written; store-sync acknowledges it on its next pass
			// (it re-reads every unacknowledged line within the three days).
			LogError("store line " + RedactID(l.StoreID) + ": not acknowledged yet: " + err.Error())
		}
	}
	return out, nil
}

var errStoreRead = errors.New("could not read the store line")

// errStoreSecrets: a store secret that is set and is not what it must be.
var errStoreSecrets = errors.New("store secrets unreadable")

// IsStoreSideError reports whether err is the store's side of a call — an
// answer refused or missing, one that could not be read, our credentials for it
// unreadable or misshapen — rather than our own database's. A run that reports
// several failures names its code by it (store-sync).
func IsStoreSideError(err error) bool {
	if _, ok := err.(*StoreCallError); ok {
		return true
	}
	return errors.Is(err, ErrStoreMalformed) || errors.Is(err, errStoreKey) || errors.Is(err, errStoreSecrets)
}

// sendStoreNotice wakes the owner's standing devices with the content-free
// subscription wake, each on its own push topic. Best effort: a
// failure is logged.
func sendStoreNotice(owner, tier, event string) {
	if _, err := SendAccountWake("store-line", owner, "",
		Wake{Type: WakeSubscription, SubscriptionEvent: event, Tier: tier}, WakeOpts{}); err != nil {
		LogError("store line: wake not sent: " + err.Error())
	}
}

// AckStoreError answers a store failure with its refusal (the client contract): each failure by its own name, the retryable ones as such.
func AckStoreError(store string, err error) {
	if ce, ok := err.(*StoreCallError); ok {
		if ce.Unauthorized {
			LogError("store " + store + ": the namespace's credentials were refused: " + ce.Error())
			AckReason("NAMESPACE_MISCONFIGURED", "store_"+store+"_unauthorized", true, nil)
			return
		}
		LogError("store " + store + ": " + ce.Error())
		details := map[string]interface{}{"store": store}
		if ce.RetryAfter > 0 {
			details["retry_after"] = ce.RetryAfter
		}
		AckErrorWithDetails("STORE_UNAVAILABLE", "the store did not answer", true, details)
		return
	}
	switch {
	case errors.Is(err, ErrStoreNotFound):
		AckError("STORE_PURCHASE_NOT_FOUND", "the store does not know this purchase", false)
	case errors.Is(err, ErrStorePending):
		AckError("STORE_PURCHASE_PENDING", "the purchase waits for approval or payment", false)
	case errors.Is(err, ErrStoreWrongApp):
		AckError("STORE_WRONG_APP", "the purchase belongs to another app", false)
	case errors.Is(err, ErrStoreUnknownProd):
		AckError("STORE_UNKNOWN_PRODUCT", "the purchase is of a product AnChat does not sell", false)
	case errors.Is(err, ErrStoreOtherAccount):
		AckError("STORE_PURCHASE_OTHER_ACCOUNT", "this subscription belongs to another AnChat account", false)
	case errors.Is(err, errStoreKey):
		LogError("store " + store + ": " + err.Error())
		AckReason("NAMESPACE_MISCONFIGURED", "store_"+store+"_key_unreadable", true, nil)
	case errors.Is(err, ErrStoreMalformed):
		LogError("store " + store + ": " + err.Error())
		AckError("STORE_UNAVAILABLE", "the store's answer could not be read", true)
	case errors.Is(err, errStoreRead):
		AckError("STORAGE_ERROR", "could not read the store line", true)
	default:
		AckDBError("store "+store+": the line could not be written", err)
	}
}

// NewStoreRef mints a binding reference: a random UUID (version 4, lower case),
// derived from nothing — Apple's appAccountToken must be a UUID, and Google's
// obfuscatedAccountId takes one.
func NewStoreRef() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32], nil
}

// ValidStoreRef: a reference as NewStoreRef makes it.
func ValidStoreRef(ref string) bool {
	if len(ref) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		c := ref[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
			continue
		}
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// StoreOfSource is the store a line's source names ("apple", "google").
func StoreOfSource(source string) string {
	switch source {
	case SourceApple:
		return "apple"
	case SourceGoogle:
		return "google"
	}
	return ""
}
