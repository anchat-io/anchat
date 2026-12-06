// fx-rate — market rates for the wallet's display (handler for op `fx.rate`): the USD->EUR rate and the Bitcoin spot price.
//
// A function of its own rather than endpoints of rpc-solana / rpc-evm: those are
// chain proxies (a chain to validate, a paid key to hold) and these are neither
// chain nor key. The two answers are separate ENDPOINTS, not one payload, so an
// ECB outage never costs the Bitcoin price and the other way round, and each has
// its own cache window (six hours, one minute). Same shape as the token-price
// path: JWT caller, cache-first through the gateway cache with the expiry carried
// in the value (oramahost/fxrate.go, btcprice.go).
//
// Request: { "endpoint": "eur-rate" } -> { usd_to_eur, ecb_date, fetched_at }
//
//	{ "endpoint": "btc-usd" }  -> { btc_usd, btc_change_24h, fetched_at }
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Endpoint string `json:"endpoint"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	// Per-user identity, an account whose signup finished: this
	// spends our upstream budget on the caller's behalf.
	if _, ok := oh.RequireFinishedCaller(); !ok {
		return
	}
	switch req.Endpoint {
	case "eur-rate":
		rate, err := oh.FetchUsdToEur()
		if err != nil {
			oh.AckError(err.Code, err.Message, err.Retryable())
			return
		}
		oh.AckOk(rate)
	case "btc-usd":
		q, err := oh.FetchBtcUsd()
		if err != nil {
			oh.AckError(err.Code, err.Message, err.Retryable())
			return
		}
		oh.AckOk(q)
	default:
		oh.AckError("VALIDATION_FAILED", "unknown endpoint", false)
	}
}
