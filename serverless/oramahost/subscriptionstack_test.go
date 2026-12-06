//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The rule a payment and a gift code share (subscriptionstack.go): what cannot
// be stacked on, and the expiry a new row gets.

func TestStackConflict(t *testing.T) {
	later := "2099-01-01 00:00:00"
	cases := []struct {
		name   string
		active *ActiveSubscription
		tier   string
		want   string
	}{
		{"nothing active", nil, "VIP", ""},
		{"a lifetime tier is never extended", &ActiveSubscription{Tier: "PREMIUM"}, "VIP", StackLifetime},
		{"a lifetime VIP neither", &ActiveSubscription{Tier: "VIP"}, "PREMIUM", StackLifetime},
		// MUTATION: the downgrade allowed - a Premium on top of a VIP.
		{"a VIP is not given a Premium", &ActiveSubscription{Tier: "VIP", ExpiresAt: &later}, "PREMIUM", StackDowngrade},
		{"a VIP is extended by a VIP", &ActiveSubscription{Tier: "VIP", ExpiresAt: &later}, "VIP", ""},
		{"a Premium is upgraded", &ActiveSubscription{Tier: "PREMIUM", ExpiresAt: &later}, "VIP", ""},
		{"a Premium is extended by a Premium", &ActiveSubscription{Tier: "PREMIUM", ExpiresAt: &later}, "PREMIUM", ""},
	}
	for _, c := range cases {
		if got := StackConflict(c.active, c.tier); got != c.want {
			t.Errorf("%s: want %q, got %q", c.name, c.want, got)
		}
	}
}

func TestReadActiveSubscription_readsTheSharedRow_andAFailedReadIsNotNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"tier":"VIP","expires_at":"2030-01-01 00:00:00"}]`}
	a, ok := ReadActiveSubscription("u1")
	if !ok || a == nil || a.Tier != "VIP" || a.ExpiresAt == nil || *a.ExpiresAt != "2030-01-01 00:00:00" {
		t.Fatalf("want the active VIP row, got %+v ok=%v", a, ok)
	}
	if q := Host.Queries[0].Query; q != ActiveSubscriptionSQL || !strings.Contains(Host.Queries[0].Args, "u1") {
		t.Fatalf("the shared statement, bound to the user: %q %q", q, Host.Queries[0].Args)
	}
	ResetHost()
	Host.QueryResults = []string{`[]`}
	if a, ok := ReadActiveSubscription("u1"); !ok || a != nil {
		t.Fatalf("an empty answer is no active row, got %+v ok=%v", a, ok)
	}
	// MUTATION: a failed read taken for "nothing active" - the account's remaining time is dropped.
	ResetHost()
	if a, ok := ReadActiveSubscription("u1"); ok || a != nil {
		t.Fatalf("a failed read is not an answer, got %+v ok=%v", a, ok)
	}
}

func TestExtendedExpiry_extendsOnlyTheSameTier(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"e":"2031-01-01 00:00:00"}]`}
	got, ok := ExtendedExpiry("u1", "VIP", 180)
	if !ok || got != "2031-01-01 00:00:00" {
		t.Fatalf("got %q ok=%v", got, ok)
	}
	q := Host.Queries[0]
	// MUTATION: the base read from every tier — a VIP month on ten years
	// of Premium becomes ten years of VIP.
	if !strings.Contains(q.Query, "tier = ?") || q.Args != `["u1","VIP",180]` {
		t.Fatalf("the base is the new row's own tier, bound in order: %s %s", q.Query, q.Args)
	}
	// MUTATION: a store line as the base — its time is the store's.
	if !strings.Contains(q.Query, "source NOT IN ('APPLE', 'GOOGLE')") || !strings.Contains(q.Query, SubscriptionGrantsSQL) {
		t.Fatalf("only granting own-time rows: %s", q.Query)
	}
	// One expression with the gift's write.
	if !strings.Contains(q.Query, ExtendedExpirySQL) {
		t.Fatalf("the shared expression: %s", q.Query)
	}
	ResetHost()
	if _, ok := ExtendedExpiry("u1", "VIP", 30); ok {
		t.Fatal("an expiry that could not be computed is not a date")
	}
}

func TestPeriodDays_areThePaymentsAndTheGiftCodes(t *testing.T) {
	// MUTATION: a period of a gift code that grants other days than the same period paid.
	for period, days := range map[string]int{"1mo": 30, "6mo": 180, "1yr": 365} {
		if SubscriptionPeriodDays[period] != days {
			t.Errorf("%s: %d days, want %d", period, SubscriptionPeriodDays[period], days)
		}
	}
	for tier, byPeriod := range subscriptionPriceUSD {
		for period := range byPeriod {
			if _, ok := SubscriptionPeriodDays[period]; !ok {
				t.Errorf("%s %s is priced but has no days", tier, period)
			}
		}
	}
}
