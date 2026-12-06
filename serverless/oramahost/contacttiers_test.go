//go:build !wasip1

// Who may START a chat with whom is one table, read by the client and the server
// alike. The generated table must give exactly the answers
// the hand-written rule gave before the switch, for every pair of tiers.
package oramahost

import "testing"

// theRuleBeforeTheTable is the hand-written rule the table replaced, kept here as
// the proof that the switch changed nothing the server decides.
func theRuleBeforeTheTable(senderTier, recipientTier string) bool {
	if senderTier == "VIP" {
		return true
	}
	if senderTier == "PREMIUM" {
		return recipientTier != "VIP"
	}
	return recipientTier == "FREE"
}

func TestCanSendContactRequestTo_theTableIsTodaysRuleForEveryPair(t *testing.T) {
	tiers := []string{"FREE", "PREMIUM", "VIP"}
	for _, from := range tiers {
		for _, to := range tiers {
			// MUTATION: a row of contactRequestTiers.json edited (and regenerated) away from the rule.
			if got, want := CanSendContactRequestTo(from, to), theRuleBeforeTheTable(from, to); got != want {
				t.Errorf("%s -> %s: table %v, rule %v", from, to, got, want)
			}
		}
	}
}

func TestCanSendContactRequestTo_aTierTheTableDoesNotNameIsRefused(t *testing.T) {
	// A value the tier resolver never returns is not read as Free.
	for _, c := range [][2]string{{"", "FREE"}, {"GOLD", "FREE"}, {"VIP", "GOLD"}, {"FREE", ""}} {
		if CanSendContactRequestTo(c[0], c[1]) {
			t.Errorf("%q -> %q must be refused", c[0], c[1])
		}
	}
}
