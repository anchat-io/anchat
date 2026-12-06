package oramahost

// The third-party keys a namespace MAY hold (the wallet's chain reads, the NFT
// tiers, the crypto payments): each one optional, so a namespace without it runs
// every other feature, and the feature that needs it answers by name that the
// namespace is not configured for it — NAMESPACE_MISCONFIGURED with a reason
// naming the missing secret, retryable (it waits for the operator's secret,
// docs/run-your-own.md) — never SERVER_ERROR, which reads as a fault of ours,
// and never a log line alone. GetSecret is called with each literal
// (secrets:sync finds the secrets a function reads by that literal).

// The reasons of a NAMESPACE_MISCONFIGURED answer for a missing third-party key.
const (
	ReasonHeliusAPIKeyMissing           = "helius_api_key_missing"
	ReasonAlchemyAPIKeyMissing          = "alchemy_api_key_missing"
	ReasonBlockstreamCredentialsMissing = "blockstream_credentials_missing"
)

// HeliusAPIKey is the namespace's Helius key (Solana reads, NFTs, crypto
// payments), or "" with ReasonHeliusAPIKeyMissing.
func HeliusAPIKey() (key, reason string) {
	if key = GetSecret("HELIUS_API_KEY"); key == "" {
		return "", ReasonHeliusAPIKeyMissing
	}
	return key, ""
}

// AlchemyAPIKey is the namespace's Alchemy key (EVM reads), or "" with
// ReasonAlchemyAPIKeyMissing.
func AlchemyAPIKey() (key, reason string) {
	if key = GetSecret("ALCHEMY_API_KEY"); key == "" {
		return "", ReasonAlchemyAPIKeyMissing
	}
	return key, ""
}

// BlockstreamCredentialsMissing says whether the Blockstream Explorer API's
// client credentials are unset; `secret` is the host's reader (rpc-btc-http
// passes oh.GetSecret, its tests a fake).
func BlockstreamCredentialsMissing(secret func(name string) string) bool {
	return secret("BLOCKSTREAM_CLIENT_ID") == "" || secret("BLOCKSTREAM_CLIENT_SECRET") == ""
}

// AckMisconfigured answers a function that speaks the Ack envelope: the
// namespace lacks what `reason` names. Retryable: the call is sent again once
// the operator set it.
func AckMisconfigured(reason string) {
	AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
}

// MisconfiguredStatus is the HTTP status every raw-HTTP proxy answers a missing
// third-party key with (rpc-solana-http, rpc-evm-http, nft-verify, rpc-btc-http):
// one status, and never a 5xx nor a 401, by how the client reads them.
//   - The wallet SDK reads a broadcast's 5xx as "the outcome is unknown" (Solana:
//     classifySolanaBroadcastFailure, statusCode >= 500; Bitcoin:
//     broadcastTransaction, status >= 500) and anything below as refused, i.e.
//     not sent. Nothing was sent here, so it must be below 500.
//   - The app's gatewayFetch (src/infrastructure/sdk/gatewayFetch.ts) renews the
//     session and sends the request again on a 401, on the rule that only the
//     gateway answers 401: a 401 from a function would cost a renewal and a second
//     invocation for an answer that cannot change.
//   - 403 is a refusal the client already tells apart by its code: a raw TIER_GATE
//     is 403 with error.data.code TIER_GATE (walletRpc.ts isRawTierGate), this one
//     carries NAMESPACE_MISCONFIGURED, so it is never read as the locked chain.
//
// An EVM broadcast goes through ethers, which turns every non-2xx into its own
// SERVER_ERROR whatever the status (FetchResponse.assertOk); no status can say
// "not sent" there. A namespace without ALCHEMY_API_KEY refuses the nonce and gas
// reads that come before any EVM broadcast the same way, so none is reached.
const MisconfiguredStatus = 403

// RawMisconfiguredBody is a raw-HTTP proxy's JSON-RPC-shaped answer (as
// RawWalletGate's refusals) for a namespace that lacks what `reason` names.
func RawMisconfiguredBody(reason string) string {
	return `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"namespace not configured",` +
		`"data":{"code":"NAMESPACE_MISCONFIGURED","reason":"` + reason + `"}}}`
}

// RawMisconfigured is that answer with its status (MisconfiguredStatus). The
// proxy answers it before any budget is charged.
func RawMisconfigured(reason string) (status int, body string) {
	return MisconfiguredStatus, RawMisconfiguredBody(reason)
}
