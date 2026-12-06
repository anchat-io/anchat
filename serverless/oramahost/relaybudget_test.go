//go:build !wasip1

package oramahost

import "testing"

// One budget per upstream key. Each provider's rows have a key of
// their own, Helius keeps the key its budget always had (rows spent before the
// change still count), and the vanish is handed every one of them.
func TestRelayBudget_oneKeyPerProviderAndTheVanishGetsThemAll(t *testing.T) {
	keys := RelayBudgetRowKeys("u-1")
	seen := map[string]bool{}
	for _, k := range keys {
		seen[k] = true
	}
	// MUTATION: two providers sharing one key — the EVM door spends Helius's room.
	if len(keys) != len(RelayProviders) || len(seen) != len(keys) {
		t.Fatalf("one key per provider, got %v", keys)
	}
	if RelayBudgetRowKey("u-1", RelayHelius) != "solana-relay:u-1" || SolanaRelayBudgetRowKey("u-1") != "solana-relay:u-1" {
		t.Fatalf("Helius keeps its key: %v", keys)
	}
	// No provider's key is the NFT scan's pool or a wallet's scan key.
	for _, k := range keys {
		if k == NFTVerifyUnfinishedPoolKey || len(k) >= len(NFTVerifyBudgetKeyPrefix) && k[:len(NFTVerifyBudgetKeyPrefix)] == NFTVerifyBudgetKeyPrefix {
			t.Fatalf("a relay key in the scan's range: %s", k)
		}
	}
}
