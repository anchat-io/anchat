//go:build !wasip1

package oramahost

import "testing"

// The chain rule, per tier and chain. The client's canUseWalletChain
// (tests/specs/wallet-chain-gate.test.ts) states the same table.
func TestWalletChainUnlocked(t *testing.T) {
	cases := []struct {
		tier, chain string
		want        bool
	}{
		{"FREE", "SOL", true}, {"FREE", "solana", true},
		{"FREE", "ETH", false}, {"FREE", "ethereum", false}, {"FREE", "base", false},
		{"FREE", "BTC", false}, {"FREE", "bitcoin", false},
		{"PREMIUM", "solana", true}, {"PREMIUM", "ethereum", true}, {"PREMIUM", "base", true},
		{"PREMIUM", "bitcoin", true}, {"PREMIUM", "ETH", true}, {"PREMIUM", "BTC", true},
		{"VIP", "solana", true}, {"VIP", "ethereum", true}, {"VIP", "base", true},
		{"VIP", "bitcoin", true},
		{"VIP", "dogecoin", false}, {"FREE", "", false},
	}
	for _, c := range cases {
		if got := WalletChainUnlocked(c.tier, c.chain); got != c.want {
			t.Errorf("WalletChainUnlocked(%q, %q) = %v, want %v", c.tier, c.chain, got, c.want)
		}
	}
}

// A Free account's Solana address is its identity address and Free cannot cloak
// it: no chain of a Free account is served to friends.
func TestWalletAddressServedToFriends(t *testing.T) {
	for _, chain := range []string{"SOL", "ETH", "BTC"} {
		if WalletAddressServedToFriends("FREE", chain) {
			t.Errorf("a FREE account's %s address must not be served", chain)
		}
		if !WalletAddressServedToFriends("PREMIUM", chain) || !WalletAddressServedToFriends("VIP", chain) {
			t.Errorf("a paid account's %s address is served", chain)
		}
	}
	if WalletAddressServedToFriends("VIP", "DOGE") {
		t.Error("an unknown chain is never served")
	}
}
