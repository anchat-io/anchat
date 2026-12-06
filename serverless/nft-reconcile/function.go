// nft-reconcile — handler for `nft.reconcile`. SERVER-AUTHORITATIVE NFT-tier
// reconciliation: reads, on the chain (Helius DAS), whether the caller's own
// sign-in wallet holds an asset of a collection the namespace's secret
// NFT_TIER_COLLECTIONS names, DECIDES the tier (the highest one held: VIP or
// PREMIUM, or none), and writes users.preferences.nft_collection_type itself
// (the tier's code, oh.NftTierCode) with the time the read proved it
// (nft_verified_at: the grant counts 8 days from it, oh.NftTierAt) — then tells
// the OWNER's devices with a `preferences.updated` event on the owner's own
// topic (never a shared one). nft-tier-sweep does the
// same read and the same write for every holder daily (oramahost/nftgrant.go is
// both); this call gives a new holder the tier at once.
//
// Which collections grant a tier is the owner's secret, never code (oramahost/nfttiers.go): edited in Infisical and synced with
// `pnpm secrets:sync`, no deploy. An empty list grants nothing; an unset or
// malformed one is NAMESPACE_MISCONFIGURED by name, before any upstream call.
//
// Why this exists (Apple App Store 3.1.1): NFT ownership does not unlock
// features from the app. The chain read + tier DECISION + entitlement WRITE are
// all server-side; the app only reflects the synced result and never learns the
// collections. The client only TRIGGERS this reconcile (at its boot, on a change
// of the sign-in wallet's NFT set, after its own NFT send) and reflects the
// outcome via sync; the server bounds it by the account's own budget.
//
// The wallet read is the account's sign-in wallet: its one SOL `wallets` row,
// which only user-create writes, from the session's JWT subject (a receive
// address is never SOL). No client-writable function takes `preferences`, so
// nft_collection_type can ONLY be set here — a modified client cannot
// self-grant a paid tier.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID    string `json:"user_id"`
	UpdatedAt string `json:"updated_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id required", false)
		return
	}
	// Auth: a finished account reconciling its own tier (self-reconcile only).
	// The client asks only once the account is live; an unfinished account is
	// refused here, before the paid upstream lookup.
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// 1. The collections that grant a tier: the owner's secret, read before any
	//    paid upstream call. An empty list is a decision (no NFT grants a tier).
	collections, reason := oh.NftTierCollections()
	if reason != "" {
		oh.AckNftTierCollectionsRefusal(reason)
		return
	}

	// 1b. The account's own budget (oramahost/nftreconcilebudget.go):
	//     charged before the sign-in wallet read and any Helius call, so a client
	//     that loops the op spends its own budget, never the namespace's key.
	//     Over it: RATE_LIMITED `nft_reconcile_budget` with `retry_after`.
	if !oh.AckNftReconcileBudgetSpent(req.UserID) {
		return
	}

	// 2. SERVER reads the chain + DECIDES the tier (oh.ScanNftTier: 3-state,
	//    never downgrade on uncertainty). The proof time is taken BEFORE the
	//    read, so a grant is never dated later than the chain said it.
	verifiedAt := oh.NowMillis()
	nextTier := ""
	if len(collections) > 0 {
		wallet, why, err := oh.SignInWallet(req.UserID)
		if err != nil {
			oh.AckDBError("the account's sign-in wallet could not be read", err)
			return
		}
		switch why {
		case oh.ReasonSignInWalletMissing:
			oh.AckError("NOT_FOUND", "the account's sign-in wallet is not on record", false)
			return
		case oh.ReasonSignInWalletNotSolana:
			oh.AckError("SERVER_ERROR", "the account's sign-in wallet is not a Solana address", false)
			return
		}
		key, missing := oh.HeliusAPIKey()
		if missing != "" {
			oh.AckMisconfigured(missing)
			return
		}
		scan := oh.ScanNftTier(oh.HeliusURL(key), wallet, collections)
		if !scan.Known {
			// Could not prove the ownership state of a collection that would grant
			// more (a Helius/network failure) — NEVER read it as "not held" and
			// downgrade, and never refresh the old proof. Retryable so the outbox
			// re-attempts.
			oh.AckError("SERVER_ERROR", "nft ownership scan failed", true)
			return
		}
		nextTier = scan.Tier
	}
	nextType := oh.NftTierCode(nextTier)

	// 3. Read the persisted preferences.
	var rows []struct {
		Preferences string `json:"preferences"`
	}
	if err := oh.DBQueryV2(
		`SELECT COALESCE(preferences,'') AS preferences FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{req.UserID}, &rows,
	); err != nil {
		oh.AckDBError("the account's preferences could not be read", err)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "user not found", false)
		return
	}

	// 4. The grant and its proof time, the owner's event and (when the tier
	//    changed) the related accounts' announcement, in ONE commit
	//    (oh.CommitNftGrant). An unchanged grant is written too: its proof is new.
	updatedAt := req.UpdatedAt
	if updatedAt == "" {
		updatedAt = oh.NowIso()
	}
	w, err := oh.CommitNftGrant(req.UserID, rows[0].Preferences, nextType, verifiedAt, updatedAt)
	if err != nil {
		if _, noSeq := err.(*oh.NftGrantSeqMissing); noSeq {
			oh.AckError("STORAGE_ERROR", err.Error(), true)
			return
		}
		oh.AckDBError("batched commit failed", err)
		return
	}
	out := map[string]interface{}{
		"reconciled": w.CodeChanged,
		"tier_type":  nextType,
	}
	if w.Wrote {
		out["server_seq"] = w.Seq
	}
	if nextType != "" {
		out["verified_at"] = verifiedAt
	}
	oh.AckOk(out)
}
