//go:build !wasip1

// Nft-verify relays under the paid Helius key. It
// relays one thing — the signed-in wallet's own NFTs, one page — charged to
// that wallet, from a bounded body read by exact key and re-serialised. It
// names no collection: which grants a tier is nft-reconcile's secret.
package main

import (
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	me = "9JEsuEeRpxrJyFVkx1RRXBTG7V6zTeApr33nGrBpcYt3"
	// The scan's one budget commit: the stale prune, the two
	// keys' prunes, and the pair spend — two rows (the wallet's and the pool's
	// or the account's) or none.
	spentTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0},` +
		`{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":2}]}`
	overTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0},` +
		`{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
	// noRows: one key's stamps of the day, read to say when both have room.
	noRows   = `{"rows":[]}`
	scanBody = `{"jsonrpc":"2.0","id":"own-nfts","method":"getAssetsByOwner",` +
		`"params":{"ownerAddress":"` + me + `","page":1,"limit":1000,` +
		`"displayOptions":{"showFungible":false,"showCollectionMetadata":true}}}`
)

// signedIn scripts a session whose wallet is `me`, a budget with room and a
// Helius answer.
func signedIn() {
	oh.ResetHost()
	oh.Host.CallerJWT = me
	// The wallet is no account yet (onboarding): its scan is charged to the
	// wallet and to the unfinished pool, both or neither.
	oh.Host.QueryResults = []string{`[]`}
	oh.Host.TxResults = []string{spentTx}
	oh.Host.Secrets["HELIUS_API_KEY"] = "test-key"
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{\"result\":{\"items\":[]}}"}`}
}

func answer(t *testing.T, in string) oh.RawResponse {
	t.Helper()
	oh.RunMain(t, main, in)
	if len(oh.Host.RawResponses) != 1 {
		t.Fatalf("want one answer, got %v", oh.Host.RawResponses)
	}
	return oh.Host.RawResponses[0]
}

func TestNFTVerify_theScanOfOnesOwnWalletIsRelayedAndCharged(t *testing.T) {
	signedIn()
	r := answer(t, scanBody)
	if r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("want one relayed call, got %d %v", r.Status, oh.Host.HTTPCalls)
	}
	// MUTATION: the budget dropped — no row is charged to the wallet.
	// MUTATION: two commits — the wallet's unit spent before the pool is asked.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "nftverify:"+me) ||
		!strings.Contains(oh.Host.TxOps[0], oh.NFTVerifyUnfinishedPoolKey) {
		t.Fatalf("one commit charging the wallet's scan budget and the pool's, got %v", oh.Host.TxOps)
	}
}

func TestNFTVerify_noSessionIsRefusedBeforeUpstream(t *testing.T) {
	signedIn()
	oh.Host.CallerJWT = ""
	// MUTATION: the caller check dropped — anyone with an invoke grant relays
	// under the key, charged to nobody.
	r := answer(t, scanBody)
	if r.Status != 401 || !strings.Contains(r.Body, `"code":"AUTH_REQUIRED"`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 401 AUTH_REQUIRED and no upstream call, got %d %s %v", r.Status, r.Body, oh.Host.HTTPCalls)
	}
}

func TestNFTVerify_overBudgetIsRateLimitedBeforeUpstream(t *testing.T) {
	signedIn()
	oh.Host.TxResults = []string{overTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.QueryResults = append(oh.Host.QueryResults, noRows, noRows)
	r := answer(t, scanBody)
	if r.Status != 429 || !strings.Contains(r.Body, `"code":"RATE_LIMITED"`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 429 and no upstream call, got %d %s %v", r.Status, r.Body, oh.Host.HTTPCalls)
	}
}

func TestNFTVerify_anythingButTheOwnScanIsRefusedBeforeUpstream(t *testing.T) {
	cases := map[string]string{
		// MUTATION: the method read through a struct field — a second,
		// differently-cased key passes getProgramAccounts as searchAssets.
		"differently cased method": `{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","Method":"getAssetsByOwner","params":{}}`,
		"another method":           strings.Replace(scanBody, "getAssetsByOwner", "searchAssets", 1),
		// MUTATION: the owner not held to the caller — any wallet scanned under our key.
		"another wallet": strings.Replace(scanBody, me, "So11111111111111111111111111111111111111112", 1),
		// MUTATION: the display options not held — the relay lists fungible balances too.
		"fungibles shown":        strings.Replace(scanBody, `"showFungible":false`, `"showFungible":true`, 1),
		"another display option": strings.Replace(scanBody, `"showCollectionMetadata":true`, `"showCollectionMetadata":true,"showNativeBalance":true`, 1),
		"no display options":     strings.Replace(scanBody, `,"displayOptions":{"showFungible":false,"showCollectionMetadata":true}`, ``, 1),
		"another param":          strings.Replace(scanBody, `"page":1`, `"page":1,"sortBy":{"sortBy":"created"}`, 1),
		"cased param":            strings.Replace(scanBody, `"ownerAddress"`, `"OwnerAddress"`, 1),
		"a page too large":       strings.Replace(scanBody, `"limit":1000`, `"limit":5000`, 1),
		"a batch":                `[` + scanBody + `]`,
		"no params":              `{"jsonrpc":"2.0","id":1,"method":"getAssetsByOwner"}`,
	}
	for name, body := range cases {
		signedIn()
		r := answer(t, body)
		if r.Status != 403 || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want 403, nothing charged, no upstream call; got %d %s", name, r.Status, r.Body)
		}
	}
}

func TestNFTVerify_aDuplicateOwnerGoesUpstreamAsChecked(t *testing.T) {
	signedIn()
	// The last key wins in the parse, and the re-serialised body carries that
	// one alone. MUTATION: the original bytes forwarded — the node may read the
	// first ownerAddress, one never checked.
	body := strings.Replace(scanBody, `"ownerAddress":"`+me+`"`,
		`"ownerAddress":"So11111111111111111111111111111111111111112","ownerAddress":"`+me+`"`, 1)
	if r := answer(t, body); r.Status != 200 || len(oh.Host.HTTPCalls) != 1 {
		t.Fatalf("relayed as checked, got %d %s", r.Status, r.Body)
	}
	if sent := oh.Host.HTTPCalls[0].Body; strings.Contains(sent, "So1111") || strings.Count(sent, "ownerAddress") != 1 {
		t.Fatalf("upstream carries only what was checked: %s", sent)
	}
}

func TestNFTVerify_aBodyAboveTheCapIsRefused(t *testing.T) {
	signedIn()
	// MUTATION: the size check dropped — a body of any size is parsed and relayed.
	r := answer(t, strings.Replace(scanBody, `"id":"`, `"id":"`+strings.Repeat("x", maxBodyBytes), 1))
	if r.Status != 413 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 413, got %d %s", r.Status, r.Body)
	}
}

// A scan records its minute, never its millisecond, and
// prunes the stale stamps of wallets that never scan again.
func TestNFTVerify_recordsTheMinuteAndPrunesStaleWallets(t *testing.T) {
	signedIn()
	oh.Host.ClockMs = oh.FakeNowMs() + 12_345 // inside a minute, never on its edge
	if r := answer(t, scanBody); r.Status != 200 {
		t.Fatalf("relayed, got %d", r.Status)
	}
	// MUTATION: the prune dropped — a fresh keypair's rows stay for good.
	if !strings.Contains(oh.Host.TxOps[0], `'nftverify:' AND caller_user_id \u003c 'nftverify;'`) {
		t.Fatalf("one bounded prune of stale scan stamps, in the spend's commit, got %v", oh.Host.TxOps)
	}
	// MUTATION: the stamp in milliseconds — when the wallet scanned, to the ms.
	minute := (oh.FakeNowMs() + 12_345) / 60000 * 60000
	if !strings.Contains(oh.Host.TxOps[0], `"args":[`+strconv.FormatInt(minute, 10)+`,"nftverify:`+me+`",`) {
		t.Fatalf("the row records the minute %d: %s", minute, oh.Host.TxOps[0])
	}
}

func TestNFTVerify_aFailedBudgetCommitIsAStorageErrorNotARelay(t *testing.T) {
	signedIn()
	oh.Host.TxResults = nil
	// MUTATION: the failure ignored — the scan relays with its budget unknown.
	if r := answer(t, scanBody); r.Status != 503 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 503 and no upstream call, got %d %s", r.Status, r.Body)
	}
}

// A wallet is a free keypair, so the scan has two bounds a fresh
// keypair cannot multiply — the wallet's own, cut to the honest need (8 an hour,
// 16 a day), and one pool every wallet with no finished account shares (600 an
// hour). A finished account's scan is charged to its account's Helius budget,
// the one rpc-solana and rpc-solana-http spend, and never to the pool.

func TestNFTVerify_c1347_theWalletsOwnBudgetIsTheHonestNeed(t *testing.T) {
	signedIn()
	answer(t, scanBody)
	// MUTATION: the old 20 / 60 — a fresh keypair gets a day of scans.
	if oh.NFTVerifyRequestsPerHour != 8 || !strings.Contains(oh.Host.TxOps[0], `"nftverify:`+me+`",`) ||
		!strings.Contains(oh.Host.TxOps[0], `,8,`) || !strings.Contains(oh.Host.TxOps[0], `,16,`) {
		t.Fatalf("the wallet's budget is 8 an hour, 16 a day: %s", oh.Host.TxOps[0])
	}
}

func TestNFTVerify_c1347_aWalletWithNoFinishedAccountSharesOnePool(t *testing.T) {
	for _, identity := range []string{`[]`, `[{"user_id":"alice","is_active":0}]`} {
		var pools []string
		for _, wallet := range []string{me, "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"} {
			signedIn()
			oh.Host.CallerJWT = wallet
			oh.Host.QueryResults = []string{identity}
			body := strings.Replace(scanBody, me, wallet, 1)
			if r := answer(t, body); r.Status != 200 {
				t.Fatalf("relayed, got %d %s", r.Status, r.Body)
			}
			pools = append(pools, oh.Host.TxOps[0])
		}
		// MUTATION: the pool keyed by the wallet — every fresh keypair a pool of
		// its own, and the Helius key is a farm's.
		for _, p := range pools {
			if !strings.Contains(p, `"`+oh.NFTVerifyUnfinishedPoolKey+`",`) || !strings.Contains(p, `,600,`) {
				t.Fatalf("%s: one pool of 600 an hour for every unfinished wallet: %s", identity, p)
			}
		}
	}
}

func TestNFTVerify_c1347_aDrainedPoolRefusesAnUnfinishedWalletBeforeUpstream(t *testing.T) {
	signedIn()
	oh.Host.TxResults = []string{overTx}
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.QueryResults = append(oh.Host.QueryResults, noRows, noRows)
	r := answer(t, scanBody)
	// MUTATION: the pool's refusal read as allowed.
	if r.Status != 429 || !strings.Contains(r.Body, `"retry_after":`) || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 429 with retry_after and no upstream call, got %d %s", r.Status, r.Body)
	}
}

func TestNFTVerify_c1347_aFinishedAccountIsChargedItsHeliusBudgetNeverThePool(t *testing.T) {
	signedIn()
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`}
	r := answer(t, scanBody)
	if r.Status != 200 || len(oh.Host.TxOps) != 1 {
		t.Fatalf("relayed after one commit of both charges, got %d %v", r.Status, oh.Host.TxOps)
	}
	// MUTATION: a finished account charged to the pool — a drained pool stops a
	// member's avatar reset, and the pool counts members' scans.
	if strings.Contains(oh.Host.TxOps[0], `"`+oh.NFTVerifyUnfinishedPoolKey+`"`) ||
		!strings.Contains(oh.Host.TxOps[0], `"`+oh.RelayBudgetRowKey("alice", oh.RelayHelius)+`",`) {
		t.Fatalf("the account's Helius budget, never the pool: %s", oh.Host.TxOps[0])
	}
}

// The wallet and the pool are charged in ONE statement, two
// rows or none, so a refusal by either spends nothing of the other: a drained
// pool burns no honest wallet's 8 an hour, and a wallet past its own bound
// drains nothing of the pool.
func TestNFTVerify_sv6_theWalletAndThePoolAreChargedTogetherOrNotAtAll(t *testing.T) {
	signedIn()
	answer(t, scanBody)
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("one commit, got %v", oh.Host.TxOps)
	}
	spends := strings.Count(oh.Host.TxOps[0], "INSERT INTO user_lookups")
	// MUTATION: a statement per key — the first lands when the second is refused.
	if spends != 1 || !strings.Contains(oh.Host.TxOps[0], "UNION ALL") {
		t.Fatalf("one statement records both rows: %s", oh.Host.TxOps[0])
	}
	signedIn()
	oh.Host.TxResults = []string{overTx}
	oh.Host.QueryResults = append(oh.Host.QueryResults, noRows, noRows)
	if r := answer(t, scanBody); r.Status != 429 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 429, got %d %s", r.Status, r.Body)
	}
}

func TestNFTVerify_c1347_anUnreadableCallerOrBudgetIsAStorageErrorNeverARelay(t *testing.T) {
	signedIn()
	oh.Host.QueryResults = nil // the identity read fails
	if r := answer(t, scanBody); r.Status != 503 || !strings.Contains(r.Body, "STORAGE_ERROR") ||
		len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
		// MUTATION: a failed read taken for "no account" (the pool) or for a
		// finished one — either is a guess.
		t.Fatalf("want 503 and nothing spent or relayed, got %d %s %v", r.Status, r.Body, oh.Host.TxOps)
	}
	signedIn()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`} // a short envelope
	// MUTATION: a malformed spend answer read as allowed.
	if r := answer(t, scanBody); r.Status != 503 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want 503 and no upstream call, got %d %s", r.Status, r.Body)
	}
}
