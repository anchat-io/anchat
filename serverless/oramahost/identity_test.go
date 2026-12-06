//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An account is its Solana address. Every lookup of an account from
// a wallet reads the Solana row, matched exactly: an EVM or Bitcoin row is a
// receive address nobody proved, and a lookup that took one for the account
// let a caller sign another person into the caller's account, or turn a public
// NFT holder's address into the caller's VIP tier.

func TestIdentity_aLookupReadsTheSolanaRowExactly(t *testing.T) {
	for name, tc := range map[string]struct {
		run  func()
		sql  string
		args string
	}{
		"IdentityUserID":     {func() { IdentityUserID("7xKXtg2CW3") }, identityUserSQL, `["7xKXtg2CW3"]`},
		"JwtSubjectUserID":   {func() { Host.CallerJWT = "7xKXtg2CW3"; JwtSubjectUserID() }, identityUserSQL, `["7xKXtg2CW3"]`},
		"CallerUserID":       {func() { Host.CallerWallet = "7xKXtg2CW3"; CallerUserID() }, identityUserSQL, `["7xKXtg2CW3"]`},
		"RequireOwnedUserID": {func() { Host.CallerJWT = "7xKXtg2CW3"; RequireOwnedUserID("u-1") }, ownsIdentitySQL, `["u-1","7xKXtg2CW3"]`},
	} {
		t.Run(name, func(t *testing.T) {
			ResetHost()
			Host.QueryResults = []string{`[{"user_id":"u-1","wallet_id":"w-1"}]`}
			tc.run()
			if len(Host.Queries) != 1 {
				t.Fatalf("want one lookup, got %d", len(Host.Queries))
			}
			// The statements tests/specs/identity-sql executes, with their
			// arguments. MUTATION: RequireOwnedUserID sending identityUserSQL —
			// any signed-in account then owns every user_id.
			if Host.Queries[0].Query != tc.sql || Host.Queries[0].Args != tc.args {
				t.Fatalf("want %q %s, got %q %s", tc.sql, tc.args, Host.Queries[0].Query, Host.Queries[0].Args)
			}
			q := Host.Queries[0].Query
			// MUTATION: dropping the chain filter takes a receive address for the account.
			if !strings.Contains(q, "chain_type = 'SOL'") {
				t.Fatalf("the lookup must read the Solana row only, got: %s", q)
			}
			// MUTATION: LOWER() matches another base58 address differing in case.
			if strings.Contains(q, "LOWER(") {
				t.Fatalf("a Solana address is matched exactly, got: %s", q)
			}
		})
	}
}

func TestIdentity_batchedLookupsAreTheSameStatements(t *testing.T) {
	if op := IdentityUserQuery("w"); op.SQL != identityUserSQL || len(op.Args) != 1 {
		t.Fatalf("IdentityUserQuery must run identityUserSQL, got %+v", op)
	}
	if op := OwnsIdentityQuery("u", "w"); op.SQL != ownsIdentitySQL || len(op.Args) != 2 {
		t.Fatalf("OwnsIdentityQuery must run ownsIdentitySQL, got %+v", op)
	}
}

func TestIdentityUserID_aFailedLookupIsNotNoAccount(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	if _, ok := IdentityUserID("7xKXtg2CW3"); ok {
		t.Fatal("a failed read must say so, never answer \"no account\"")
	}
	ResetHost()
	Host.QueryResults = []string{`[]`}
	if id, ok := IdentityUserID("7xKXtg2CW3"); !ok || id != "" {
		t.Fatalf("no row is the answer \"no account\", got (%q, %v)", id, ok)
	}
}

func TestIdentityUserID_noWalletReadsNothing(t *testing.T) {
	ResetHost()
	if id, ok := IdentityUserID(""); id != "" || !ok || len(Host.Queries) != 0 {
		t.Fatalf("no wallet is no account and no read, got (%q, %v, %d reads)", id, ok, len(Host.Queries))
	}
}

// An account whose signup never finished writes nothing past
// signup. Each answer named, and a failed read never read as "not signed in".
func TestRequireFinishedCaller_answersEachCaseByName(t *testing.T) {
	cases := []struct {
		name, jwt, rows, want string
		ok                    bool
	}{
		{"finished", "7xKXtg2CW3", `[{"user_id":"u-1","is_active":1}]`, "", true},
		// MUTATION: no is_active check — an unfinished account writes.
		{"unfinished", "7xKXtg2CW3", `[{"user_id":"u-1","is_active":0}]`, `"reason":"account_unfinished"`, false},
		{"no account", "7xKXtg2CW3", `[]`, `"AUTH_REQUIRED"`, false},
		// MUTATION: a failed read answered AUTH_REQUIRED — a storage blip signs the user out.
		{"read failed", "7xKXtg2CW3", ``, `"STORAGE_ERROR"`, false},
		{"no jwt", "", `[]`, `"AUTH_REQUIRED"`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ResetHost()
			Host.CallerJWT = tc.jwt
			Host.QueryResults = []string{tc.rows}
			var id string
			var ok bool
			out := captureAck(t, func() { id, ok = RequireFinishedCaller() })
			if ok != tc.ok || (ok && id != "u-1") {
				t.Fatalf("want ok=%v, got (%q, %v)", tc.ok, id, ok)
			}
			if !ok && !strings.Contains(out, tc.want) {
				t.Fatalf("want %s, got %s", tc.want, out)
			}
			if tc.jwt != "" && (len(Host.Queries) != 1 || Host.Queries[0].Query != finishedIdentitySQL) {
				t.Fatalf("one read, of finishedIdentitySQL; got %+v", Host.Queries)
			}
		})
	}
}

func TestAckUnlessFinishedOwner_inABatch(t *testing.T) {
	for _, tc := range []struct {
		name string
		res  DBOpResult
		want string
		ok   bool
	}{
		{"finished", DBOpResult{Rows: []map[string]interface{}{{"wallet_id": "w", "is_active": float64(1)}}}, "", true},
		{"unfinished", DBOpResult{Rows: []map[string]interface{}{{"wallet_id": "w", "is_active": float64(0)}}}, `"reason":"account_unfinished"`, false},
		{"not the account", DBOpResult{}, `"AUTH_FORBIDDEN"`, false},
		{"read failed", DBOpResult{Error: "x"}, `"STORAGE_ERROR"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ResetHost()
			var ok bool
			out := captureAck(t, func() { ok = AckUnlessFinishedOwner(tc.res) })
			if ok != tc.ok {
				t.Fatalf("want %v", tc.ok)
			}
			if !tc.ok && !strings.Contains(out, tc.want) {
				t.Fatalf("want %s, got %s", tc.want, out)
			}
		})
	}
	if op := OwnsFinishedIdentityQuery("u", "w"); op.SQL != ownsFinishedIdentitySQL || len(op.Args) != 2 {
		t.Fatalf("OwnsFinishedIdentityQuery must run ownsFinishedIdentitySQL, got %+v", op)
	}
}

// The statements, for tests/specs/identity-sql to EXECUTE on a real SQLite.
// WRITE_IDENTITY_VECTOR=1 go test -run TestIdentity_vector .
func TestIdentity_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "identity_user", "kind": "query", "sql": identityUserSQL},
		{"name": "owns_identity", "kind": "query", "sql": ownsIdentitySQL},
		{"name": "finished_identity", "kind": "query", "sql": finishedIdentitySQL},
		{"name": "owns_finished_identity", "kind": "query", "sql": ownsFinishedIdentitySQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "identity-ops.json")
	if os.Getenv("WRITE_IDENTITY_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the identity statements changed: WRITE_IDENTITY_VECTOR=1 go test -run TestIdentity_vector .")
	}
}
