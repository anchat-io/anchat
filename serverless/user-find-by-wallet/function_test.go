//go:build !wasip1

// user.find-by-wallet decides at login whether an account exists, and answers
// for the caller's own wallet only:
//   - a read that failed must never answer "no account" — the client would
//     offer sign-up;
//   - only a Solana address finds an account;
//   - another wallet is refused. It used to return the account
//     behind ANY address to any signed-in caller, so whoever learned a user's
//     address outside AnChat — a payment, an exchange, a marketplace — could
//     find their account;
//   - the answer carries no presence.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const ownSOL = "7sQnFj3o9Z2nTqUu4bJ8kLmN1pXcYvW6dR5eHaG2tKfB"

func lookup(t *testing.T, caller, address, chain string) string {
	oh.ResetHost()
	oh.Host.CallerJWT = caller
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	return oh.RunMain(t, main, `{"wallet_address":"`+address+`","chain_type":"`+chain+`"}`)
}

func TestFindByWallet_answersForTheCallersOwnWallet(t *testing.T) {
	ack := lookup(t, ownSOL, ownSOL, "SOL")
	if !strings.Contains(ack, `"user_id":"user-1"`) {
		t.Fatalf("the caller's own wallet must resolve to its account; ack was %s", ack)
	}
}

func TestFindByWallet_refusesSomeoneElsesWallet(t *testing.T) {
	ack := lookup(t, ownSOL, "9xOtherWaLLetAddre55ofSomeoneElseEntirelyQq", "SOL")
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("another wallet's account must not be revealed; ack was %s", ack)
	}
	if len(oh.Host.Queries) != 0 {
		t.Fatalf("nothing may be read for another wallet; queries were %v", oh.Host.Queries)
	}
}

// A Solana address is case-sensitive: one that differs only in case is
// another address.
func TestFindByWallet_solanaIsCaseSensitive(t *testing.T) {
	ack := lookup(t, ownSOL, strings.ToLower(ownSOL), "SOL")
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a Solana address differing in case is not the caller's; ack was %s", ack)
	}
}

// An account is its Solana address: an EVM address — even the
// caller's own, signed in — finds nothing, because EVM addresses on accounts
// are receive addresses nobody proved.
func TestFindByWallet_onlyASolanaAddressFindsAnAccount(t *testing.T) {
	const evm = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
	ack := lookup(t, evm, evm, "ETH")
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) {
		t.Fatalf("an EVM address must not resolve to an account; ack was %s", ack)
	}
	if len(oh.Host.Queries) != 0 {
		t.Fatalf("nothing may be read for an EVM address; queries were %v", oh.Host.Queries)
	}
}

// The read itself names the Solana identity row, so an EVM or Bitcoin row
// holding the same string is never the answer.
func TestFindByWallet_readsTheSolanaRowOnly(t *testing.T) {
	lookup(t, ownSOL, ownSOL, "SOL")
	if len(oh.Host.Queries) == 0 {
		t.Fatal("the lookup was never read")
	}
	if q := oh.Host.Queries[len(oh.Host.Queries)-1].Query; !strings.Contains(q, "w.chain_type = 'SOL'") {
		t.Fatalf("the lookup must match the Solana row only; query was %s", q)
	}
}

func TestFindByWallet_requiresAuth(t *testing.T) {
	ack := lookup(t, "", ownSOL, "SOL")
	if !strings.Contains(ack, `"AUTH_REQUIRED"`) {
		t.Fatalf("no JWT, no answer; ack was %s", ack)
	}
}

// The caller's own wallet, so the read is reached: a failure there is said.
func TestFindByWallet_aFailedReadIsNotNoAccount(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = ownSOL
	oh.Host.QueryResults = []string{``}
	out := oh.RunMain(t, main, `{"wallet_address":"`+ownSOL+`","chain_type":"SOL"}`)
	// MUTATION: ignoring the read's result answers {"user": null}.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, `"user":null`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestFindByWallet_servesNoPresence(t *testing.T) {
	ack := lookup(t, ownSOL, ownSOL, "SOL")
	if !strings.Contains(ack, `"user_id":"user-1"`) {
		t.Fatalf("want the account, got %s", ack)
	}
	if len(oh.Host.Queries) == 0 {
		t.Fatal("the lookup was never read")
	}
	for _, col := range []string{"status", "last_seen", "updated_at"} {
		if strings.Contains(oh.Host.Queries[len(oh.Host.Queries)-1].Query, col) {
			t.Fatalf("the lookup must not read %s", col)
		}
	}
}

// The session the gateway holds pending — a new phone, or
// anyone who holds the seed — is told what sign-in needs and no more: not the
// preferences or the creation time. The server holds no profile
// column at all, so there is no name, bio or avatar key to withhold either.
func TestFindByWallet_aPendingSessionIsToldOnlyWhatSignInNeeds(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = ownSOL
	oh.Host.CallerDeviceState = oh.SessionDevicePending
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	ack := oh.RunMain(t, main, `{"wallet_address":"`+ownSOL+`","chain_type":"SOL"}`)
	if !strings.Contains(ack, `"user_id":"user-1"`) || !strings.Contains(ack, `"profile_withheld":true`) {
		t.Fatalf("want the account and the withholding said; got %s", ack)
	}
	read := oh.Host.Queries[len(oh.Host.Queries)-1].Query
	// MUTATION: the full row read for a pending session — the avatar's
	// encryption key and the preferences reach whoever holds the seed.
	for _, col := range []string{"preferences", "created_at", "username", "bio", "display_name",
		"profile_picture_url", "avatar_encryption_key", "ghost_trail_enabled", "screenshot_block_enabled"} {
		if strings.Contains(read, col) {
			t.Fatalf("a pending session's lookup must not read %s: %s", col, read)
		}
	}
	// An admitted session is told the row, and that nothing was withheld — still
	// no profile column: the profile is `profile.fetch` of itself.
	ack = lookup(t, ownSOL, ownSOL, "SOL")
	last := oh.Host.Queries[len(oh.Host.Queries)-1].Query
	if !strings.Contains(ack, `"profile_withheld":false`) || !strings.Contains(last, "u.preferences") {
		t.Fatalf("an admitted session gets its account row; got %s", ack)
	}
	for _, col := range []string{"username", "display_name", "bio", "profile_picture_url", "avatar_encryption_key"} {
		// MUTATION: the profile columns read again — they no longer exist.
		if strings.Contains(last, col) {
			t.Fatalf("no profile column in the lookup: %s", last)
		}
	}
}
