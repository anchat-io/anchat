package oramahost

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

// ENTITLEMENT LINES (migration 0196).
//
// An account's tier is the highest tier among its LINES that grant, and its NFT
// tier (users.preferences) counted as one more line. A line is a row of
// `subscriptions`: a crypto payment, an Apple or a Google subscription, an
// admin grant, a trial, a gift. It grants while
//
//	access_until IS NULL OR access_until > datetime('now')     (SubscriptionGrantsSQL)
//
// and that is the only test any reader makes. The writer computes access_until
// once, per source:
//
//	CRYPTO              expires_at + 7 days (the renewal grace)
//	ADMIN, TRIAL, GIFT  expires_at (no grace); NULL = lifetime
//	APPLE, GOOGLE       what the store said (AppleLine, GoogleLine below)
//
// `state` is the line's lifecycle state for display and for these tests, and is
// never read to decide access. Store lines are never believed from the client
// or from a notification: every store line is what Apple's App Store Server
// API or Google's Play Developer API answered the server itself, over TLS, with
// the namespace's own credentials (storeapple.go, storegoogle.go); a client's
// transaction id or purchase token, and a notification, only say where to look.

// SubscriptionGrantsSQL is "this line grants its tier now". Its columns are
// unqualified: it is used where the only subscriptions table in scope is the
// one it tests.
const SubscriptionGrantsSQL = `(access_until IS NULL OR access_until > datetime('now'))`

// SubscriptionEndedSQL is its negation for a line that has an end: "this line
// stopped granting" (the expiry cron announces such rows once).
const SubscriptionEndedSQL = `(access_until IS NOT NULL AND access_until <= datetime('now'))`

// CryptoGraceModifier is the renewal grace of a CRYPTO line, the SQLite date
// modifier its access_until is its expires_at shifted by.
const CryptoGraceModifier = `+7 days`

// Line sources (subscriptions.source).
const (
	SourceCrypto = "CRYPTO"
	SourceApple  = "APPLE"
	SourceGoogle = "GOOGLE"
	SourceAdmin  = "ADMIN"
	SourceTrial  = "TRIAL"
	SourceGift   = "GIFT"
)

// Line states (subscriptions.state). Non-store lines are ACTIVE.
const (
	StateActive       = "ACTIVE"
	StateGrace        = "GRACE"
	StateBillingRetry = "BILLING_RETRY"
	StateOnHold       = "ON_HOLD"
	StatePaused       = "PAUSED"
	StateCanceled     = "CANCELED"
	StateExpired      = "EXPIRED"
	StateRevoked      = "REVOKED"
	StatePending      = "PENDING"
)

// Revoke reasons (subscriptions.revoke_reason).
const (
	RevokeRefund     = "REFUND"
	RevokeRevoke     = "REVOKE"
	RevokeChargeback = "CHARGEBACK"
)

// SubscriptionLineJSON is a line as every device receives it: in an event
// payload, a switch's rows, the snapshot. Over the alias `s`. It names every
// field of the client contract and nothing the device must not hold: no
// store id, no binding, no server bookkeeping. One expression, so every writer's event has one shape.
const SubscriptionLineJSON = `json_object('subscription_id', s.subscription_id, 'user_id', s.user_id,
	'tier', s.tier, 'source', s.source, 'starts_at', s.starts_at, 'started_at', s.starts_at,
	'expires_at', s.expires_at, 'access_until', s.access_until, 'auto_renew', s.auto_renew,
	'state', s.state, 'revoked_at', s.revoked_at, 'revoke_reason', s.revoke_reason,
	'store_product_id', s.store_product_id, 'store_period', s.store_period,
	'store_environment', s.store_environment, 'store_offer', s.store_offer,
	'pending_product_id', s.pending_product_id, 'pending_tier', s.pending_tier,
	'payment_tx_signature', s.payment_tx_signature, 'payment_token', s.payment_token,
	'payment_amount', s.payment_amount, 'payment_period', s.payment_period,
	'created_at', s.created_at, 'updated_at', s.updated_at)`

// SubscriptionEventJSON is SubscriptionLineJSON stamped with the time the
// commit wrote it, as an event payload carries it.
const SubscriptionEventJSON = `json_set(` + SubscriptionLineJSON + `, '$.server_timestamp', (unixepoch('now') * 1000))`

// SubscriptionLineColumns is the snapshot's column list: the same fields, as
// columns (sync.backfill's `page.subscriptions`).
const SubscriptionLineColumns = `subscription_id, user_id, tier, source, starts_at, expires_at,
	access_until, auto_renew, state, revoked_at, revoke_reason, store_product_id, store_period,
	store_environment, store_offer, pending_product_id, pending_tier, payment_tx_signature,
	payment_token, payment_amount, payment_period, created_at, updated_at, server_seq`

// TierRank orders tiers: VIP 2, PREMIUM 1, anything else 0.
func TierRank(tier string) int {
	switch tier {
	case "VIP":
		return 2
	case "PREMIUM":
		return 1
	}
	return 0
}

// MaxTier is the higher of two tiers, FREE when neither is paid.
func MaxTier(a, b string) string {
	if TierRank(b) > TierRank(a) {
		a = b
	}
	if TierRank(a) == 0 {
		return "FREE"
	}
	return a
}

// SQLiteTime is `ms` in the form every tier read compares with
// datetime('now'): UTC, `YYYY-MM-DD HH:MM:SS`.
func SQLiteTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02 15:04:05")
}

// =============================================================================
// Products: what each store sells, and the tier and period of each.
// =============================================================================

// StorePeriods maps a product's period suffix to the period of the price table
// (SubscriptionPeriodDays).
var applePeriods = map[string]string{"1m": "1mo", "6m": "6mo", "1y": "1yr"}
var googleBasePlans = map[string]string{"p1m": "1mo", "p6m": "6mo", "p1y": "1yr"}

// googleTierBasePlans are the base plans one subscription has and the other
// has not. Premium 6 months is `p6m-v2` on the production app: its `premium/p6m` was
// activated with a monthly billing period by mistake, and Play never changes
// an activated plan's period nor reuses a base plan id, so it is deactivated
// for ever. the development app still sells `premium/p6m`, so both name
// Premium 6 months; VIP has no `p6m-v2` (`vip/p6m` is right on both apps). The
// app's table (src/channels/store/products.ts) is written from the same rule.
var googleTierBasePlans = map[string]map[string]string{"premium": {"p6m-v2": "6mo"}}

var storeTiers = map[string]string{"premium": "PREMIUM", "vip": "VIP"}

// AppleProduct is the tier and period of an App Store product of the app
// `bundleID`: `<bundle id>.<premium|vip>.<1m|6m|1y>` (App Store product ids are
// unique across a developer account, so each app record's ids carry its bundle;
// the owner's setup creates exactly these). ok=false for any other id.
func AppleProduct(bundleID, productID string) (tier, period string, ok bool) {
	if bundleID == "" || !strings.HasPrefix(productID, bundleID+".") {
		return "", "", false
	}
	parts := strings.Split(strings.TrimPrefix(productID, bundleID+"."), ".")
	if len(parts) != 2 {
		return "", "", false
	}
	tier, okT := storeTiers[parts[0]]
	period, okP := applePeriods[parts[1]]
	if !okT || !okP {
		return "", "", false
	}
	return tier, period, true
}

// GoogleProduct is the tier and period of a Play product named
// `<subscription>:<base plan>`: `premium` or `vip`, base plan `p1m`, `p6m`,
// `p1y`, and `premium:p6m-v2` (googleTierBasePlans). ok=false for any other.
func GoogleProduct(productID string) (tier, period string, ok bool) {
	parts := strings.Split(productID, ":")
	if len(parts) != 2 {
		return "", "", false
	}
	tier, okT := storeTiers[parts[0]]
	period, okP := googleBasePlans[parts[1]]
	if !okP {
		period, okP = googleTierBasePlans[parts[0]][parts[1]]
	}
	if !okT || !okP {
		return "", "", false
	}
	return tier, period, true
}

// =============================================================================
// The authority's answer, as a line.
// =============================================================================

// StoreLine is one store subscription as the authority described it, mapped to
// the line the server writes. Times are epoch ms; 0 is "none".
type StoreLine struct {
	Store            string // "apple" | "google"
	StoreID          string // Apple originalTransactionId, Google purchaseToken
	Source           string // SourceApple | SourceGoogle
	ProductID        string
	Tier             string
	Period           string
	StartsAt         int64
	ExpiresAt        int64
	AccessUntil      int64
	AutoRenew        bool
	State            string
	RevokedAt        int64
	RevokeReason     string
	Environment      string // Production | Sandbox | Test
	Offer            string // TRIAL | INTRO | ""
	PendingProductID string
	PendingTier      string
	// LinkedStoreID: Google's linkedPurchaseToken, the line this replaces.
	LinkedStoreID string
	// AccountToken: the binding reference the purchase carries (Apple
	// appAccountToken, Google obfuscatedExternalAccountId), "" for none.
	AccountToken string
	// NeedsAck: a Google purchase not acknowledged yet (refunded by Google
	// after three days unless the server acknowledges it).
	NeedsAck bool
	// VerifiedAt: when the authority answered (the pull's time).
	VerifiedAt int64
}

// SubscriptionID is the line's id: the store's name and a short hash of the
// store's id, never the id itself (it would be in every event).
func (l StoreLine) SubscriptionID() string {
	return "sub_" + l.Store + "_" + RedactIDLong(l.StoreID)
}

// Grants reports whether the line grants its tier at `nowMs`.
func (l StoreLine) Grants(nowMs int64) bool { return l.AccessUntil > nowMs }

// Store errors, each the refusal it becomes (storeline.go AckStoreError).
var (
	ErrStoreNotFound    = errors.New("the store does not know this purchase")
	ErrStorePending     = errors.New("the purchase is pending: nothing is granted yet")
	ErrStoreWrongApp    = errors.New("the purchase belongs to another app")
	ErrStoreUnknownProd = errors.New("the purchase is of a product AnChat does not sell")
	ErrStoreMalformed   = errors.New("the store's answer is malformed")
)

// =============================================================================
// Apple (App Store Server API, Get All Subscription Statuses).
// =============================================================================

// Apple subscription status (Get All Subscription Statuses `status`).
const (
	AppleStatusActive       = 1
	AppleStatusExpired      = 2
	AppleStatusBillingRetry = 3
	AppleStatusGrace        = 4
	AppleStatusRevoked      = 5
)

// AppleTransaction is the decoded payload of a signedTransactionInfo: the
// fields the server reads.
type AppleTransaction struct {
	OriginalTransactionID string `json:"originalTransactionId"`
	TransactionID         string `json:"transactionId"`
	ProductID             string `json:"productId"`
	BundleID              string `json:"bundleId"`
	PurchaseDate          int64  `json:"purchaseDate"`
	OriginalPurchaseDate  int64  `json:"originalPurchaseDate"`
	ExpiresDate           int64  `json:"expiresDate"`
	RevocationDate        int64  `json:"revocationDate"`
	RevocationReason      *int   `json:"revocationReason"`
	AppAccountToken       string `json:"appAccountToken"`
	Environment           string `json:"environment"`
	OfferType             int    `json:"offerType"`
	OfferDiscountType     string `json:"offerDiscountType"`
	InAppOwnershipType    string `json:"inAppOwnershipType"`
	Type                  string `json:"type"`
	SignedDate            int64  `json:"signedDate"`
}

// AppleRenewal is the decoded payload of a signedRenewalInfo.
type AppleRenewal struct {
	OriginalTransactionID  string `json:"originalTransactionId"`
	AutoRenewProductID     string `json:"autoRenewProductId"`
	ProductID              string `json:"productId"`
	AutoRenewStatus        int    `json:"autoRenewStatus"`
	GracePeriodExpiresDate int64  `json:"gracePeriodExpiresDate"`
	IsInBillingRetryPeriod bool   `json:"isInBillingRetryPeriod"`
	ExpirationIntent       int    `json:"expirationIntent"`
	SignedDate             int64  `json:"signedDate"`
}

// AppleLine maps one entry of Get All Subscription Statuses (its status, the
// latest transaction and the renewal info) to the line (the Apple
// table). `bundleID` is the namespace's app; `nowMs` the time Apple answered.
// The notification that may have led here decides nothing: the status does.
func AppleLine(bundleID string, status int, tx AppleTransaction, rn AppleRenewal, nowMs int64) (StoreLine, error) {
	if tx.OriginalTransactionID == "" || tx.ProductID == "" {
		return StoreLine{}, fmt.Errorf("%w: a transaction without its ids", ErrStoreMalformed)
	}
	if tx.BundleID != bundleID {
		return StoreLine{}, ErrStoreWrongApp
	}
	if tx.Type != "" && tx.Type != "Auto-Renewable Subscription" {
		return StoreLine{}, ErrStoreUnknownProd
	}
	tier, period, ok := AppleProduct(bundleID, tx.ProductID)
	if !ok {
		return StoreLine{}, ErrStoreUnknownProd
	}
	if tx.ExpiresDate <= 0 {
		return StoreLine{}, fmt.Errorf("%w: a subscription transaction without its expiry", ErrStoreMalformed)
	}
	env, err := appleEnvironment(tx.Environment)
	if err != nil {
		return StoreLine{}, err
	}
	l := StoreLine{
		Store: "apple", StoreID: tx.OriginalTransactionID, Source: SourceApple,
		ProductID: tx.ProductID, Tier: tier, Period: period,
		StartsAt: tx.OriginalPurchaseDate, ExpiresAt: tx.ExpiresDate,
		AutoRenew: rn.AutoRenewStatus == 1, Environment: env,
		AccountToken: strings.ToLower(tx.AppAccountToken), VerifiedAt: nowMs,
	}
	if l.StartsAt <= 0 {
		l.StartsAt = tx.PurchaseDate
	}
	switch {
	case tx.OfferDiscountType == "FREE_TRIAL":
		l.Offer = "TRIAL"
	case tx.OfferType == 1:
		l.Offer = "INTRO"
	}
	// A renewal to another product (a downgrade, a crossgrade) is applied by
	// Apple at the next renewal; the line says what it will become.
	if l.AutoRenew && rn.AutoRenewProductID != "" && rn.AutoRenewProductID != tx.ProductID {
		pTier, _, ok := AppleProduct(bundleID, rn.AutoRenewProductID)
		if !ok {
			return StoreLine{}, ErrStoreUnknownProd
		}
		l.PendingProductID, l.PendingTier = rn.AutoRenewProductID, pTier
	}
	// A refund or a revocation ends access at its time, whatever the status.
	if tx.RevocationDate > 0 || status == AppleStatusRevoked {
		if tx.RevocationDate <= 0 {
			return StoreLine{}, fmt.Errorf("%w: a revoked subscription without its revocation date", ErrStoreMalformed)
		}
		l.State, l.AccessUntil, l.RevokedAt = StateRevoked, tx.RevocationDate, tx.RevocationDate
		l.RevokeReason = RevokeRefund
		if tx.InAppOwnershipType == "FAMILY_SHARED" {
			l.RevokeReason = RevokeRevoke
		}
		l.AutoRenew, l.PendingProductID, l.PendingTier = false, "", ""
		return l, nil
	}
	switch status {
	case AppleStatusActive:
		l.State, l.AccessUntil = StateActive, tx.ExpiresDate
		if !l.AutoRenew {
			l.State = StateCanceled
		}
	case AppleStatusGrace:
		if rn.GracePeriodExpiresDate <= 0 {
			return StoreLine{}, fmt.Errorf("%w: billing grace without its end", ErrStoreMalformed)
		}
		l.State, l.AccessUntil = StateGrace, maxMs(tx.ExpiresDate, rn.GracePeriodExpiresDate)
	case AppleStatusBillingRetry:
		l.State, l.AccessUntil = StateBillingRetry, tx.ExpiresDate
	case AppleStatusExpired:
		// After a grace that ran out, access ended at the grace's end.
		l.State, l.AccessUntil = StateExpired, maxMs(tx.ExpiresDate, rn.GracePeriodExpiresDate)
		l.AutoRenew, l.PendingProductID, l.PendingTier = false, "", ""
	default:
		return StoreLine{}, fmt.Errorf("%w: subscription status %d", ErrStoreMalformed, status)
	}
	return l, nil
}

func appleEnvironment(e string) (string, error) {
	switch e {
	case "Production", "Sandbox":
		return e, nil
	}
	return "", fmt.Errorf("%w: environment %q", ErrStoreMalformed, e)
}

func maxMs(a, b int64) int64 {
	if b > a {
		return b
	}
	return a
}

// =============================================================================
// Google (Play Developer API purchases.subscriptionsv2).
// =============================================================================

// GoogleSubscription is the subscriptionsv2 resource: the fields the server reads.
type GoogleSubscription struct {
	SubscriptionState          string    `json:"subscriptionState"`
	StartTime                  string    `json:"startTime"`
	LinkedPurchaseToken        string    `json:"linkedPurchaseToken"`
	AcknowledgementState       string    `json:"acknowledgementState"`
	TestPurchase               *struct{} `json:"testPurchase"`
	ExternalAccountIdentifiers *struct {
		ObfuscatedExternalAccountID string `json:"obfuscatedExternalAccountId"`
	} `json:"externalAccountIdentifiers"`
	LineItems []GoogleLineItem `json:"lineItems"`
}

// GoogleLineItem is one item of a subscription purchase.
type GoogleLineItem struct {
	ProductID        string `json:"productId"`
	ExpiryTime       string `json:"expiryTime"`
	AutoRenewingPlan *struct {
		AutoRenewEnabled bool `json:"autoRenewEnabled"`
	} `json:"autoRenewingPlan"`
	OfferDetails *struct {
		BasePlanID string `json:"basePlanId"`
		OfferID    string `json:"offerId"`
	} `json:"offerDetails"`
	OfferPhase *struct {
		FreeTrial         *struct{} `json:"freeTrial"`
		IntroductoryPrice *struct{} `json:"introductoryPrice"`
	} `json:"offerPhase"`
}

// Google subscription states.
const (
	GoogleActive          = "SUBSCRIPTION_STATE_ACTIVE"
	GoogleCanceled        = "SUBSCRIPTION_STATE_CANCELED"
	GoogleInGrace         = "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
	GoogleOnHold          = "SUBSCRIPTION_STATE_ON_HOLD"
	GooglePaused          = "SUBSCRIPTION_STATE_PAUSED"
	GoogleExpired         = "SUBSCRIPTION_STATE_EXPIRED"
	GooglePending         = "SUBSCRIPTION_STATE_PENDING"
	GooglePendingCanceled = "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED"
)

// GoogleLine maps a subscriptionsv2 answer for `token` to the line (the Google table). `nowMs` is the time Google answered. A pending purchase
// grants nothing and is ErrStorePending: no line is written for it.
func GoogleLine(token string, sub GoogleSubscription, nowMs int64) (StoreLine, error) {
	if token == "" {
		return StoreLine{}, fmt.Errorf("%w: no purchase token", ErrStoreMalformed)
	}
	switch sub.SubscriptionState {
	case GooglePending, GooglePendingCanceled:
		return StoreLine{}, ErrStorePending
	}
	if len(sub.LineItems) == 0 {
		return StoreLine{}, fmt.Errorf("%w: a subscription without line items", ErrStoreMalformed)
	}
	// The item that runs furthest decides (AnChat sells one item a purchase).
	var item GoogleLineItem
	var expiry int64 = -1
	for _, it := range sub.LineItems {
		e, err := googleTime(it.ExpiryTime)
		if err != nil {
			return StoreLine{}, err
		}
		if e > expiry {
			item, expiry = it, e
		}
	}
	if item.OfferDetails == nil || item.OfferDetails.BasePlanID == "" {
		return StoreLine{}, ErrStoreUnknownProd
	}
	productID := item.ProductID + ":" + item.OfferDetails.BasePlanID
	tier, period, ok := GoogleProduct(productID)
	if !ok {
		return StoreLine{}, ErrStoreUnknownProd
	}
	start, err := googleTime(sub.StartTime)
	if err != nil {
		return StoreLine{}, err
	}
	l := StoreLine{
		Store: "google", StoreID: token, Source: SourceGoogle,
		ProductID: productID, Tier: tier, Period: period,
		StartsAt: start, ExpiresAt: expiry,
		AutoRenew:     item.AutoRenewingPlan != nil && item.AutoRenewingPlan.AutoRenewEnabled,
		Environment:   "Production",
		LinkedStoreID: sub.LinkedPurchaseToken,
		NeedsAck:      sub.AcknowledgementState == "ACKNOWLEDGEMENT_STATE_PENDING",
		VerifiedAt:    nowMs,
	}
	if sub.TestPurchase != nil {
		l.Environment = "Test"
	}
	if sub.ExternalAccountIdentifiers != nil {
		l.AccountToken = strings.ToLower(sub.ExternalAccountIdentifiers.ObfuscatedExternalAccountID)
	}
	if item.OfferPhase != nil {
		switch {
		case item.OfferPhase.FreeTrial != nil:
			l.Offer = "TRIAL"
		case item.OfferPhase.IntroductoryPrice != nil:
			l.Offer = "INTRO"
		}
	}
	switch sub.SubscriptionState {
	case GoogleActive:
		l.State, l.AccessUntil = StateActive, expiry
		if !l.AutoRenew {
			l.State = StateCanceled
		}
	case GoogleCanceled:
		l.State, l.AccessUntil, l.AutoRenew = StateCanceled, expiry, false
	case GoogleInGrace:
		// Access continues through Play's grace period; Play reports the
		// expiry it grants it to (confirmed on the Pixel with
		// a declining test card).
		l.State, l.AccessUntil = StateGrace, expiry
	case GoogleOnHold:
		l.State, l.AccessUntil = StateOnHold, minMs(expiry, nowMs)
	case GooglePaused:
		l.State, l.AccessUntil = StatePaused, minMs(expiry, nowMs)
	case GoogleExpired:
		l.State, l.AccessUntil, l.AutoRenew = StateExpired, expiry, false
	default:
		return StoreLine{}, fmt.Errorf("%w: subscription state %q", ErrStoreMalformed, sub.SubscriptionState)
	}
	if !l.AutoRenew {
		l.PendingProductID, l.PendingTier = "", ""
	}
	return l, nil
}

// GoogleVoided applies a voided purchase (a refund, a chargeback) to the line
// as last pulled: access ends at the void's time.
func GoogleVoided(l StoreLine, voidedAtMs int64, voidedReason int, nowMs int64) StoreLine {
	l.State, l.AccessUntil, l.RevokedAt = StateRevoked, voidedAtMs, voidedAtMs
	l.RevokeReason = RevokeRefund
	if voidedReason == googleVoidedChargeback {
		l.RevokeReason = RevokeChargeback
	}
	l.AutoRenew, l.PendingProductID, l.PendingTier, l.NeedsAck = false, "", "", false
	l.VerifiedAt = nowMs
	return l
}

// googleVoidedChargeback is voidedReason 7 (Chargeback) of the voided
// purchases API; every other reason is a refund.
const googleVoidedChargeback = 7

func googleTime(s string) (int64, error) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return 0, fmt.Errorf("%w: time %q", ErrStoreMalformed, s)
	}
	return t.UnixMilli(), nil
}

func minMs(a, b int64) int64 {
	if b < a {
		return b
	}
	return a
}
