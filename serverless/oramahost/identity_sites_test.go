//go:build !wasip1

package oramahost

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// EVERY LOOKUP OF AN ACCOUNT BY A WALLET ADDRESS NAMES THE SOLANA ROW, in every function, not only in the helpers here. A statement on
// `wallets` that matches `wallet_address` and does not say chain_type = 'SOL'
// would take a receive address — which nobody proved and which another
// account may list too — for the account.
//
// Read from the source: every string literal of every serverless file, raw
// or interpreted, so a new function that writes its own lookup instead of
// calling IdentityUserID / RequireOwnedUserID fails here, before it ships.
// SQL assembled at run time from several literals is the server SQL lint's
// to read (scripts/serversql); a lookup split that way is not caught here.
var (
	sqlLiteral    = regexp.MustCompile("(?s)`[^`]*`|\"(?:[^\"\\\\\n]|\\\\.)*\"")
	addressMatch  = regexp.MustCompile(`(?i)wallet_address\)?\s*(=|in\b|like\b)`)
	caseFoldMatch = regexp.MustCompile(`(?i)lower\(|nocase`)
)

// addressLookups reads Go source for SQL literals that look an account up by
// wallet address, and says which of them break the identity rule.
func addressLookups(src string) (lookups int, broken []string) {
	for _, lit := range sqlLiteral.FindAllString(src, -1) {
		q := strings.Join(strings.Fields(lit), " ")
		if !strings.Contains(q, "wallets") || strings.Contains(q, "INSERT") || !addressMatch.MatchString(q) {
			continue
		}
		lookups++
		if !strings.Contains(q, "chain_type = 'SOL'") || caseFoldMatch.MatchString(q) {
			broken = append(broken, q)
		}
	}
	return lookups, broken
}

func TestIdentity_everyAddressLookupNamesTheSolanaRow(t *testing.T) {
	files, err := filepath.Glob("../*/*.go")
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		n, broken := addressLookups(string(src))
		checked += n
		for _, q := range broken {
			t.Errorf("%s: an account looked up by address must name the Solana row, matched exactly: %s", f, q)
		}
	}
	// The two statements in identity.go and find-by-wallet's join, at least: a
	// scan that matched nothing would pass while proving nothing.
	if checked < 3 {
		t.Fatalf("matched %d address lookups — the scan is not reading the functions", checked)
	}
}

// The scan reads every way a function spells such a lookup, so the rule above
// holds for them all and not only for the ones written today.
func TestIdentity_theScanReadsEveryFormOfLookup(t *testing.T) {
	q := "`"
	for name, tc := range map[string]struct {
		src    string
		broken bool
	}{
		"raw, no chain":           {"x := " + q + "SELECT user_id FROM wallets WHERE wallet_address = ?" + q, true},
		"interpreted, no chain":   {`x := "SELECT user_id FROM wallets WHERE wallet_address = ? LIMIT 1"`, true},
		"interpreted, LOWER":      {`x := "SELECT user_id FROM wallets WHERE chain_type = 'SOL' AND LOWER(wallet_address) = LOWER(?)"`, true},
		"NOCASE":                  {"x := " + q + "SELECT user_id FROM wallets WHERE chain_type = 'SOL' AND wallet_address = ? COLLATE NOCASE" + q, true},
		"IN list, no chain":       {"x := " + q + "SELECT user_id FROM wallets WHERE wallet_address IN (?, ?)" + q, true},
		"LIKE, no chain":          {"x := " + q + "SELECT user_id FROM wallets WHERE wallet_address LIKE ?" + q, true},
		"the rule":                {"x := " + q + "SELECT user_id FROM wallets WHERE chain_type = 'SOL' AND wallet_address = ?" + q, false},
		"by account, not address": {"x := " + q + "SELECT wallet_address FROM wallets WHERE user_id = ?" + q, false},
	} {
		t.Run(name, func(t *testing.T) {
			n, broken := addressLookups(tc.src)
			if tc.broken && (n != 1 || len(broken) != 1) {
				t.Fatalf("want one broken lookup, got %d lookups, broken %v", n, broken)
			}
			if !tc.broken && len(broken) != 0 {
				t.Fatalf("want none broken, got %v", broken)
			}
		})
	}
}
