//go:build !wasip1

// nft.reconcile is a finished account reconciling its own tier:
// the client asks only once the account is live, and the server
// refuses anyone else before the paid upstream lookup.
package main

import (
	"crypto/sha256"
	"math/big"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const reconcileBody = `{"user_id":"user-1"}`

func TestReconcile_refusesAnUnfinishedAccountBeforeAnyLookup(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":0}]`}
	out := oh.RunMain(t, main, reconcileBody)
	if !strings.Contains(out, `"code":"ACCOUNT_UNFINISHED"`) {
		t.Fatalf("want ACCOUNT_UNFINISHED; got %s", out)
	}
	// MUTATION: the ownership check alone — an unfinished account spends the
	// namespace's paid upstream quota.
	if len(oh.Host.Queries) != 1 {
		t.Fatalf("nothing past the caller lookup; queries: %v", oh.Host.Queries)
	}
}

func TestReconcile_refusesAnotherAccountsTier(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`}
	out := oh.RunMain(t, main, reconcileBody)
	if !strings.Contains(out, `"code":"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN; got %s", out)
	}
	if len(oh.Host.Queries) != 1 {
		t.Fatalf("nothing past the caller lookup; queries: %v", oh.Host.Queries)
	}
}

// Fixture collections and wallet: no real address is named in code.
var (
	vipColl     = fixtureKey("vip-collection")
	premiumColl = fixtureKey("premium-collection")
	signInW     = fixtureKey("sign-in-wallet")
)

func fixtureKey(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	return base58(sum[:])
}

// base58 spells b in the Bitcoin alphabet (the test's own encoder, so a
// fixture never depends on the code it checks).
func base58(b []byte) string {
	const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	n := new(big.Int).SetBytes(b)
	out := ""
	mod := new(big.Int)
	for n.Sign() > 0 {
		n.DivMod(n, big.NewInt(58), mod)
		out = string(alphabet[mod.Int64()]) + out
	}
	for _, v := range b {
		if v != 0 {
			break
		}
		out = "1" + out
	}
	return out
}

func bothCollections() string {
	return `[{"collection":"` + premiumColl + `","tier":"PREMIUM"},{"collection":"` + vipColl + `","tier":"VIP"}]`
}

const (
	holds      = `{"status":200,"body":"{\"result\":{\"items\":[{}]}}"}`
	holdsNot   = `{"status":200,"body":"{\"result\":{\"items\":[]}}"}`
	heliusDown = `{"status":502,"body":""}`
	finished   = `[{"user_id":"user-1","is_active":1}]`
)

func rows(r string) string { return `{"rows":` + r + `}` }

// scripted: a finished caller, the given collections secret, its sign-in wallet
// and its stored preferences.
func scripted(collections, prefs string) {
	oh.ResetHost()
	oh.Host.CallerJWT = signInW
	oh.Host.Secrets["HELIUS_API_KEY"] = "k"
	if collections != "" {
		oh.Host.Secrets["NFT_TIER_COLLECTIONS"] = collections
	}
	oh.Host.QueryResults = []string{
		finished,
		rows(`[{"wallet_address":"` + signInW + `"}]`),
		rows(`[{"preferences":` + strconv.Quote(prefs) + `}]`),
		oh.NothingOwed,
	}
	// The budget's spend, then the commit.
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	oh.Host.ClockMs = oh.FakeNowMs()
}

// committedGrant reports whether any transaction wrote the grant (the budget's
// spend is a transaction of its own, never a write of the tier).
func committedGrant() bool {
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "UPDATE users SET preferences") {
			return true
		}
	}
	return false
}

// grant is a stored grant of `code` proved `ageMs` before the fake now.
func grant(code string, ageMs int64) string {
	return `{"nft_collection_type":"` + code + `","nft_verified_at":` + strconv.FormatInt(oh.FakeNowMs()-ageMs, 10) + `}`
}

const day = int64(24 * 60 * 60 * 1000)

// The NFT collection is an input of the tier other accounts cached.
// A reconcile that changes it tells them in the same commit; one that changes
// nothing writes nothing.
func TestReconcile_aChangedCollectionAnnouncesTheTierInTheSameCommit(t *testing.T) {
	scripted(bothCollections(), "")
	oh.Host.HTTPResults = []string{holds}
	out := oh.RunMain(t, main, reconcileBody)
	if !strings.Contains(out, `"reconciled":true`) {
		t.Fatalf("want a reconcile; got %s", out)
	}
	// MUTATION: the announcement outside the commit, or dropped — a contact's
	// chats list keeps the old badge until the app restarts.
	ops := oh.CommitWith(t, "UPDATE users SET preferences", "INSERT INTO fanout_owed", "INSERT INTO events")
	if !oh.TierChangedOwed(ops, "user-1") {
		t.Fatalf("the accounts related to user-1 are owed user.tier_changed; ops %v", ops)
	}
}

// An unchanged grant is written again with its new proof time (the
// grant counts 8 days from it), and announces nothing to related accounts.
func TestReconcile_anUnchangedCollectionRefreshesItsProofAndAnnouncesNothing(t *testing.T) {
	scripted(bothCollections(), grant("100", 3*day))
	oh.Host.HTTPResults = []string{holds}
	out := oh.RunMain(t, main, reconcileBody)
	if !strings.Contains(out, `"reconciled":false`) {
		t.Fatalf("want the code unchanged; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE users SET preferences", "INSERT INTO events")
	// MUTATION: the proof time not refreshed — a holder the client reconciles
	// daily still loses the tier 8 days after its first read.
	want := `"nft_verified_at":` + strconv.FormatInt(oh.FakeNowMs(), 10)
	if !strings.Contains(fmtArgs(ops), want) {
		t.Fatalf("the preferences carry the new proof time %s; ops %v", want, ops)
	}
	// MUTATION: every refresh announced — each holder's contacts re-read its tier daily.
	if oh.TierChangedOwed(ops, "user-1") {
		t.Fatalf("an unchanged tier is announced to nobody; ops %v", ops)
	}
}

// A grant whose proof ran out gave no tier: proved again, the tier is back, and
// the related accounts are told.
func TestReconcile_b48_anExpiredGrantProvedAgainIsAnnounced(t *testing.T) {
	scripted(bothCollections(), grant("100", 8*day))
	oh.Host.HTTPResults = []string{holds}
	oh.RunMain(t, main, reconcileBody)
	ops := oh.CommitWith(t, "UPDATE users SET preferences")
	if !oh.TierChangedOwed(ops, "user-1") {
		t.Fatalf("the tier came back: related accounts are told; ops %v", ops)
	}
}

func fmtArgs(ops []oh.TxOp) string {
	out := ""
	for _, op := range ops {
		for _, a := range op.Args {
			if s, ok := a.(string); ok {
				out += s + "\n"
			}
		}
	}
	return out
}

// The collections are the owner's secret, never code.

func TestReconcile_b48_theTierIsTheHighestTheSecretGrantsForTheSignInWallet(t *testing.T) {
	scripted(bothCollections(), "")
	// VIP is asked first whatever the secret's order (PREMIUM is listed first); held → no PREMIUM lookup.
	oh.Host.HTTPResults = []string{holds}
	out := oh.RunMain(t, main, reconcileBody)
	// MUTATION: the secret's order scanned as written — a VIP holder pays a
	// PREMIUM lookup first, and the one scripted answer goes to it.
	if !strings.Contains(out, `"tier_type":"100"`) || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("want VIP after one lookup; got %s %v", out, oh.Host.HTTPCalls)
	}
	first := oh.Host.HTTPCalls[0].Body
	// MUTATION: another wallet asked about — the tier of whatever address a row names.
	if !strings.Contains(first, `"ownerAddress":"`+signInW+`"`) {
		t.Fatalf("the sign-in wallet is the one asked about: %s", first)
	}
	if !strings.Contains(first, `"collection","`+vipColl+`"`) {
		t.Fatalf("the VIP collection of the secret is asked about: %s", first)
	}
	// The wallet read is the sign-in wallet's alone.
	var walletSQL string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM wallets") {
			walletSQL = q.Query
		}
	}
	if !strings.Contains(walletSQL, "chain_type = 'SOL'") || !strings.Contains(walletSQL, "is_primary = 1") {
		t.Fatalf("the sign-in wallet alone: %s", walletSQL)
	}
}

func TestReconcile_b48_aPremiumCollectionGrantsPremium(t *testing.T) {
	scripted(bothCollections(), "")
	// The order of the lookups is the secret's; answer by collection.
	oh.Host.HTTPResults = nil
	out := runAnswering(t, map[string]string{vipColl: holdsNot, premiumColl: holds})
	if !strings.Contains(out, `"tier_type":"700"`) {
		t.Fatalf("want PREMIUM; got %s", out)
	}
}

func TestReconcile_b48_aCollectionTheSecretNoLongerNamesGrantsNothing(t *testing.T) {
	// The owner removed the VIP collection: the holder's next reconcile drops it.
	scripted(`[{"collection":"`+premiumColl+`","tier":"PREMIUM"}]`, `{"nft_collection_type":"100"}`)
	out := runAnswering(t, map[string]string{premiumColl: holdsNot})
	if !strings.Contains(out, `"reconciled":true`) || !strings.Contains(out, `"tier_type":""`) {
		t.Fatalf("want the tier removed; got %s", out)
	}
	for _, c := range oh.Host.HTTPCalls {
		if strings.Contains(c.Body, vipColl) {
			t.Fatalf("a collection the secret does not name is never asked about: %s", c.Body)
		}
	}
}

func TestReconcile_b48_anEmptyListGrantsNothingAndAsksNoUpstream(t *testing.T) {
	scripted(`[]`, `{"nft_collection_type":"700"}`)
	// No wallet read and no Helius call: the reads are the caller, the preferences.
	oh.Host.QueryResults = []string{finished, rows(`[{"preferences":"{\"nft_collection_type\":\"700\"}"}]`), oh.NothingOwed}
	out := oh.RunMain(t, main, reconcileBody)
	// MUTATION: an empty list read as misconfigured — the owner cannot turn every NFT tier off.
	if !strings.Contains(out, `"reconciled":true`) || !strings.Contains(out, `"tier_type":""`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want the tier removed with no upstream call; got %s %v", out, oh.Host.HTTPCalls)
	}
}

func TestReconcile_b48_anUnsetOrMalformedSecretIsRefusedByNameBeforeUpstream(t *testing.T) {
	for want, secret := range map[string]string{
		oh.ReasonNftTierCollectionsMissing:   "",
		oh.ReasonNftTierCollectionsMalformed: `[{"collection":"` + vipColl + `","tier":"GOLD"}]`,
	} {
		scripted(secret, "")
		out := oh.RunMain(t, main, reconcileBody)
		// MUTATION: an unset secret read as an empty list — every holder dropped to Free.
		if !strings.Contains(out, `"code":"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, want) ||
			len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want NAMESPACE_MISCONFIGURED by name, nothing asked or written; got %s", want, out)
		}
	}
}

func TestReconcile_b48_anUnreadableHigherCollectionNeverDowngrades(t *testing.T) {
	scripted(bothCollections(), grant("100", 2*day))
	// VIP cannot be read, PREMIUM is held: the answer is unknown, not PREMIUM.
	out := runAnswering(t, map[string]string{vipColl: heliusDown, premiumColl: holds})
	// MUTATION: the first match taken — a Helius blip demotes a VIP holder.
	if !strings.Contains(out, `"retryable":true`) || committedGrant() {
		t.Fatalf("want a retryable refusal and no write; got %s %v", out, oh.Host.TxOps)
	}
}

func TestReconcile_b48_anUnreadableLowerCollectionDoesNotHoldBackVip(t *testing.T) {
	scripted(bothCollections(), "")
	out := runAnswering(t, map[string]string{vipColl: holds, premiumColl: heliusDown})
	if !strings.Contains(out, `"tier_type":"100"`) {
		t.Fatalf("want VIP; got %s", out)
	}
}

func TestReconcile_b48_aMissingSignInWalletIsNamedNotReadAsNoNft(t *testing.T) {
	scripted(bothCollections(), `{"nft_collection_type":"100"}`)
	oh.Host.QueryResults[1] = rows(`[]`)
	out := oh.RunMain(t, main, reconcileBody)
	// MUTATION: no wallet read as "holds nothing" — the tier removed on a missing row.
	if !strings.Contains(out, `"code":"NOT_FOUND"`) || committedGrant() {
		t.Fatalf("want NOT_FOUND and no write; got %s", out)
	}
}

// The account's own budget, charged after the caller and the
// collections, before the sign-in wallet read and any Helius call.
func TestReconcile_pastTheBudgetIsRateLimitedByName_andAsksNoUpstream(t *testing.T) {
	scripted(bothCollections(), "")
	over := `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
	oh.Host.TxResults = []string{over}
	var stamps []map[string]interface{}
	for i := 0; i < oh.NftReconcilesPerHour; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": oh.FakeNowMs() - 1800000 + int64(i)*1000})
	}
	oh.Host.BatchResults = []string{oh.BatchOf(stamps, []map[string]interface{}{{"hour_limit": oh.NftReconcilesPerHour}})}
	out := oh.RunMain(t, main, reconcileBody)
	// MUTATION: the budget not asked — a looping client spends the namespace's Helius key.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonNftReconcileBudget) ||
		!strings.Contains(out, `"retry_after":1800`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("over the budget is RATE_LIMITED nft_reconcile_budget with retry_after; got %s", out)
	}
	// MUTATION: the budget charged after the wallet read or the scan.
	if len(oh.Host.HTTPCalls) != 0 || committedGrant() {
		t.Fatalf("nothing asked upstream, nothing written; got %v %v", oh.Host.HTTPCalls, oh.Host.TxOps)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM wallets") && strings.Contains(q.Query, "is_primary = 1") {
			t.Fatal("the sign-in wallet is not read past the budget")
		}
	}
}

func TestReconcile_everyCallIsChargedToTheAccountsOwnKey(t *testing.T) {
	scripted(bothCollections(), "")
	oh.Host.HTTPResults = []string{holds}
	oh.RunMain(t, main, reconcileBody)
	// MUTATION: no spend, or another key — the budget counts nothing, or another budget's calls.
	if len(oh.Host.TxOps) < 1 || !strings.Contains(oh.Host.TxOps[0], "user_lookups") ||
		!strings.Contains(oh.Host.TxOps[0], oh.NftReconcileBudgetRowKey("user-1")) {
		t.Fatalf("the first transaction spends the account's nft-reconcile budget; got %v", oh.Host.TxOps)
	}
}

func TestReconcile_anUnsetSecretIsRefusedBeforeTheBudget(t *testing.T) {
	scripted("", "")
	oh.RunMain(t, main, reconcileBody)
	// MUTATION: the budget charged before the collections read — a misconfigured
	// namespace spends every account's budget on refusals.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a refusal before the budget charges nothing; got %v", oh.Host.TxOps)
	}
}

// runAnswering runs main with each Helius call answered by the collection it
// names (the scan's order is the code's, the answer the chain's).
func runAnswering(t *testing.T, byCollection map[string]string) string {
	t.Helper()
	oh.Host.HTTPResponder = func(body string) string {
		for coll, resp := range byCollection {
			if strings.Contains(body, coll) {
				return resp
			}
		}
		t.Fatalf("an unexpected upstream call: %s", body)
		return ""
	}
	return oh.RunMain(t, main, reconcileBody)
}
