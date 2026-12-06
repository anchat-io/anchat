//go:build !wasip1

// user.create is the one writer of an account's addresses:
//   - the account's identity is its Solana address, the caller's own, matched
//     exactly — no other chain signs up;
//   - its EVM and Bitcoin addresses are receive addresses: written in the same
//     commit, never primary, never checked against other accounts (an address
//     another account lists is no conflict, and asking would answer whether
//     an address has an account);
//   - user.created carries them, so the signing-in device lands them with the
//     user row.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// Ids as the app mints them: lowercase UUIDv4.
const (
	U1 = "11111111-1111-4111-8111-111111111111"
	U0 = "00000000-0000-4000-8000-000000000000"
	UV = "99999999-9999-4999-8999-999999999999"
	WS = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	WE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	WB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	W1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
	W2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
)

const (
	sol = "7sQnFj3o9Z2nTqUu4bJ8kLmN1pXcYvW6dR5eHaG2tKfB"
	evm = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
	btc = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"
)

type txOp struct {
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args"`
}

func signup(t *testing.T, caller string, req map[string]interface{}) string {
	t.Helper()
	return signupReserved(t, caller, oh.NameFreeRows, req)
}

// signupReserved is signup with the name's reservation read.
func signupReserved(t *testing.T, caller, reservation string, req map[string]interface{}) string {
	t.Helper()
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = caller
	oh.Host.CallerAttestationVerdict = admitted
	oh.Host.QueryResults = []string{
		`[]`, // the Solana address has no account yet
		`[]`, // the account id is new
		reservation,
		`[]`, // the username is free
		`[]`, // devices on the account topic
	}
	// The signup budget's charge, then the signup's commit.
	oh.Host.TxResults = []string{spentSignup, oh.TxAuto}
	body := map[string]interface{}{
		"user_id": U1, "username": "alice", "display_name": "Alice",
		"wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
		"created_at": "2026-10-18T10:00:00.000Z",
	}
	for k, v := range req {
		body[k] = v
	}
	raw, _ := json.Marshal(body)
	return oh.RunMain(t, main, string(raw))
}

func committedOps(t *testing.T) []txOp {
	t.Helper()
	var ops []txOp
	for _, tx := range oh.Host.TxOps {
		var batch struct {
			Ops []txOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(tx), &batch); err != nil {
			t.Fatalf("transaction payload: %v", err)
		}
		ops = append(ops, batch.Ops...)
	}
	return ops
}

func walletInserts(t *testing.T) []txOp {
	var out []txOp
	for _, op := range committedOps(t) {
		if strings.Contains(op.SQL, "INTO wallets") {
			out = append(out, op)
		}
	}
	return out
}

func receive() []map[string]string {
	return []map[string]string{
		{"wallet_id": WE, "chain_type": "ETH", "wallet_address": evm},
		{"wallet_id": WB, "chain_type": "BTC", "wallet_address": btc},
	}
}

func TestUserCreate_writesTheIdentityAndTheReceiveAddressesInOneCommit(t *testing.T) {
	ack := signup(t, sol, map[string]interface{}{"receive_addresses": receive()})
	if !strings.Contains(ack, `"user_id":"11111111-1111-4111-8111-111111111111"`) {
		t.Fatalf("want the account created, got %s", ack)
	}
	// The budget's charge, then the account in ONE commit.
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("want the charge and one commit, got %d", len(oh.Host.TxOps))
	}
	inserts := walletInserts(t)
	if len(inserts) != 3 {
		t.Fatalf("want the Solana identity and two receive addresses, got %d: %v", len(inserts), inserts)
	}
	byID := map[string]txOp{}
	for _, op := range inserts {
		byID[op.Args[0].(string)] = op
	}
	if !strings.Contains(byID[WS].SQL, "VALUES (?, ?, ?, ?, 1,") {
		t.Fatalf("the Solana identity is the primary: %s", byID[WS].SQL)
	}
	for _, id := range []string{WE, WB} {
		op, ok := byID[id]
		if !ok {
			t.Fatalf("receive address %s not written", id)
		}
		// MUTATION: a receive address written primary displaces the identity.
		if !strings.Contains(op.SQL, "VALUES (?, ?, ?, ?, 0,") {
			t.Fatalf("a receive address is never primary: %s", op.SQL)
		}
		if op.Args[1] != U1 {
			t.Fatalf("a receive address belongs to the account created: %v", op.Args)
		}
	}
}

func TestUserCreate_neverAsksWhetherAReceiveAddressIsTaken(t *testing.T) {
	signup(t, sol, map[string]interface{}{"receive_addresses": receive()})
	// MUTATION: a lookup of a receive address before writing it is an
	// existence oracle, and lets a listing shut out its holder.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Args, evm) || strings.Contains(q.Args, btc) {
			t.Fatalf("a receive address must not be looked up: %s %s", q.Query, q.Args)
		}
	}
}

func TestUserCreate_userCreatedCarriesTheReceiveAddresses(t *testing.T) {
	signup(t, sol, map[string]interface{}{"receive_addresses": receive()})
	var event string
	for _, op := range committedOps(t) {
		for _, a := range op.Args {
			if s, ok := a.(string); ok && strings.Contains(s, `"receive_addresses"`) {
				event = s
			}
		}
	}
	// MUTATION: without them the signing-in device lands the account with no
	// receive addresses until a snapshot.
	if !strings.Contains(event, `"wallet_address":"`+evm+`"`) || !strings.Contains(event, `"wallet_address":"`+btc+`"`) {
		t.Fatalf("user.created must carry the receive addresses, got %q", event)
	}
}

func TestUserCreate_aSolanaAddressNamedAnotherChainIsRefused(t *testing.T) {
	ack := signup(t, sol, map[string]interface{}{"chain_type": "ETH"})
	// MUTATION: the identity is written with the chain the request names.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("the identity is a Solana row or nothing; ack %s", ack)
	}
}

func TestUserCreate_onlyASolanaAddressSignsUp(t *testing.T) {
	ack := signup(t, evm, map[string]interface{}{"wallet_address": evm, "chain_type": "ETH"})
	// MUTATION: an EVM identity is an address no receive-address rule covers.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an EVM identity must be refused before anything is written; ack %s", ack)
	}
}

func TestUserCreate_theIdentityIsTheCallersOwnAddressExactly(t *testing.T) {
	ack := signup(t, strings.ToLower(sol), nil)
	// MUTATION: a case-insensitive match takes another base58 address for the caller's.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an address differing in case is not the caller's; ack %s", ack)
	}
}

func TestUserCreate_refusesMalformedReceiveAddresses(t *testing.T) {
	for name, list := range map[string][]map[string]string{
		"two on one chain": {
			{"wallet_id": W1, "chain_type": "ETH", "wallet_address": evm},
			{"wallet_id": W2, "chain_type": "ETH", "wallet_address": "0x" + strings.Repeat("1", 40)},
		},
		"a Solana receive address": {{"wallet_id": W1, "chain_type": "SOL", "wallet_address": sol}},
		"an unknown chain":         {{"wallet_id": W1, "chain_type": "DOGE", "wallet_address": "D1"}},
		"no address":               {{"wallet_id": W1, "chain_type": "ETH", "wallet_address": ""}},
		"no wallet_id":             {{"wallet_id": "", "chain_type": "ETH", "wallet_address": evm}},
		"the identity's wallet_id": {{"wallet_id": WS, "chain_type": "ETH", "wallet_address": evm}},
		"a repeated wallet_id": {
			{"wallet_id": W1, "chain_type": "ETH", "wallet_address": evm},
			{"wallet_id": W1, "chain_type": "BTC", "wallet_address": btc},
		},
		"an oversized address": {{"wallet_id": W1, "chain_type": "BTC", "wallet_address": strings.Repeat("b", 129)}},
	} {
		t.Run(name, func(t *testing.T) {
			ack := signup(t, sol, map[string]interface{}{"receive_addresses": list})
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("want VALIDATION_FAILED and nothing written; ack %s", ack)
			}
		})
	}
}

func TestUserCreate_signsUpWithNoReceiveAddresses(t *testing.T) {
	ack := signup(t, sol, nil)
	if !strings.Contains(ack, `"user_id":"11111111-1111-4111-8111-111111111111"`) || len(walletInserts(t)) != 1 {
		t.Fatalf("an account with no receive addresses is created with its identity alone; ack %s", ack)
	}
}

func TestUserCreate_resumesTheAccountItsSolanaAddressAlreadyIs(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[{"user_id":"00000000-0000-4000-8000-000000000000"}]`, `[{"user_id":"00000000-0000-4000-8000-000000000000","is_active":1}]`}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS,
		"wallet_address": sol, "chain_type": "SOL", "created_at": "2026-10-18T10:00:00.000Z",
	})
	ack := oh.RunMain(t, main, string(raw))
	if !strings.Contains(ack, `"user_id":"00000000-0000-4000-8000-000000000000"`) || !strings.Contains(ack, `"resumed":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an existing account is resumed, nothing written; ack %s", ack)
	}
	// MUTATION: a resume that answers the id alone leaves the client to guess
	// whether the signup finished.
	if !strings.Contains(ack, `"is_active":1`) {
		t.Fatalf("a resume answers with the account's own ids and state; ack %s", ack)
	}
	// MUTATION: the old row read back — a resume hands the profile columns to anyone
	// who holds the wallet's session.
	for _, bad := range []string{"username", "display_name", "bio", "profile_picture_url"} {
		if strings.Contains(oh.Host.Queries[1].Query, bad) {
			t.Fatalf("a resume reads no profile column; it read %q: %s", bad, oh.Host.Queries[1].Query)
		}
	}
	// MUTATION: the resume lookup by any chain takes a receive address for an account.
	if q := oh.Host.Queries[0].Query; !strings.Contains(q, "chain_type = 'SOL'") {
		t.Fatalf("the resume reads the Solana identity row; query %s", q)
	}
}

func TestUserCreate_aFailedLookupCreatesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	// Only the resume read fails; everything after it would answer.
	oh.Host.QueryResults = []string{``, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS,
		"wallet_address": sol, "chain_type": "SOL", "created_at": "2026-10-18T10:00:00.000Z",
	})
	ack := oh.RunMain(t, main, string(raw))
	// MUTATION: a failed read taken for "no account" creates a second one.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a failed lookup must be said and write nothing; ack %s", ack)
	}
}

// The form keeps a receive address from ever reading as an identity: a
// Solana address (base58, no `0`) passes for neither an EVM nor a Bitcoin
// address. Vectors from @scure/base's bech32 / bech32m encoders.
func TestUserCreate_receiveAddressForms(t *testing.T) {
	for addr, want := range map[string]bool{
		evm:                            true,
		"0x" + strings.Repeat("a", 40): true,
		"0x" + strings.Repeat("a", 39): false,
		"0x" + strings.Repeat("g", 40): false,
		sol:                            false, // MUTATION: an unchecked form lets a Solana address in as "ETH".
	} {
		if got := validEVMAddress(addr); got != want {
			t.Errorf("validEVMAddress(%q) = %v, want %v", addr, got, want)
		}
	}
	for addr, want := range map[string]bool{
		btc: true, // BIP-173's example
		"bc1qqurswpc8qurswpc8qurswpc8qurswpc89fe3yv":                     true,  // v0, bech32
		"bc1ppyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysd7rjmy": true,  // v1, bech32m
		"bc1qqurswpc8qurswpc8qurswpc8qurswpc8s4fapw":                     false, // v0 with a bech32m checksum
		"bc1qqurswpc8qurswpc8qurswpc8qurswpc89fe3yw":                     false, // one character off
		"tb1qqurswpc8qurswpc8qurswpc8qurswpc800zzll":                     false, // testnet
		"bc1ppyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysd7rjmz": false, // v1, one character off
		"bc1qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxp8h70": true,  // v0, 32-byte program (P2WSH)
		"bc1qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvru88er":                   false, // v0, 21-byte program
		"bc1pqum7079u": false, // v1, 1-byte program
		"bc1qqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvp3mhnzra":               false, // v0, non-zero padding bits
		"bc1pqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvjskcyy": false, // v1, 41-byte program
		"bc1ppyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysczn77x":               false, // v1 with a bech32 checksum
		"BC1QQURSWPC8QURSWPC8QURSWPC8QURSWPC89FE3YV":                                   false, // upper case
		sol: false, // MUTATION: an unchecked form lets a Solana address in as "BTC".
	} {
		if got := validBitcoinAddress(addr); got != want {
			t.Errorf("validBitcoinAddress(%q) = %v, want %v", addr, got, want)
		}
	}
}

func TestUserCreate_refusesAReceiveAddressOfTheWrongForm(t *testing.T) {
	for name, list := range map[string][]map[string]string{
		"a Solana address as ETH": {{"wallet_id": W1, "chain_type": "ETH", "wallet_address": sol}},
		"a Solana address as BTC": {{"wallet_id": W1, "chain_type": "BTC", "wallet_address": sol}},
	} {
		t.Run(name, func(t *testing.T) {
			ack := signup(t, sol, map[string]interface{}{"receive_addresses": list})
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("want VALIDATION_FAILED and nothing written; ack %s", ack)
			}
		})
	}
}

// The account id is the caller's to choose and public: a signup with someone
// else's must not write into their account.
func TestUserCreate_refusesAnAccountIDThatExists(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[]`, `[{"c":1}]`}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": UV, "username": "alice", "wallet_id": WS,
		"wallet_address": sol, "chain_type": "SOL", "created_at": "2026-10-18T10:00:00.000Z",
		"receive_addresses": receive(),
	})
	ack := oh.RunMain(t, main, string(raw))
	// MUTATION: without the check the commit updates the victim's row in place.
	if !strings.Contains(ack, `"CONFLICT"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an existing account id must be refused, nothing written; ack %s", ack)
	}
}

func TestUserCreate_aFailedAccountIDLookupWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[]`, ``}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS,
		"wallet_address": sol, "chain_type": "SOL", "created_at": "2026-10-18T10:00:00.000Z",
	})
	ack := oh.RunMain(t, main, string(raw))
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a failed lookup must be said and write nothing; ack %s", ack)
	}
}

// Every write of the commit is a plain INSERT: a race past the reads fails
// the commit instead of writing into a row that is not this signup's, or
// answering OK with a row it silently did not write.
func TestUserCreate_everyWriteIsAPlainInsert(t *testing.T) {
	signup(t, sol, map[string]interface{}{"receive_addresses": receive()})
	for _, op := range committedOps(t) {
		if !strings.Contains(op.SQL, "INTO users") && !strings.Contains(op.SQL, "INTO wallets") {
			continue
		}
		// MUTATION: ON CONFLICT DO UPDATE / OR IGNORE on any of them.
		if strings.Contains(op.SQL, "ON CONFLICT") || strings.Contains(op.SQL, "OR IGNORE") || strings.Contains(op.SQL, "OR REPLACE") {
			t.Fatalf("a signup write must not absorb a conflict: %s", op.SQL)
		}
	}
}

// Vectors from bs58.
func TestUserCreate_theIdentityIsASolanaAddress(t *testing.T) {
	for addr, want := range map[string]bool{
		sol: true,
		"LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY":   true,  // 32 bytes
		"112QftUJC9yYkE7xr4ikuFmaHKhLCxkpK5RL1J2QqC2":   true,  // 32 bytes, two leading zero bytes
		"5SV2hdVK1ZezefdyJMyk8fvkE9qZvZshnqmvg28eJp":    false, // 31 bytes
		"2VVBLCT63vjAyYsAdKNX5RUsRUGGd6MnaDJ6ubWMqKRqv": false, // 33 bytes
		evm: false,
		"LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfc0": false, // '0' is not base58
	} {
		if got := validSolanaAddress(addr); got != want {
			t.Errorf("validSolanaAddress(%q) = %v, want %v", addr, got, want)
		}
	}
}

func TestUserCreate_anEVMSignInCannotBecomeAnIdentity(t *testing.T) {
	ack := signup(t, evm, map[string]interface{}{"wallet_address": evm})
	// MUTATION: without the form check a 0x address signed in by EVM is
	// written as the account's "Solana" identity.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a 0x address must not become an identity; ack %s", ack)
	}
}

func TestUserCreate_aResumeWhoseRowFailsToReadIsSaid(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[{"user_id":"00000000-0000-4000-8000-000000000000"}]`, ``}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS,
		"wallet_address": sol, "chain_type": "SOL", "created_at": "2026-10-18T10:00:00.000Z",
	})
	ack := oh.RunMain(t, main, string(raw))
	// MUTATION: a failed read taken for "no row" is said as a permanent fault.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a failed read of the resumed account is said, retryable; ack %s", ack)
	}
}

// What the server decides, not the client.

func TestSignup_theAccountsTimeIsTheServers(t *testing.T) {
	oh.Host.ClockMs = oh.FakeNowMs()
	server := oh.NowIso()
	ack := signup(t, sol, map[string]interface{}{
		"created_at": "2001-01-01T00:00:00.000Z",
		"receive_addresses": []map[string]interface{}{
			{"wallet_id": WE, "chain_type": "ETH", "wallet_address": evm},
		},
	})
	// MUTATION: the payload's created_at written — a client dates its own
	// account into the past, under any signup cap.
	if !strings.Contains(ack, `"created_at":"`+server+`"`) {
		t.Fatalf("the answer carries the server's time %s; got %s", server, ack)
	}
	stamped := 0
	for _, op := range committedOps(t) {
		for _, a := range op.Args {
			if a == "2001-01-01T00:00:00.000Z" {
				t.Fatalf("the client's time reached the commit: %s", op.SQL)
			}
		}
		// Every row of the account carries the server's time: the user, its
		// identity and its receive address.
		if strings.Contains(op.SQL, "INSERT INTO users") || strings.Contains(op.SQL, "INTO wallets") {
			found := false
			for _, a := range op.Args {
				if a == server {
					found = true
				}
			}
			if !found {
				t.Fatalf("a row without the server's time: %s %v", op.SQL, op.Args)
			}
			stamped++
		}
	}
	if stamped != 3 {
		t.Fatalf("want the user and two wallet rows stamped, got %d", stamped)
	}
}

// The budget's statement for both buckets, for tests/specs/signup-sql to EXECUTE
// on a real SQLite. WRITE_SIGNUP_VECTORS=1 go test -run TestSignup_vectors .
func TestSignup_vectors(t *testing.T) {
	const now = int64(1_790_000_000_000)
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "spend_unattested", "op": oh.SignupSpendOp(oh.VerdictNotConfigured, now)},
		{"name": "spend_admitted", "op": oh.SignupSpendOp(oh.VerdictAdmitted, now)},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "signup-ops.json")
	if os.Getenv("WRITE_SIGNUP_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the signup statements changed: WRITE_SIGNUP_VECTORS=1 go test -run TestSignup_vectors .")
	}
}

func TestSignup_idsAreUUIDv4(t *testing.T) {
	for name, over := range map[string]map[string]interface{}{
		"a free-text user_id":   {"user_id": "anbuddy-00000000-0000-0000-0000-000000000001"},
		"an uppercase user_id":  {"user_id": strings.ToUpper(WS)},
		"a v1 user_id":          {"user_id": "11111111-1111-1111-8111-111111111111"},
		"a free-text wallet_id": {"wallet_id": "anbuddy-wallet-sol-0000-000000000001"},
		"a free-text receive id": {"receive_addresses": []map[string]interface{}{
			{"wallet_id": "w-eth", "chain_type": "ETH", "wallet_address": evm},
		}},
	} {
		t.Run(name, func(t *testing.T) {
			ack := signup(t, sol, over)
			// MUTATION: any id accepted — an id that imitates a seeded or system row.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("want VALIDATION_FAILED and nothing written; got %s", ack)
			}
		})
	}
}

const (
	admitted    = `{"mode":"monitor","verdict":"admitted"}`
	unattested  = `{"mode":"off","verdict":"not_configured"}`
	spentSignup = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`
	overSignup  = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
)

// newAccount runs a signup of a new account with the gateway's `verdict` and
// the budget's answer `spend`.
func newAccount(t *testing.T, verdict, spend string) string {
	t.Helper()
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = sol
	oh.Host.CallerAttestationVerdict = verdict
	oh.Host.QueryResults = []string{`[]`, `[]`, oh.NameFreeRows, `[]`, `[]`}
	oh.Host.TxResults = []string{spend, oh.TxAuto}
	oh.Host.BatchResults = []string{oh.BatchOf([]map[string]interface{}{}, []map[string]interface{}{{"hour_limit": 100}})}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "display_name": "Alice",
		"wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
	})
	return oh.RunMain(t, main, string(raw))
}

// spendKey is the bucket the first commit charged.
func spendKey(t *testing.T) string {
	t.Helper()
	ops := committedOps(t)
	if len(ops) < 2 || !strings.Contains(ops[1].SQL, "INSERT INTO user_lookups") {
		t.Fatalf("the first commit is the budget's charge; got %v", ops)
	}
	return fmt.Sprint(ops[1].Args[0])
}

// A script of fresh keypairs, without the genuine app, spends
// the unattested bucket alone; an attested signup is charged to its own.
func TestSignup_U3_aScriptCannotSpendTheAttestedBucket(t *testing.T) {
	newAccount(t, unattested, spentSignup)
	// MUTATION: one namespace-wide bucket — a hundred keypairs an hour lock out every real signup.
	if got := spendKey(t); got != "signup:unattested" {
		t.Fatalf("an unattested signup is charged to its own bucket; got %q", got)
	}
	newAccount(t, admitted, spentSignup)
	if got := spendKey(t); got != "signup:admitted" {
		t.Fatalf("an admitted signup is charged to the attested bucket; got %q", got)
	}
}

func TestSignup_U3_aFullBucketRefusesANewAccountNamedAndWritesNothing(t *testing.T) {
	ack := newAccount(t, unattested, overSignup)
	// MUTATION: no cap — an automated client makes accounts without end.
	if !strings.Contains(ack, `"reason":"signup_cap"`) || !strings.Contains(ack, `"retry_after"`) {
		t.Fatalf("want signup_cap with retry_after; got %s", ack)
	}
	for _, op := range committedOps(t) {
		if !strings.HasPrefix(op.SQL, "SELECT") && !strings.Contains(op.SQL, "user_lookups") {
			t.Fatalf("only the budget's charge, nothing of the account; got %s", op.SQL)
		}
	}
}

func TestSignup_U3_aVerdictTheGatewayCouldNotGiveIsNoBucket(t *testing.T) {
	ack := newAccount(t, `{"mode":"enforce","verdict":"unavailable"}`, spentSignup)
	// MUTATION: "could not tell" charged as unattested — a gateway hiccup spends the script's bucket for real users.
	if !strings.Contains(ack, `"SERVICE_UNAVAILABLE"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want SERVICE_UNAVAILABLE and nothing charged; got %s", ack)
	}
}

func TestSignup_U3_aResumeIsNoNewAccountAndSpendsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[{"user_id":"` + U0 + `"}]`, `[{"user_id":"` + U0 + `","is_active":1}]`}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "display_name": "Alice",
		"wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
	})
	ack := oh.RunMain(t, main, string(raw))
	if !strings.Contains(ack, `"resumed":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a resume is answered without a charge; got %s", ack)
	}
}

// Signup writes the username as its keyed TAG and no
// other profile field, and the `user.created` event — which the events log keeps
// for a week — carries none either.
func TestUserCreate_bug880_writesATagAndNoProfileField(t *testing.T) {
	signup(t, sol, map[string]interface{}{"username": "Alice", "bio": "hi", "profile_picture_url": "https://x"})
	var users txOp
	var event string
	for _, op := range committedOps(t) {
		if strings.Contains(op.SQL, "INSERT INTO users") {
			users = op
		}
		for _, a := range op.Args {
			if s, ok := a.(string); ok && strings.Contains(s, `"receive_addresses"`) {
				event = s
			}
		}
	}
	want, err := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "alice")
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: the username stored as typed — a dump reads it.
	if !strings.Contains(users.SQL, "username_tag") || users.Args[1] != want {
		t.Fatalf("the row holds the tag of alice; got %s %v", users.SQL, users.Args)
	}
	for _, bad := range []string{"display_name", "bio", "profile_picture_url", "avatar", "ghost_trail", "screenshot_block", "server_seq"} {
		if strings.Contains(users.SQL, bad) {
			t.Fatalf("the user row has no profile column %q: %s", bad, users.SQL)
		}
	}
	// MUTATION: the old event, with the name and the bio, in the events log for a week.
	for _, bad := range []string{`"username"`, `"display_name"`, `"bio"`, `"profile_picture_url"`, `"ghost_trail_enabled"`, `"server_seq"`, "Alice", "hi"} {
		if strings.Contains(event, bad) {
			t.Fatalf("user.created carries no profile field; it carries %s: %s", bad, event)
		}
	}
	if !strings.Contains(event, `"wallet_address"`) || !strings.Contains(event, `"receive_addresses"`) {
		t.Fatalf("user.created still carries the account's addresses: %s", event)
	}
}

// A name is held case-insensitively: the tag of "ALICE" is the tag of "alice".
func TestUserCreate_bug880_theCaseOfANameDoesNotChangeItsTag(t *testing.T) {
	signup(t, sol, map[string]interface{}{"username": "ALICE"})
	var tag interface{}
	for _, op := range committedOps(t) {
		if strings.Contains(op.SQL, "INSERT INTO users") {
			tag = op.Args[1]
		}
	}
	want, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "alice")
	if tag != want {
		t.Fatalf("one tag for one name; got %v want %v", tag, want)
	}
}

// The username rule is the server's too: a name outside it is refused, not tagged.
func TestUserCreate_bug880_aNameOutsideTheRuleIsRefused(t *testing.T) {
	for _, name := range []string{"1abc", "a b", "a-b", strings.Repeat("a", 33), "\u00e9lan"} {
		ack := signup(t, sol, map[string]interface{}{"username": name})
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: refused and nothing written; got %s", name, ack)
		}
	}
}

// A namespace without the pepper cannot sign anyone up, and says why.
func TestUserCreate_bug880_aNamespaceWithoutThePepperSaysSo(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[]`, `[]`}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
	})
	ack := oh.RunMain(t, main, string(raw))
	if !strings.Contains(ack, "username_pepper_missing") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("no pepper, no signup; got %s", ack)
	}
}

// A held name is not claimable at signup, in any case — checked on the
// normalised name BEFORE it is hashed (a tag cannot be checked afterwards).
func TestUserCreate_bug880_aHeldNameIsRefusedInAnyCase(t *testing.T) {
	for _, name := range []string{"reservedname", "ReservedName", "RESERVEDNAME"} {
		ack := signupReserved(t, sol, oh.NameHeldRows, map[string]interface{}{"username": name})
		// MUTATION: the reserved check dropped — a held name is claimable by anyone.
		if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, `"name_reserved"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q is reserved; got %s", name, ack)
		}
		if q := oh.Host.Queries[2]; !strings.HasPrefix(q.Args, `["reservedname",`) {
			t.Fatalf("the hold is read for the normalised name; got %+v", q)
		}
	}
}

// A grant is an account's, and a signup has none yet: no grant
// applies to a signup, even one the reservation read would call granted.
func TestUserCreate_aSignupBindsNoAccountToTheHoldAndConsumesNoGrant(t *testing.T) {
	ack := signup(t, sol, map[string]interface{}{"username": "maria_v"})
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a free name signs up; got %s", ack)
	}
	// MUTATION: the caller's wallet or a user id bound as the grantee.
	if q := oh.Host.Queries[2]; !strings.HasSuffix(q.Args, `"username","",""]`) {
		t.Fatalf("the reservation read binds no account; got %+v", q)
	}
	ops := oh.CommitWith(t, "INSERT INTO users", "INSERT INTO held_names")
	if args := oh.ArgsOf(ops, "DELETE FROM reserved_name_grants"); !strings.Contains(args, " username ]") && !strings.Contains(args, " username  ") {
		t.Fatalf("the claim names no account; got %s", args)
	}
}

func TestUserCreate_aNameHeldBetweenTheReadAndTheCommitIsRefusedByName(t *testing.T) {
	signupReserved(t, sol, oh.NameFreeRows, nil)
	var claim int
	for i, op := range oh.CommitWith(t, "INSERT INTO users") {
		if strings.Contains(op.SQL, "INSERT INTO held_names") {
			claim = i
		}
	}
	results := make([]string, claim+1)
	for i := range results {
		results[i] = `{"kind":"exec"}`
	}
	results[claim] = `{"kind":"exec","error":"CHECK constraint failed","code":"CONSTRAINT_VIOLATION"}`
	failed := `{"committed":false,"failed_index":` + strconv.Itoa(claim) + `,"results":[` + strings.Join(results, ",") + `]}`

	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = sol
	oh.Host.CallerAttestationVerdict = admitted
	oh.Host.QueryResults = []string{`[]`, `[]`, oh.NameFreeRows, `[]`, `[]`}
	oh.Host.TxResults = []string{spentSignup, failed}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "alice", "wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
	})
	ack := oh.RunMain(t, main, string(raw))
	if !strings.Contains(ack, `"name_reserved"`) || !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a hold landing after the read is refused by its own name; got %s", ack)
	}
}

// Review fix 5: the reservation is judged AFTER resume-or-create, so a retry of
// a signup that consumed its grant is answered as the account it made.
func TestUserCreate_aRetryOfAGrantedSignupResumesNeverReserved(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = sol
	oh.Host.QueryResults = []string{`[{"user_id":"` + U1 + `"}]`, `[{"user_id":"` + U1 + `","is_active":0}]`}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": U1, "username": "support", "wallet_id": WS, "wallet_address": sol, "chain_type": "SOL",
	})
	ack := oh.RunMain(t, main, string(raw))
	// MUTATION: the reservation judged before the resume — the retry is refused.
	if !strings.Contains(ack, `"resumed":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("the retry resumes the account it made; got %s", ack)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "held_names") {
			t.Fatalf("a resume judges no reservation: %+v", q)
		}
	}
}

func TestUserCreate_aFailedReservationReadIsRetryable(t *testing.T) {
	ack := signupReserved(t, sol, ``, nil)
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could not read is retryable, never free; got %s", ack)
	}
}
