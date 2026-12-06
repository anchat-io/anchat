package oramahost

// Which wallet chains a tier unlocks.
//
// Solana is every account's. Ethereum, Base and Bitcoin are Premium and VIP.
// Mirror of the client's `canUseWalletChain` (gates.ts): keep the two in sync.
// Chain names here are the ones the wallets table (SOL, ETH, BTC) and the rpc-evm
// proxy (ethereum, base) use.

// WalletChainUnlocked — may a `tier` account use `chain`? An unknown chain is
// never unlocked.
func WalletChainUnlocked(tier, chain string) bool {
	switch chain {
	case "SOL", "solana":
		return true
	case "ETH", "BTC", "ethereum", "base", "bitcoin":
		return RequiresPaidTier(tier)
	}
	return false
}

// WalletAddressServedToFriends — whether a friend's published address on
// `chainType` (the wallets table's SOL, ETH, BTC) may reach other users. Only a
// paid friend's, and only on a chain the tier unlocks: a Free account's Solana
// address is the identity address and Free cannot cloak it, so it is
// served to nobody.
func WalletAddressServedToFriends(tier, chainType string) bool {
	return RequiresPaidTier(tier) && WalletChainUnlocked(tier, chainType)
}

// RawWalletGate is the caller and tier check of the raw-HTTP wallet proxies
// (rpc-evm-http, rpc-btc-http), which answer with SetHTTPResponse and not the Ack
// envelope. The wallet SDK's calls carry the session's JWT (gatewayFetch), so the
// caller is known: a finished account, on a tier that unlocks `chain`. It answers
// nothing itself and makes no upstream call. When `pass` is false the proxy
// answers `status` with `body` (JSON-RPC-shaped, the refusal's code under
// error.data.code: TIER_GATE is the client's locked state).
func RawWalletGate(chain string) (status int, body string, pass bool) {
	_, status, body, pass = RawWalletCaller(chain)
	return status, body, pass
}

// RawWalletCaller is RawWalletGate that also names the caller, for a proxy that
// charges the account (rpc-solana-http's budget). A chain every
// tier unlocks (Solana) reads no tier.
func RawWalletCaller(chain string) (userID string, status int, body string, pass bool) {
	userID, outcome := ResolveFinishedCaller()
	switch outcome {
	case CallerNoAuth:
		return "", 401, rawRefusal("AUTH_REQUIRED", "missing or invalid auth"), false
	case CallerReadFailed:
		return "", 503, rawRefusal("STORAGE_ERROR", "caller lookup failed"), false
	case CallerUnfinished:
		return "", 403, rawRefusal("ACCOUNT_UNFINISHED", "signup not finished"), false
	}
	if WalletChainUnlocked("FREE", chain) {
		return userID, 0, "", true
	}
	tier, ok := ResolveTierStrict(userID)
	if !ok {
		return "", 503, rawRefusal("STORAGE_ERROR", "could not read the caller's tier"), false
	}
	if !WalletChainUnlocked(tier, chain) {
		return "", 403, rawRefusal("TIER_GATE", "this wallet needs Premium or VIP"), false
	}
	return userID, 0, "", true
}

func rawRefusal(code, message string) string {
	return `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"` + message +
		`","data":{"code":"` + code + `"}}}`
}
