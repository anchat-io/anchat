package oramahost

// Subscription pricing — the canonical table of tier prices, the ANCHAT discount
// and the payment mints (the premium site that once mirrored it is retired;
// crypto payment is in-app, the APK channel only). Shared by the money-path
// functions (the in-app crypto quote and its confirmation) so the
// tier↔price binding is enforced server-side, NOT trusted from a caller-supplied
// quote/intent. USDC pays the full USD price; ANCHAT pays it minus AnchatDiscount,
// priced via the live feed.

var subscriptionPriceUSD = map[string]map[string]int64{
	"PREMIUM": {"1mo": 5, "6mo": 25, "1yr": 45},
	"VIP":     {"1mo": 20, "6mo": 100, "1yr": 180},
}

// SubscriptionPriceUSD returns the FULL USD price (whole dollars) for a tier +
// period, ok=false for an invalid combination.
func SubscriptionPriceUSD(tier, period string) (int64, bool) {
	byPeriod, ok := subscriptionPriceUSD[tier]
	if !ok {
		return 0, false
	}
	p, ok := byPeriod[period]
	return p, ok
}

// SubscriptionPeriodDays is how long each billing period grants: a payment and
// a gift code of the same period give the same days.
var SubscriptionPeriodDays = map[string]int{"1mo": 30, "6mo": 180, "1yr": 365}

// AnchatDiscount — ANCHAT subscription payments get 20% off.
const AnchatDiscount = 0.20

// Canonical payment mints (Solana mainnet). USDC = classic SPL, ANCHAT = Token-2022.
const (
	USDCMint   = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
	AnchatMint = "EZGb7aaSbCHbE6DcfynezKRc9Bkzxs8stP97H6WEpump"
)
