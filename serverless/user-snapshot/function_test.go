//go:build !wasip1

// user.snapshot answers the account's ids, state and wallets and no profile field: the server holds a person's name, bio and avatar
// only as ciphertext, and the owner's own profile is `profile.fetch` of itself.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSnapshot_readsNoProfileColumn(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The ownership check, the account row, its wallets.
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"user_id":"user-1","is_active":1,"preferences":"","created_at":"t","updated_at":"t"}]`,
		`[{"wallet_id":"w1","user_id":"user-1","chain_type":"SOL","wallet_address":"a","is_primary":1,"created_at":"t"}]`,
	}
	out := oh.RunMain(t, main, `{"user_id":"user-1"}`)
	if !strings.Contains(out, `"is_active":1`) || !strings.Contains(out, `"wallet_address":"a"`) {
		t.Fatalf("the account and its wallets; got %s", out)
	}
	var read string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM users WHERE user_id = ?") {
			read = q.Query
		}
	}
	// MUTATION: `SELECT *` back — every column the table will ever have goes to the caller.
	for _, bad := range []string{"SELECT *", "username", "display_name", "bio", "profile_picture_url", "avatar_encryption_key", "ghost_trail", "server_seq"} {
		if strings.Contains(read, bad) {
			t.Fatalf("the snapshot reads no profile column (%s): %s", bad, read)
		}
	}
}
