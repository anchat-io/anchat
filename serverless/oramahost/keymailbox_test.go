//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

func TestKeyMailboxCursor_readsBackWhatItWrote(t *testing.T) {
	at, row, ok := ParseKeyMailboxCursor(KeyMailboxCursor(1790000000000, 42))
	if !ok || at != 1790000000000 || row != 42 {
		t.Fatalf("got %d %d %v", at, row, ok)
	}
	if at, row, ok := ParseKeyMailboxCursor(""); !ok || at != -1 || row != -1 {
		t.Fatalf("the start of the mailbox is before every row; got %d %d %v", at, row, ok)
	}
}

func TestKeyMailboxCursor_refusesAnythingElse(t *testing.T) {
	for _, c := range []string{"x", "1", "1.2.3", "-1.2", "1.-2", "a.b", "1."} {
		if _, _, ok := ParseKeyMailboxCursor(c); ok {
			t.Fatalf("%q is no cursor", c)
		}
	}
}

func TestKeyMailboxBudget_isChargedToTheAccountsOwnKey(t *testing.T) {
	ResetHost()
	Host.TxResults = []string{TxAuto}
	if !AckKeyMailboxBudgetSpent("user-1", "test") {
		t.Fatal("an account under budget may deposit")
	}
	if len(Host.TxOps) != 1 || !strings.Contains(Host.TxOps[0], `"archivekeymail:user-1"`) {
		t.Fatalf("charged under the account's deposit key; got %v", Host.TxOps)
	}
	if KeyMailboxBudgetRowKey("user-1") != "archivekeymail:user-1" {
		t.Fatal("the vanish deletes the rows under the key they were charged to")
	}
}

func TestMaxSealedShareBytes_isTheLargestControlEnvelope(t *testing.T) {
	if MaxSealedShareBytes != MaxControlEnvelopeBase64 {
		t.Fatal("the deposit bounds are derived from the largest control envelope; the cap is that size")
	}
}
