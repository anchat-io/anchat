//go:build !wasip1

package oramahost

import (
	"errors"
	"testing"
)

// THE STORE LIFECYCLE AS VECTORS (grace,
// retry, hold, refund, revoke, upgrade, downgrade, pending, linked token are
// covered here, not by devices). Every row of the store lifecycle's Apple and
// Google tables is a case: the authority's answer in, the line out.
//
// RULE FOR THIS FILE: every case names the lifecycle row it holds.

const (
	bundle = TestBundle
	t0     = int64(1_800_000_000_000) // the answer's time
	day    = int64(24 * 60 * 60 * 1000)
)

func appleTx(product string, expires int64) AppleTransaction {
	return AppleTransaction{
		OriginalTransactionID: "2000000111", TransactionID: "2000000222", ProductID: product,
		BundleID: bundle, PurchaseDate: t0 - day, OriginalPurchaseDate: t0 - 40*day, ExpiresDate: expires,
		AppAccountToken: "6F9619FF-8B86-D011-B42D-00C04FC964FF", Environment: "Sandbox",
		Type: "Auto-Renewable Subscription", SignedDate: t0,
	}
}

func renewal(auto int, next string) AppleRenewal {
	return AppleRenewal{OriginalTransactionID: "2000000111", AutoRenewStatus: auto, AutoRenewProductID: next}
}

func TestAppleLine_everyRowOfThePlan(t *testing.T) {
	prem := bundle + ".premium.1m"
	vip := bundle + ".vip.1y"
	future, past := t0+20*day, t0-2*day
	type want struct {
		state       string
		tier        string
		accessUntil int64
		autoRenew   bool
		pending     string
		revoke      string
		offer       string
	}
	cases := []struct {
		row    string
		status int
		tx     AppleTransaction
		rn     AppleRenewal
		want   want
	}{
		{"purchase (SUBSCRIBED/INITIAL_BUY): active to its expiry", AppleStatusActive,
			appleTx(prem, future), renewal(1, prem), want{StateActive, "PREMIUM", future, true, "", "", ""}},
		{"renewal (DID_RENEW): the new expiry", AppleStatusActive,
			appleTx(prem, future+30*day), renewal(1, prem), want{StateActive, "PREMIUM", future + 30*day, true, "", "", ""}},
		{"auto-renew off: CANCELED, access to its expiry", AppleStatusActive,
			appleTx(prem, future), renewal(0, prem), want{StateCanceled, "PREMIUM", future, false, "", "", ""}},
		{"billing retry (status 3): no access past the expiry", AppleStatusBillingRetry,
			appleTx(prem, past), renewal(1, prem), want{StateBillingRetry, "PREMIUM", past, true, "", "", ""}},
		{"expired, voluntary: access to its expiry", AppleStatusExpired,
			appleTx(prem, past), renewal(0, prem), want{StateExpired, "PREMIUM", past, false, "", "", ""}},
		{"upgrade (DID_CHANGE_RENEWAL_PREF/UPGRADE): the tier follows the current transaction", AppleStatusActive,
			appleTx(vip, future), renewal(1, vip), want{StateActive, "VIP", future, true, "", "", ""}},
		{"downgrade (DOWNGRADE): pending, applied at renewal", AppleStatusActive,
			appleTx(vip, future), renewal(1, prem), want{StateActive, "VIP", future, true, prem, "", ""}},
		{"refund reversed: re-pulled active, restored", AppleStatusActive,
			appleTx(prem, future), renewal(1, prem), want{StateActive, "PREMIUM", future, true, "", "", ""}},
	}
	for _, c := range cases {
		l, err := AppleLine(bundle, c.status, c.tx, c.rn, t0)
		if err != nil {
			t.Fatalf("%s: %v", c.row, err)
		}
		got := want{l.State, l.Tier, l.AccessUntil, l.AutoRenew, l.PendingProductID, l.RevokeReason, l.Offer}
		if got != c.want {
			t.Errorf("%s:\n got %+v\nwant %+v", c.row, got, c.want)
		}
		if l.Source != SourceApple || l.StoreID != "2000000111" || l.Environment != "Sandbox" ||
			l.AccountToken != "6f9619ff-8b86-d011-b42d-00c04fc964ff" || l.VerifiedAt != t0 {
			t.Errorf("%s: the line's identity %+v", c.row, l)
		}
	}
}

func TestAppleLine_graceGivesAccessToAppleGraceEnd(t *testing.T) {
	// DID_FAIL_TO_RENEW/GRACE_PERIOD (status 4).
	rn := renewal(1, bundle+".premium.1m")
	rn.GracePeriodExpiresDate = t0 + 14*day
	l, err := AppleLine(bundle, AppleStatusGrace, appleTx(bundle+".premium.1m", t0-2*day), rn, t0)
	// MUTATION: access ends at the expiry — a paying user locked out while Apple retries.
	if err != nil || l.State != StateGrace || l.AccessUntil != t0+14*day || !l.Grants(t0) {
		t.Fatalf("grace grants until Apple's grace end: %+v %v", l, err)
	}
	// MUTATION: a grace with no end taken as "now" or "forever" — no guess.
	rn.GracePeriodExpiresDate = 0
	if _, err := AppleLine(bundle, AppleStatusGrace, appleTx(bundle+".premium.1m", t0-2*day), rn, t0); !errors.Is(err, ErrStoreMalformed) {
		t.Fatalf("a grace without its end is a malformed answer, got %v", err)
	}
	// GRACE_PERIOD_EXPIRED: access ended at the grace's end.
	rn.GracePeriodExpiresDate = t0 - day
	l, _ = AppleLine(bundle, AppleStatusExpired, appleTx(bundle+".premium.1m", t0-10*day), rn, t0)
	if l.State != StateExpired || l.AccessUntil != t0-day || l.Grants(t0) {
		t.Fatalf("expired after grace: %+v", l)
	}
}

func TestAppleLine_refundAndRevokeEndAccessAtTheirTime(t *testing.T) {
	tx := appleTx(bundle+".vip.1m", t0+20*day)
	tx.RevocationDate = t0 - 60_000
	reason := 1
	tx.RevocationReason = &reason
	// REFUND: whatever the status says, the revocation decides.
	for _, status := range []int{AppleStatusActive, AppleStatusRevoked} {
		l, err := AppleLine(bundle, status, tx, renewal(1, bundle+".vip.1m"), t0)
		// MUTATION: a refund that keeps access to the paid expiry.
		if err != nil || l.State != StateRevoked || l.AccessUntil != tx.RevocationDate || l.RevokedAt != tx.RevocationDate ||
			l.RevokeReason != RevokeRefund || l.AutoRenew || l.Grants(t0) {
			t.Fatalf("status %d refunded: %+v %v", status, l, err)
		}
	}
	// REVOKE (Family Sharing, a safety case: it is off on every product).
	tx.InAppOwnershipType = "FAMILY_SHARED"
	l, _ := AppleLine(bundle, AppleStatusRevoked, tx, AppleRenewal{}, t0)
	if l.RevokeReason != RevokeRevoke {
		t.Fatalf("a family revoke: %+v", l)
	}
	// A revoked status without its date is not guessed.
	tx.RevocationDate = 0
	if _, err := AppleLine(bundle, AppleStatusRevoked, tx, AppleRenewal{}, t0); !errors.Is(err, ErrStoreMalformed) {
		t.Fatalf("got %v", err)
	}
}

func TestAppleLine_offers(t *testing.T) {
	tx := appleTx(bundle+".premium.1m", t0+7*day)
	tx.OfferType, tx.OfferDiscountType = 1, "FREE_TRIAL"
	if l, _ := AppleLine(bundle, AppleStatusActive, tx, renewal(1, ""), t0); l.Offer != "TRIAL" {
		t.Fatalf("the store's free trial: %q", l.Offer)
	}
	tx.OfferDiscountType = "PAY_AS_YOU_GO"
	if l, _ := AppleLine(bundle, AppleStatusActive, tx, renewal(1, ""), t0); l.Offer != "INTRO" {
		t.Fatalf("an introductory price: %q", l.Offer)
	}
}

func TestAppleLine_refusesWhatAnChatDoesNotSell(t *testing.T) {
	cases := []struct {
		name string
		tx   AppleTransaction
		want error
	}{
		// MUTATION: the bundle unchecked — another app's subscription unlocks AnChat.
		{"another app", func() AppleTransaction { x := appleTx(bundle+".vip.1m", t0+day); x.BundleID = "io.other"; return x }(), ErrStoreWrongApp},
		// MUTATION: the production app's product accepted by the dev namespace.
		{"another bundle's product", appleTx("com.example.anchat.vip.1m", t0+day), ErrStoreUnknownProd},
		{"an unknown period", appleTx(bundle+".vip.2m", t0+day), ErrStoreUnknownProd},
		{"an unknown tier", appleTx(bundle+".gold.1m", t0+day), ErrStoreUnknownProd},
		{"a consumable", func() AppleTransaction { x := appleTx(bundle+".vip.1m", t0+day); x.Type = "Consumable"; return x }(), ErrStoreUnknownProd},
		{"no expiry", appleTx(bundle+".vip.1m", 0), ErrStoreMalformed},
		{"an unknown environment", func() AppleTransaction { x := appleTx(bundle+".vip.1m", t0+day); x.Environment = "Xcode"; return x }(), ErrStoreMalformed},
	}
	for _, c := range cases {
		if _, err := AppleLine(bundle, AppleStatusActive, c.tx, renewal(1, ""), t0); !errors.Is(err, c.want) {
			t.Errorf("%s: want %v, got %v", c.name, c.want, err)
		}
	}
	// A pending downgrade to a product AnChat does not sell is not written.
	if _, err := AppleLine(bundle, AppleStatusActive, appleTx(bundle+".vip.1m", t0+day), renewal(1, "io.other.x"), t0); !errors.Is(err, ErrStoreUnknownProd) {
		t.Errorf("an unknown renewal product: %v", err)
	}
}

func googleSub(state, product, plan, expiry string) GoogleSubscription {
	return GoogleTestSub(state, product, plan, expiry)
}

func TestGoogleLine_everyRowOfThePlan(t *testing.T) {
	now := mustMs(t, "2026-11-07T10:00:00Z")
	expiry := "2026-12-01T10:00:00Z"
	expMs := mustMs(t, expiry)
	cases := []struct {
		row         string
		state       string
		wantState   string
		accessUntil int64
	}{
		{"purchase: ACTIVE to the expiry", GoogleActive, StateActive, expMs},
		{"renewal: the new expiry, ACTIVE", GoogleActive, StateActive, expMs},
		{"CANCELED (auto-renew off): access to the expiry", GoogleCanceled, StateCanceled, expMs},
		{"IN_GRACE_PERIOD: access to the expiry Play reports", GoogleInGrace, StateGrace, expMs},
		// MUTATION: hold granting until the expiry — a user who never paid keeps access.
		{"ON_HOLD: no access", GoogleOnHold, StateOnHold, now},
		{"PAUSED: no access", GooglePaused, StatePaused, now},
		{"EXPIRED: access to the expiry", GoogleExpired, StateExpired, expMs},
	}
	for _, c := range cases {
		l, err := GoogleLine("tok-1234567890", googleSub(c.state, "premium", "p1m", expiry), now)
		if err != nil {
			t.Fatalf("%s: %v", c.row, err)
		}
		if l.State != c.wantState || l.AccessUntil != c.accessUntil || l.Tier != "PREMIUM" || l.Period != "1mo" ||
			l.ProductID != "premium:p1m" || l.Source != SourceGoogle || l.Environment != "Production" {
			t.Errorf("%s: %+v", c.row, l)
		}
	}
	// A canceled one renews no more, whatever the plan says.
	if l, _ := GoogleLine("tok-1234567890", googleSub(GoogleCanceled, "vip", "p1y", expiry), now); l.AutoRenew || l.Tier != "VIP" || l.Period != "1yr" {
		t.Fatalf("canceled: %+v", l)
	}
}

func TestGoogleLine_pendingGrantsNothing_andIsNotWritten(t *testing.T) {
	for _, s := range []string{GooglePending, GooglePendingCanceled} {
		// MUTATION: a PENDING purchase granted (Play's security guidance: never).
		if _, err := GoogleLine("tok-1234567890", googleSub(s, "vip", "p1m", "2026-12-01T10:00:00Z"), t0); !errors.Is(err, ErrStorePending) {
			t.Fatalf("%s: got %v", s, err)
		}
	}
}

func TestGoogleLine_bindingAckTestAndReplacement(t *testing.T) {
	s := googleSub(GoogleActive, "vip", "p6m", "2026-12-01T10:00:00Z")
	s.AcknowledgementState = "ACKNOWLEDGEMENT_STATE_PENDING"
	s.LinkedPurchaseToken = "old-token-123456"
	s.TestPurchase = &struct{}{}
	l, err := GoogleLine("tok-1234567890", s, t0)
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: no acknowledgement owed — Play refunds the purchase after 3 days.
	if !l.NeedsAck || l.LinkedStoreID != "old-token-123456" || l.Environment != "Test" ||
		l.AccountToken != "6f9619ff-8b86-d011-b42d-00c04fc964ff" || l.Period != "6mo" {
		t.Fatalf("%+v", l)
	}
}

func TestGoogleLine_offerPhase(t *testing.T) {
	s := googleSub(GoogleActive, "premium", "p1m", "2026-12-01T10:00:00Z")
	s.LineItems[0].OfferPhase = &struct {
		FreeTrial         *struct{} `json:"freeTrial"`
		IntroductoryPrice *struct{} `json:"introductoryPrice"`
	}{FreeTrial: &struct{}{}}
	if l, _ := GoogleLine("tok-1234567890", s, t0); l.Offer != "TRIAL" {
		t.Fatalf("the trial phase: %q", l.Offer)
	}
}

func TestGoogleLine_refusesWhatAnChatDoesNotSell(t *testing.T) {
	for _, c := range []struct{ product, plan string }{{"gold", "p1m"}, {"vip", "p2m"}, {"premium", ""}} {
		if _, err := GoogleLine("tok-1234567890", googleSub(GoogleActive, c.product, c.plan, "2026-12-01T10:00:00Z"), t0); !errors.Is(err, ErrStoreUnknownProd) {
			t.Errorf("%s:%s: %v", c.product, c.plan, err)
		}
	}
	if _, err := GoogleLine("tok-1234567890", googleSub(GoogleActive, "vip", "p1m", "yesterday"), t0); !errors.Is(err, ErrStoreMalformed) {
		t.Errorf("an unreadable time: %v", err)
	}
	if _, err := GoogleLine("tok-1234567890", googleSub("SUBSCRIPTION_STATE_UNSPECIFIED", "vip", "p1m", "2026-12-01T10:00:00Z"), t0); !errors.Is(err, ErrStoreMalformed) {
		t.Errorf("an unknown state is not guessed: %v", err)
	}
}

func TestGoogleVoided_refundAndChargeback(t *testing.T) {
	l, _ := GoogleLine("tok-1234567890", googleSub(GoogleActive, "vip", "p1m", "2026-12-01T10:00:00Z"), t0)
	r := GoogleVoided(l, t0-1000, 1, t0)
	// MUTATION: a refunded purchase that keeps access to its paid expiry.
	if r.State != StateRevoked || r.AccessUntil != t0-1000 || r.RevokeReason != RevokeRefund || r.AutoRenew || r.Grants(t0) {
		t.Fatalf("refund: %+v", r)
	}
	if c := GoogleVoided(l, t0-1000, googleVoidedChargeback, t0); c.RevokeReason != RevokeChargeback {
		t.Fatalf("chargeback: %+v", c)
	}
}

func TestProducts(t *testing.T) {
	for id, want := range map[string][2]string{
		"com.example.anchat.dev.premium.1m": {"PREMIUM", "1mo"}, "com.example.anchat.dev.premium.6m": {"PREMIUM", "6mo"},
		"com.example.anchat.dev.premium.1y": {"PREMIUM", "1yr"}, "com.example.anchat.dev.vip.1m": {"VIP", "1mo"},
		"com.example.anchat.dev.vip.6m": {"VIP", "6mo"}, "com.example.anchat.dev.vip.1y": {"VIP", "1yr"},
	} {
		tier, period, ok := AppleProduct(bundle, id)
		if !ok || tier != want[0] || period != want[1] {
			t.Errorf("%s: %s %s %v", id, tier, period, ok)
		}
	}
	// Every product's period is a priced period: a store price and a crypto
	// price name the same grid.
	for _, p := range []string{"premium:p1m", "premium:p6m", "premium:p6m-v2", "premium:p1y", "vip:p1m", "vip:p6m", "vip:p1y"} {
		tier, period, ok := GoogleProduct(p)
		if _, priced := SubscriptionPriceUSD(tier, period); !ok || !priced {
			t.Errorf("%s: %s %s", p, tier, period)
		}
	}
	// The production app's `premium/p6m` was activated monthly and is deactivated
	// for ever; Premium 6 months there is `p6m-v2`, the development app's is `p6m`.
	// MUTATION: p6m-v2 unknown (every the production app Premium 6 months purchase
	// STORE_UNKNOWN_PRODUCT), or read as another period.
	for _, p := range []string{"premium:p6m", "premium:p6m-v2"} {
		if tier, period, ok := GoogleProduct(p); !ok || tier != "PREMIUM" || period != "6mo" {
			t.Errorf("%s: Premium 6 months, got %s %s %v", p, tier, period, ok)
		}
	}
	// MUTATION: p6m-v2 accepted under every subscription — VIP has no such plan.
	for _, p := range []string{"vip:p6m-v2", "premium:p1m-v2", "premium:p6m-v3"} {
		if _, _, ok := GoogleProduct(p); ok {
			t.Errorf("%s: no such plan", p)
		}
	}
	// A Play answer for the plan becomes a Premium 6 months line under its own id.
	l, err := GoogleLine("tok-1234567890", googleSub(GoogleActive, "premium", "p6m-v2", "2099-01-01T00:00:00Z"), t0)
	if err != nil || l.Tier != "PREMIUM" || l.Period != "6mo" || l.ProductID != "premium:p6m-v2" {
		t.Errorf("p6m-v2 line: %+v %v", l, err)
	}
	if _, _, ok := AppleProduct("", ".vip.1m"); ok {
		t.Error("no bundle, no product")
	}
}

func TestMaxTier_theNftIsOneMoreLine(t *testing.T) {
	// MUTATION: the NFT wins outright — a Premium NFT holder
	// who buys VIP reads as Premium.
	for _, c := range [][3]string{
		{"PREMIUM", "VIP", "VIP"}, {"VIP", "PREMIUM", "VIP"}, {"", "PREMIUM", "PREMIUM"},
		{"", "", "FREE"}, {"FREE", "", "FREE"}, {"PREMIUM", "", "PREMIUM"},
	} {
		if got := MaxTier(c[0], c[1]); got != c[2] {
			t.Errorf("max(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

func mustMs(t *testing.T, s string) int64 {
	t.Helper()
	ms, err := googleTime(s)
	if err != nil {
		t.Fatal(err)
	}
	return ms
}
