//go:build !wasip1

// nft-tier-sweep re-reads every NFT grant on the chain: a grant still
// held is proved again, one no longer held is removed and announced, and a read
// that cannot be judged writes nothing (the grant runs out by itself, never
// extended).
package main

import (
	"crypto/sha256"
	"encoding/json"
	"math/big"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	vipColl     = fixtureKey("vip-collection")
	premiumColl = fixtureKey("premium-collection")
	walletA     = fixtureKey("wallet-a")
	walletB     = fixtureKey("wallet-b")
)

func fixtureKey(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	n := new(big.Int).SetBytes(sum[:])
	out := ""
	mod := new(big.Int)
	for n.Sign() > 0 {
		n.DivMod(n, big.NewInt(58), mod)
		out = string(alphabet[mod.Int64()]) + out
	}
	for _, v := range sum {
		if v != 0 {
			break
		}
		out = "1" + out
	}
	return out
}

const (
	day        = int64(24 * 60 * 60 * 1000)
	holds      = `{"status":200,"body":"{\"result\":{\"items\":[{}]}}"}`
	holdsNot   = `{"status":200,"body":"{\"result\":{\"items\":[]}}"}`
	heliusDown = `{"status":502,"body":""}`
)

func bothCollections() string {
	return `[{"collection":"` + premiumColl + `","tier":"PREMIUM"},{"collection":"` + vipColl + `","tier":"VIP"}]`
}

func grant(code string, ageMs int64) string {
	return `{"nft_collection_type":"` + code + `","nft_verified_at":` + strconv.FormatInt(oh.FakeNowMs()-ageMs, 10) + `}`
}

// holderRow is a row of holdersSQL.
func holderRow(user, prefs string) string {
	g := strings.SplitAfter(prefs, `"nft_verified_at":`)
	at := "0"
	if len(g) == 2 {
		at = strings.TrimSuffix(g[1], "}")
	}
	return `{"user_id":"` + user + `","preferences":` + strconv.Quote(prefs) + `,"verified_at":` + at + `}`
}

func page(rows ...string) string { return `{"rows":[` + strings.Join(rows, ",") + `]}` }

func wallet(w string) string { return `{"rows":[{"wallet_address":"` + w + `"}]}` }

func setup(collections string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.Secrets["HELIUS_API_KEY"] = "k"
	if collections != "" {
		oh.Host.Secrets["NFT_TIER_COLLECTIONS"] = collections
	}
	oh.Host.TxAutoWhenEmpty = true
}

// answering: each Helius call answered by the wallet and the collection it names.
func answering(t *testing.T, by map[string]string) {
	oh.Host.HTTPResponder = func(body string) string {
		for k, resp := range by {
			parts := strings.SplitN(k, "|", 2)
			if strings.Contains(body, parts[0]) && strings.Contains(body, parts[1]) {
				return resp
			}
		}
		t.Fatalf("an unexpected upstream call: %s", body)
		return ""
	}
}

// writes returns, per user, the preferences each commit wrote and whether it
// announced a tier change.
func writes(t *testing.T) map[string]struct {
	prefs     string
	announced bool
} {
	t.Helper()
	out := map[string]struct {
		prefs     string
		announced bool
	}{}
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		ops := batch.Ops
		for _, op := range ops {
			if strings.HasPrefix(strings.TrimSpace(op.SQL), "UPDATE users SET preferences") {
				user := op.Args[2].(string)
				out[user] = struct {
					prefs     string
					announced bool
				}{op.Args[0].(string), oh.TierChangedOwed(ops, user)}
			}
		}
	}
	return out
}

func TestSweep_keepsAHeldGrantWithANewProofAndRevokesASoldOne(t *testing.T) {
	setup(bothCollections())
	// a holds VIP (proved 7 days ago: oldest first), b sold its PREMIUM NFT.
	oh.Host.QueryResults = []string{
		page(holderRow("user-a", grant("100", 7*day)), holderRow("user-b", grant("700", 2*day))),
		wallet(walletA),
		wallet(walletB),
		oh.NothingOwed,
	}
	answering(t, map[string]string{
		walletA + "|" + vipColl:     holds,
		walletB + "|" + vipColl:     holdsNot,
		walletB + "|" + premiumColl: holdsNot,
	})
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"refreshed":1`) || !strings.Contains(out, `"changed":1`) || !strings.Contains(out, `"stop":"drained"`) {
		t.Fatalf("want one refreshed and one changed; got %s", out)
	}
	w := writes(t)
	// MUTATION: the kept grant not written again — a holder loses its tier 8
	// days after its first read although it still holds the NFT.
	if a := w["user-a"]; !strings.Contains(a.prefs, `"nft_verified_at":`+strconv.FormatInt(oh.FakeNowMs(), 10)) ||
		!strings.Contains(a.prefs, `"nft_collection_type":"100"`) || a.announced {
		t.Fatalf("a: the grant proved again, announced to nobody; got %+v", a)
	}
	// MUTATION: a sold NFT kept — the hole this sweep closes.
	if b := w["user-b"]; strings.Contains(b.prefs, "nft_") || !b.announced {
		t.Fatalf("b: the grant removed and the tier change announced; got %+v", b)
	}
	// The holders' read is the stale ones, oldest proof first.
	q := oh.Host.Queries[0]
	if !strings.Contains(q.Query, "ORDER BY verified_at, user_id") ||
		!strings.Contains(q.Args, strconv.FormatInt(oh.FakeNowMs()-staleMs, 10)) {
		t.Fatalf("the read takes the stale holders oldest first: %s %s", q.Query, q.Args)
	}
}

func TestSweep_aCollectionRemovedFromTheSecretStopsGranting(t *testing.T) {
	// The owner removed the VIP collection: its holder's grant goes at the next run.
	setup(`[{"collection":"` + premiumColl + `","tier":"PREMIUM"}]`)
	oh.Host.QueryResults = []string{page(holderRow("user-a", grant("100", day))), wallet(walletA), oh.NothingOwed}
	answering(t, map[string]string{walletA + "|" + premiumColl: holdsNot})
	oh.RunMain(t, main, `{}`)
	if a := writes(t)["user-a"]; strings.Contains(a.prefs, "nft_") || !a.announced {
		t.Fatalf("the grant removed and announced; got %+v", a)
	}
	for _, c := range oh.Host.HTTPCalls {
		if strings.Contains(c.Body, vipColl) {
			t.Fatalf("a collection the secret does not name is never asked about: %s", c.Body)
		}
	}
}

func TestSweep_anEmptyListRemovesEveryGrantWithoutAnUpstreamCall(t *testing.T) {
	setup(`[]`)
	oh.Host.Secrets["HELIUS_API_KEY"] = ""
	oh.Host.QueryResults = []string{page(holderRow("user-a", grant("700", day))), oh.NothingOwed}
	out := oh.RunMain(t, main, `{}`)
	if a := writes(t)["user-a"]; strings.Contains(a.prefs, "nft_") || !a.announced || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("removed with no call; got %+v %s", a, out)
	}
}

// A Helius failure writes nothing: the grant keeps its old proof, and runs out
// 8 days from it — never extended by a read that proved nothing.
func TestSweep_aHeliusFailureKeepsTheOldGrantUntilItsProofRunsOut(t *testing.T) {
	setup(bothCollections())
	prefs := grant("100", 7*day)
	oh.Host.QueryResults = []string{page(holderRow("user-a", prefs)), wallet(walletA)}
	answering(t, map[string]string{walletA + "|" + vipColl: heliusDown, walletA + "|" + premiumColl: holds})
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the PREMIUM found written (a demotion on a blip), or the old
	// grant written with a new proof time (extended on a read that proved nothing).
	if len(oh.Host.TxOps) != 0 || !strings.Contains(out, `"unknown":1`) {
		t.Fatalf("want nothing written; got %s %v", out, oh.Host.TxOps)
	}
	// The grant still counts today, and stops counting 8 days from its proof.
	if oh.NftTierAt(prefs, oh.FakeNowMs()) != "VIP" || oh.NftTierAt(prefs, oh.FakeNowMs()+day) != "" {
		t.Fatal("the kept grant counts until its 8 days run out, and not after")
	}
}

func TestSweep_aMissingSignInWalletIsSaidAndWritesNothing(t *testing.T) {
	setup(bothCollections())
	oh.Host.QueryResults = []string{page(holderRow("user-a", grant("100", day))), `{"rows":[]}`}
	out := oh.RunMain(t, main, `{}`)
	if len(oh.Host.TxOps) != 0 || len(oh.Host.HTTPCalls) != 0 || !strings.Contains(out, `"no_wallet":1`) {
		t.Fatalf("want nothing asked or written; got %s", out)
	}
}

func TestSweep_anUnsetSecretIsRefusedByNameBeforeAnything(t *testing.T) {
	setup("")
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: an unset secret read as an empty list — every holder dropped to Free.
	if !strings.Contains(out, oh.ReasonNftTierCollectionsMissing) || len(oh.Host.Queries) != 0 {
		t.Fatalf("want NAMESPACE_MISCONFIGURED before any read; got %s", out)
	}
}

// Bounded: the run stops beginning accounts once their calls no longer fit its
// budget, and the rest wait for the next run (they are still the oldest).
func TestSweep_stopsAtItsCallBudget(t *testing.T) {
	setup(bothCollections())
	rows := []string{}
	for i := 0; i < pageSize; i++ {
		rows = append(rows, holderRow("user-"+strconv.Itoa(100+i), grant("700", 3*day)))
	}
	oh.Host.QueryResults = []string{page(rows...)}
	for i := 0; i < pageSize; i++ {
		oh.Host.QueryResults = append(oh.Host.QueryResults, wallet(walletA))
	}
	oh.Host.QueryResults = append(oh.Host.QueryResults, page(rows...))
	for i := 0; i < pageSize; i++ {
		oh.Host.QueryResults = append(oh.Host.QueryResults, wallet(walletA))
	}
	// Each account costs two calls (holds no VIP, holds PREMIUM).
	answering(t, map[string]string{walletA + "|" + vipColl: holdsNot, walletA + "|" + premiumColl: holds})
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: no budget — the run spends the namespace's Helius key on every holder at once.
	if len(oh.Host.HTTPCalls) != maxCallsPerRun || !strings.Contains(out, `"stop":"calls"`) {
		t.Fatalf("want %d calls and a stop at the budget; got %d, %s", maxCallsPerRun, len(oh.Host.HTTPCalls), out)
	}
}

func TestSweep_stopsAtItsTime(t *testing.T) {
	setup(bothCollections())
	// a's lookup takes 45 s: b may not be begun past lastStartMs (40 s).
	oh.Host.HTTPTakesMs = 45 * 1000
	oh.Host.QueryResults = []string{
		page(holderRow("user-a", grant("100", day)), holderRow("user-b", grant("100", day))),
		wallet(walletA),
	}
	answering(t, map[string]string{walletA + "|" + vipColl: holds})
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: no time bound — the run is killed by its timeout mid-account.
	if !strings.Contains(out, `"stop":"time"`) || !strings.Contains(out, `"read":1`) {
		t.Fatalf("want a stop at the run's time after one account; got %s", out)
	}
}
