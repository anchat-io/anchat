package oramahost

import (
	"encoding/json"
	"sort"
	"strconv"
)

// THE NFT GRANT IS BOUNDED IN TIME.
//
// The tier an NFT grants is written by a chain read of the account's sign-in
// wallet (nft-reconcile, nft-tier-sweep) into users.preferences: the tier's code
// (`nft_collection_type`, NftTierCode) and WHEN that read proved it
// (`nft_verified_at`, unix milliseconds). A grant counts only while its proof is
// younger than NftVerifiedForMs: a sold NFT, or a collection the owner removed
// from NFT_TIER_COLLECTIONS, used to keep its tier until the client asked for a
// reconcile, and a modified client never asks. Now the server re-reads every
// holder every day (nft-tier-sweep), and a grant nobody could prove for 8 days
// stops granting by itself. A failed chain read writes nothing: it never takes a
// tier away and never extends one.
//
// NftTierAt is the ONE rule every tier read applies to a stored grant (ResolveTier,
// ResolveTierStrict, ResolveTiersStrict, ResolveTiersForUsers, through nftTier);
// the device's mirror is getNftCollectionType (src/features/subscription/tier.ts,
// NFT_VERIFIED_FOR_MS), held equal by tests/specs/nft-tier-freshness.test.ts.
// A grant written before this rule carries no proof time and grants nothing until
// its next read (the sweep's first run, or the owner's reconcile).

// NftVerifiedForMs is how long a chain read's proof of an NFT grant counts: 8 days.
// The sweep re-reads each holder daily (NftSweepStaleMs), so a holder whose reads
// succeed never comes near it; it is the bound for a holder nobody could read.
const NftVerifiedForMs = 8 * 24 * 60 * 60 * 1000

// The keys of the grant in users.preferences.
const (
	nftCodeKey       = "nft_collection_type"
	nftVerifiedAtKey = "nft_verified_at"
)

// nftGrant is the stored grant: the tier's code ("" none) and its proof time (0 none).
type nftGrant struct {
	Code       string
	VerifiedAt int64
}

// readNftGrant reads the grant from the preferences blob. A blob that is not
// JSON, a code that is not one of the two, or a proof time that is not a whole
// number of milliseconds is no grant / no proof.
func readNftGrant(preferences string) nftGrant {
	var g nftGrant
	if preferences == "" {
		return g
	}
	var p map[string]interface{}
	if err := json.Unmarshal([]byte(preferences), &p); err != nil {
		return g
	}
	if v, ok := p[nftCodeKey].(string); ok && (v == "100" || v == "700") {
		g.Code = v
	}
	if v, ok := p[nftVerifiedAtKey].(float64); ok && v > 0 && v == float64(int64(v)) {
		g.VerifiedAt = int64(v)
	}
	return g
}

// tierOfNftCode is the tier a stored code names, "" for none.
func tierOfNftCode(code string) string {
	switch code {
	case "100":
		return "VIP"
	case "700":
		return "PREMIUM"
	}
	return ""
}

// NftTierAt is the tier the account's stored NFT grant gives at `nowMs`: its
// tier while the chain read that proved it is younger than NftVerifiedForMs,
// "" otherwise (no grant, no proof time, or a proof that ran out).
func NftTierAt(preferences string, nowMs int64) string {
	g := readNftGrant(preferences)
	if g.Code == "" || g.VerifiedAt == 0 || nowMs-g.VerifiedAt >= NftVerifiedForMs {
		return ""
	}
	return tierOfNftCode(g.Code)
}

// nftTier is NftTierAt now: the NFT input of every tier read (rpc.go).
func nftTier(preferences string) string {
	return NftTierAt(preferences, NowMillis())
}

// NftGrantPreferences is the preferences blob with the grant set to `code`,
// proved at `verifiedAtMs` — or both keys removed when code is "". Every other
// key is kept. A blob that is not a JSON object starts afresh: the grant's keys
// are the only ones the server writes there.
func NftGrantPreferences(preferences, code string, verifiedAtMs int64) string {
	p := map[string]interface{}{}
	if preferences != "" {
		if err := json.Unmarshal([]byte(preferences), &p); err != nil || p == nil {
			p = map[string]interface{}{}
		}
	}
	if code == "" {
		delete(p, nftCodeKey)
		delete(p, nftVerifiedAtKey)
	} else {
		p[nftCodeKey] = code
		p[nftVerifiedAtKey] = verifiedAtMs
	}
	out, err := json.Marshal(p)
	if err != nil {
		// A map of strings and numbers always marshals; reaching this is a bug.
		panic("NftGrantPreferences: " + err.Error())
	}
	return string(out)
}

// ---------------------------------------------------------------------------
// The chain read (shared by nft-reconcile and nft-tier-sweep).
// ---------------------------------------------------------------------------

// nftTierRank orders the tiers a collection may grant.
func nftTierRank(tier string) int {
	switch tier {
	case "VIP":
		return 2
	case "PREMIUM":
		return 1
	}
	return 0
}

// NftScan is one chain read of a wallet against the namespace's collections.
type NftScan struct {
	// Known is false when a collection that grants MORE than what was found
	// could not be read: the answer is unknown, and nothing may be written.
	Known bool
	// Tier is the highest tier the wallet holds ("" none), when Known.
	Tier string
	// Calls is how many upstream lookups the read made.
	Calls int
}

// HeliusURL is the DAS endpoint for the namespace's key.
func HeliusURL(apiKey string) string {
	return "https://mainnet.helius-rpc.com/?api-key=" + apiKey
}

// ScanNftTier reads, on the chain, the highest tier `wallet` holds among
// `collections`: VIP collections first (a VIP holder costs no PREMIUM lookup),
// and a collection that could not be read and grants more than what was found
// makes the answer unknown — never read as "not held". An empty list asks
// nothing and is known: no tier.
func ScanNftTier(heliusURL, wallet string, collections []NftTierCollection) NftScan {
	ordered := append([]NftTierCollection(nil), collections...)
	sort.SliceStable(ordered, func(i, j int) bool {
		return nftTierRank(ordered[i].Tier) > nftTierRank(ordered[j].Tier)
	})
	scan := NftScan{}
	unreadAbove := 0
	for _, c := range ordered {
		if nftTierRank(c.Tier) <= nftTierRank(scan.Tier) {
			continue // already holds this tier or a higher one
		}
		scan.Calls++
		owns, errd := walletOwnsCollection(heliusURL, wallet, c.Collection)
		if errd {
			if r := nftTierRank(c.Tier); r > unreadAbove {
				unreadAbove = r
			}
			continue
		}
		if owns {
			scan.Tier = c.Tier
		}
	}
	scan.Known = unreadAbove <= nftTierRank(scan.Tier)
	if !scan.Known {
		scan.Tier = ""
	}
	return scan
}

// walletOwnsCollection asks Helius searchAssets whether `wallet` owns at least
// one asset in `collectionMint`. Returns (owns, errored). errored=true on any
// transport/status/parse failure so the caller never reads it as "no NFT".
func walletOwnsCollection(heliusURL, wallet, collectionMint string) (bool, bool) {
	body := `{"jsonrpc":"2.0","id":"nft-scan","method":"searchAssets","params":{` +
		`"ownerAddress":"` + wallet + `","grouping":["collection","` + collectionMint + `"],` +
		`"page":1,"limit":1}}`
	resp := HTTPFetch("POST", heliusURL,
		map[string]string{"Content-Type": "application/json"}, body)
	if resp.Status != 200 {
		return false, true
	}
	var parsed struct {
		Result struct {
			Items []json.RawMessage `json:"items"`
		} `json:"result"`
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal([]byte(resp.Body), &parsed); err != nil {
		return false, true
	}
	if len(parsed.Error) > 0 && string(parsed.Error) != "null" {
		return false, true
	}
	return len(parsed.Result.Items) > 0, false
}

// The reasons a sign-in wallet cannot be read for a chain read.
const (
	ReasonSignInWalletMissing   = "sign_in_wallet_missing"
	ReasonSignInWalletNotSolana = "sign_in_wallet_not_solana"
)

// signInWalletSQL reads the account's sign-in wallet: its one SOL row, the
// primary one (user-create writes it from the JWT subject; no receive address
// is SOL).
const signInWalletSQL = `SELECT wallet_address FROM wallets
		 WHERE user_id = ? AND chain_type = 'SOL' AND is_primary = 1 AND deleted_at IS NULL`

// SignInWallet reads the account's sign-in wallet. err is a failed read;
// reason names a wallet that is not on record or not a Solana key (both ""
// when the wallet is returned).
func SignInWallet(userID string) (wallet, reason string, err error) {
	var wallets []struct {
		WalletAddress string `json:"wallet_address"`
	}
	if err := DBQueryV2(signInWalletSQL, []interface{}{userID}, &wallets); err != nil {
		return "", "", err
	}
	if len(wallets) != 1 {
		return "", ReasonSignInWalletMissing, nil
	}
	w, ok := CanonicalSolanaKey(wallets[0].WalletAddress)
	if !ok {
		return "", ReasonSignInWalletNotSolana, nil
	}
	return w, "", nil
}

// ---------------------------------------------------------------------------
// The write (shared by nft-reconcile and nft-tier-sweep).
// ---------------------------------------------------------------------------

// NftGrantWrite is what CommitNftGrant did.
type NftGrantWrite struct {
	// Wrote: the preferences were written (a new code, a refreshed proof, or a
	// removed grant). False: nothing to write (no grant held, none found).
	Wrote bool
	// CodeChanged: the stored code changed (the old reconcile's "reconciled").
	CodeChanged bool
	// TierAnnounced: the related accounts were told the tier changed.
	TierAnnounced bool
	// Seq is the owner's topic seq of the `preferences.updated` event, when Wrote.
	Seq uint64
}

// CommitNftGrant writes the result of a chain read that PROVED `nextCode`
// ("" none) at `verifiedAtMs` onto the account whose preferences were read as
// `current`: the grant and its proof time in users.preferences, the
// `preferences.updated` event on the owner's own topic (the owner's devices
// apply the tier rule to the same blob), and, when the tier the grant gives
// changes — its stored code, or what it counted for at the read — the
// `user.tier_changed` owed to every related account, in ONE commit. Nothing
// held and nothing found writes nothing.
//
// Only a read that was Known may be committed: an unknown read writes nothing,
// so the old grant keeps its old proof time and runs out by itself.
func CommitNftGrant(userID, current, nextCode string, verifiedAtMs int64, updatedAt string) (NftGrantWrite, error) {
	var w NftGrantWrite
	old := readNftGrant(current)
	if old.Code == "" && old.VerifiedAt == 0 && nextCode == "" {
		return w, nil // nothing held, nothing found: no write
	}
	merged := NftGrantPreferences(current, nextCode, verifiedAtMs)
	w.CodeChanged = old.Code != nextCode
	tierChanged := w.CodeChanged || NftTierAt(current, verifiedAtMs) != tierOfNftCode(nextCode)

	ownTopic := "user/" + userID + "/profile"
	// The event carries the preferences and the ids: the owner's own tier for
	// its own UI. Its type is its own (`preferences.updated`), not a profile
	// event, because the profile is no longer in the clear on this topic.
	eventData := map[string]interface{}{
		"user_id":          userID,
		"preferences":      merged,
		"server_timestamp": NowMillis(),
		"updated_at":       updatedAt,
	}

	ops := SeqAllocOps(ownTopic)
	ops = append(ops,
		Exec(`UPDATE users SET preferences = ?, updated_at = ? WHERE user_id = ?`,
			merged, updatedAt, userID),
		AppendEventOp(ownTopic, "preferences.updated", eventData),
	)
	// The NFT tier is an input of the tier every related account asked
	// `user.tiers` for and cached: they are told in this same commit.
	// The key is this commit's alone.
	tierKey := ""
	if tierChanged {
		tierKey = "tier.changed:nft:" + userID + ":" + strconv.FormatInt(NowMillis(), 10)
		ops = append(ops, TierChangedOps(tierKey, userID)...)
	}
	fetchIdx := len(ops)
	ops = append(ops, SeqFetchOp(ownTopic))

	result, err := DBTransaction(ops)
	if err != nil {
		return w, err
	}
	seq := ExtractSeq(result.Results[fetchIdx])
	if seq == 0 {
		return w, &NftGrantSeqMissing{}
	}
	w.Wrote, w.TierAnnounced, w.Seq = true, tierChanged, seq

	// Off-Raft: the owner's devices are woken; the announcement is delivered
	// now when it can be, else by the sweep of what is owed (it is durable).
	PubSubPublish(ownTopic, WrapWake(ownTopic, WakeUp{
		Topic:           ownTopic,
		Seq:             seq,
		Type:            "preferences.updated",
		IDs:             map[string]string{"user_id": userID},
		ServerTimestamp: NowMillis(),
	}))
	if tierChanged {
		if err := DeliverOwedInline(tierKey); err != nil {
			LogError("nft grant: tier announcement left to the sweep: " + err.Error())
		}
	}
	return w, nil
}

// NftGrantSeqMissing is a commit that allocated no seq on the owner's topic.
type NftGrantSeqMissing struct{}

func (*NftGrantSeqMissing) Error() string { return "no seq allocated for the owner's topic" }
