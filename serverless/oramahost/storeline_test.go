//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Writing a store line (storeline.go): who it is bound to, what one
// commit holds, and what the owner is told. The statements are EXECUTED against
// a real SQLite by tests/specs/store-line-sql.test.ts (TestStoreLineOps_vectors
// writes them).

func TestDecideBinding_isSection3_6(t *testing.T) {
	cases := []struct {
		name                                string
		caller, held, linked, minted, owner string
		outcome                             string
		err                                 error
	}{
		{"held by the caller: refreshed", "carol", "carol", "", "", "carol", BoundRefreshed, nil},
		{"held by the caller, another's reference: the holder decides", "carol", "carol", "", "dave", "carol", BoundRefreshed, nil},
		// MUTATION: a line moved between live accounts.
		{"held by another: refused", "carol", "dave", "", "", "", "", ErrStoreOtherAccount},
		{"its reference the caller's: bound", "carol", "", "", "carol", "carol", BoundNew, nil},
		// MUTATION: the reference unchecked — anyone claims a purchase made from another account.
		{"its reference another's: refused", "carol", "", "", "dave", "", "", ErrStoreOtherAccount},
		{"no reference (an offer code, a pruned ref): the claimer's", "carol", "", "", "", "carol", BoundNew, nil},
		{"a plan change of the caller's line: bound", "carol", "", "carol", "", "carol", BoundNew, nil},
		{"a plan change of another's line: refused", "carol", "", "dave", "carol", "", "", ErrStoreOtherAccount},
		{"the cron: the holder", "", "dave", "", "", "dave", BoundRefreshed, nil},
		{"the cron: the reference's account", "", "", "", "dave", "dave", BoundNew, nil},
		// MUTATION: the cron binds a purchase to nobody, or to whoever.
		{"the cron, nothing to go by: waits for its claim", "", "", "", "", "", "", ErrStoreUnbound},
	}
	for _, c := range cases {
		owner, outcome, err := DecideBinding(c.caller, c.held, c.linked, c.minted)
		if owner != c.owner || outcome != c.outcome || !errors.Is(err, c.err) {
			t.Errorf("%s: got %q %q %v", c.name, owner, outcome, err)
		}
	}
}

// Fixed times, far from the run's: a line until 2099 grants, one revoked in
// 2020 does not, whenever the spec runs.
const (
	ms2099    = int64(4070908800000) // 2099-01-01
	ms2098    = int64(4039372800000) // 2098-01-01
	ms2020    = int64(1577836800000) // 2020-01-01
	verified1 = int64(1800000000000)
	verified2 = verified1 + 60_000
	verified3 = verified1 + 120_000
)

const carolRef = "6f9619ff-8b86-d011-b42d-00c04fc964ff"

func appleLineAt(expires, verified int64) StoreLine {
	return StoreLine{
		Store: "apple", StoreID: "2000000111", Source: SourceApple, ProductID: bundle + ".vip.1m",
		Tier: "VIP", Period: "1mo", StartsAt: ms2020, ExpiresAt: expires, AccessUntil: expires,
		AutoRenew: true, State: StateActive, Environment: "Sandbox", AccountToken: carolRef, VerifiedAt: verified,
	}
}

func stored(l StoreLine, owner string, grants int) *StoredLine {
	r := rowOf(l)
	auto := r.autoRenew
	s := &StoredLine{SubscriptionID: l.SubscriptionID(), UserID: owner, Tier: l.Tier, State: l.State,
		ExpiresAt: &r.expiresAt, AccessUntil: &r.accessUntil, AutoRenew: &auto,
		StoreProductID: &l.ProductID, StorePeriod: &l.Period, StoreEnvironment: &l.Environment, Grants: grants}
	return s
}

func opsSQL(ops []DBOp) string {
	var b strings.Builder
	for _, op := range ops {
		b.WriteString(op.SQL + "\n")
	}
	return b.String()
}

func TestStoreLineOps_aNewLine_oneCommit(t *testing.T) {
	ResetHost()
	Host.ClockMs = verified1
	l := appleLineAt(ms2099, verified1)
	ops, key, readAt, changed, notice := StoreLineOps("carol", l, nil, nil, carolRef)
	all := opsSQL(ops)
	if !changed || notice != "" || key != "store:"+l.SubscriptionID()+":1800000000000" || readAt != len(ops)-1 {
		t.Fatalf("changed %v notice %q key %q readAt %d", changed, notice, key, readAt)
	}
	// MUTATION: the line, its event, the tier announcement or the consumed
	// reference outside the one commit.
	for _, want := range []string{"INSERT INTO subscriptions", "subscription.updated", "user.tier_changed",
		"INSERT INTO events", "UPDATE store_purchase_intents SET consumed_store_hash"} {
		if !strings.Contains(all, want) && !strings.Contains(argsOf(ops), want) {
			t.Fatalf("the commit holds %q:\n%s", want, all)
		}
	}
	// MUTATION: an older answer finishing late overwrites a newer one.
	if !strings.Contains(ops[0].SQL, "subscriptions.last_verified_at < excluded.last_verified_at") ||
		!strings.Contains(ops[0].SQL, "subscriptions.user_id = excluded.user_id") {
		t.Fatalf("the newest answer wins, for its own account only: %s", ops[0].SQL)
	}
	// MUTATION: the store's id or the reference in the event every device keeps.
	if strings.Contains(SubscriptionLineJSON, "store_id") || strings.Contains(SubscriptionLineJSON, "last_verified") {
		t.Fatal("the event carries no store id and no bookkeeping")
	}
	if !strings.Contains(all, SubscriptionEventJSON) {
		t.Fatal("the event is the row as written, in the shape every line's event has")
	}
	// The consumed reference is marked by the hash, never the id.
	if strings.Contains(argsOf(ops[len(ops)-2:len(ops)-1]), "2000000111") {
		t.Fatalf("the store id in the reference row: %v", ops[len(ops)-2].Args)
	}
}

func argsOf(ops []DBOp) string {
	b, _ := json.Marshal(ops)
	return string(b)
}

func TestStoreLineOps_aPullThatChangedNothing_recordsTheVerificationOnly(t *testing.T) {
	ResetHost()
	l := appleLineAt(ms2099, verified2)
	ops, _, _, changed, _ := StoreLineOps("carol", l, stored(l, "carol", 1), nil, "")
	// MUTATION: an event every 5 minutes for every line — the events log fills
	// with nothing.
	if changed || len(ops) != 2 || !strings.HasPrefix(strings.TrimSpace(ops[0].SQL), "UPDATE subscriptions SET last_verified_at") {
		t.Fatalf("changed %v:\n%s", changed, opsSQL(ops))
	}
}

func TestStoreLineOps_theTierIsAnnouncedOnlyWhenWhatTheLineGrantsMoves(t *testing.T) {
	ResetHost()
	Host.ClockMs = verified2
	prev := appleLineAt(ms2098, verified1)
	renewed := appleLineAt(ms2099, verified2)
	ops, _, _, changed, _ := StoreLineOps("carol", renewed, stored(prev, "carol", 1), nil, "")
	// A renewal: an event, no announcement (the tier did not move).
	if !changed || strings.Contains(argsOf(ops), "user.tier_changed") || !strings.Contains(argsOf(ops), "subscription.updated") {
		t.Fatalf("a renewal:\n%s", argsOf(ops))
	}
	refunded := appleLineAt(ms2099, verified3)
	refunded.State, refunded.AccessUntil, refunded.RevokedAt, refunded.RevokeReason = StateRevoked, ms2020, ms2020, RevokeRefund
	ops, _, _, _, notice := StoreLineOps("carol", refunded, stored(renewed, "carol", 1), nil, "")
	// MUTATION: a refund that does not announce — every contact keeps the badge.
	if !strings.Contains(argsOf(ops), "user.tier_changed") || notice != SubscriptionExpired {
		t.Fatalf("a refund is announced and the owner told: %q\n%s", notice, argsOf(ops))
	}
}

func TestStoreLineOps_aPaymentIssueIsPushedOncePerStateEntered(t *testing.T) {
	ResetHost()
	l := appleLineAt(ms2099, verified2)
	l.State = StateGrace
	_, _, _, _, notice := StoreLineOps("carol", l, stored(appleLineAt(ms2098, verified1), "carol", 1), nil, "")
	if notice != SubscriptionPaymentIssue {
		t.Fatalf("entering grace: %q", notice)
	}
	prev := stored(appleLineAt(ms2098, verified1), "carol", 1)
	grace := StateGrace
	prev.NotifiedState = &grace
	l.ExpiresAt = ms2099 - 1000 // something else changed, the state did not
	_, _, _, _, notice = StoreLineOps("carol", l, prev, nil, "")
	// MUTATION: a push on every pull while the line stays in grace.
	if notice != "" {
		t.Fatalf("told once: %q", notice)
	}
}

func TestStoreLineOps_aGooglePlanChangeEndsTheLineItReplaces(t *testing.T) {
	ResetHost()
	old := StoreLine{Store: "google", StoreID: "old-token-123456", Source: SourceGoogle, ProductID: "premium:p1m",
		Tier: "PREMIUM", Period: "1mo", StartsAt: ms2020, ExpiresAt: ms2099, AccessUntil: ms2099, AutoRenew: true,
		State: StateActive, Environment: "Test", VerifiedAt: verified1}
	nw := old
	nw.StoreID, nw.ProductID, nw.Tier, nw.LinkedStoreID, nw.VerifiedAt = "new-token-654321", "vip:p1m", "VIP", "old-token-123456", verified2
	ops, _, _, _, _ := StoreLineOps("carol", nw, nil, stored(old, "carol", 1), "")
	all := opsSQL(ops)
	// MUTATION: the replaced line left granting — two lines for one subscription.
	if !strings.Contains(all, "WHERE source = 'GOOGLE' AND store_id = ? AND user_id = ?") ||
		strings.Count(argsOf(ops), "subscription.updated") != 2 {
		t.Fatalf("the replaced line ends, with its own event:\n%s", all)
	}
}

// The statements, for tests/specs/store-line-sql.test.ts to execute.
// WRITE_STORE_LINE_VECTORS=1 go test -count=1 -run TestStoreLineOps_vectors .
func TestStoreLineOps_vectors(t *testing.T) {
	ResetHost()
	Host.ClockMs = verified1
	type vector struct {
		Name string `json:"name"`
		Ops  []DBOp `json:"ops"`
	}
	var out []vector
	add := func(name string, ops []DBOp) { out = append(out, vector{name, ops}) }

	first := appleLineAt(ms2098, verified1)
	ops, _, _, _, _ := StoreLineOps("carol", first, nil, nil, carolRef)
	add("carol buys VIP (apple), answer 1", ops)

	renewed := appleLineAt(ms2099, verified2)
	ops, _, _, _, _ = StoreLineOps("carol", renewed, stored(first, "carol", 1), nil, "")
	add("renewed, answer 2", ops)

	stale := appleLineAt(ms2098, verified1+30_000)
	stale.State = StateCanceled
	ops, _, _, _, _ = StoreLineOps("carol", stale, stored(first, "carol", 1), nil, "")
	add("an older answer finishing late", ops)

	refunded := appleLineAt(ms2099, verified3)
	refunded.State, refunded.AccessUntil, refunded.RevokedAt, refunded.RevokeReason = StateRevoked, ms2020, ms2020, RevokeRefund
	refunded.AutoRenew = false
	ops, _, _, _, _ = StoreLineOps("carol", refunded, stored(renewed, "carol", 1), nil, "")
	add("refunded, answer 3", ops)

	theft := appleLineAt(ms2099, verified3+60_000)
	ops, _, _, _, _ = StoreLineOps("dave", theft, nil, nil, "")
	add("dave writes carol's line", ops)

	g := StoreLine{Store: "google", StoreID: "old-token-123456", Source: SourceGoogle, ProductID: "premium:p1m",
		Tier: "PREMIUM", Period: "1mo", StartsAt: ms2020, ExpiresAt: ms2099, AccessUntil: ms2099, AutoRenew: true,
		State: StateActive, Environment: "Test", VerifiedAt: verified1}
	ops, _, _, _, _ = StoreLineOps("carol", g, nil, nil, "")
	add("carol buys Premium (google)", ops)
	up := g
	up.StoreID, up.ProductID, up.Tier, up.LinkedStoreID, up.VerifiedAt = "new-token-654321", "vip:p1m", "VIP", "old-token-123456", verified2
	ops, _, _, _, _ = StoreLineOps("carol", up, nil, stored(g, "carol", 1), "")
	add("carol upgrades on google", ops)

	body, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "store-line-ops.json")
	if os.Getenv("WRITE_STORE_LINE_VECTORS") == "1" {
		if err := os.WriteFile(path, append(body, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(body)+"\n" {
		t.Fatal("the store line's statements changed: run tests/specs/store-line-sql against the new ones — " +
			"WRITE_STORE_LINE_VECTORS=1 go test -count=1 -run TestStoreLineOps_vectors .")
	}
}

// CommitStoreLine end to end against the host fake: reads, binding, the commit,
// the read-back, the push and Google's acknowledgement.
func TestCommitStoreLine_bindsWritesTellsAndAcknowledges(t *testing.T) {
	ResetHost()
	googleSecrets(t)
	Host.ClockMs = verified1
	l := StoreLine{Store: "google", StoreID: "tok-1234567890", Source: SourceGoogle, ProductID: "vip:p1m",
		Tier: "VIP", Period: "1mo", StartsAt: ms2020, ExpiresAt: ms2099, AccessUntil: ms2099, AutoRenew: true,
		State: StateActive, Environment: "Test", AccountToken: carolRef, NeedsAck: true, VerifiedAt: verified1}
	Host.QueryResults = []string{`{"rows":[]}`, `{"rows":[{"user_id":"carol"}]}`, NothingOwed}
	Host.TxResults = []string{TxAuto}
	Host.TxReadRows = map[string]string{"SELECT last_verified_at FROM subscriptions": `[{"last_verified_at":1800000000000}]`}
	Host.HTTPResults = []string{httpAnswer(200, `{"access_token":"a"}`), httpAnswer(200, `{}`)}
	g, _, _ := GoogleConfigured()
	c, err := CommitStoreLine("carol", l, &g)
	if err != nil || !c.Applied || c.Owner != "carol" || c.Outcome != BoundNew {
		t.Fatalf("%+v %v", c, err)
	}
	// MUTATION: no acknowledgement — Play refunds the purchase after three days.
	if len(Host.HTTPCalls) != 2 || !strings.HasSuffix(Host.HTTPCalls[1].URL, "/purchases/subscriptions/vip/tokens/tok-1234567890:acknowledge") {
		t.Fatalf("acknowledged after the commit: %+v", Host.HTTPCalls)
	}
	// The reference read is the one the purchase carries, for its store.
	if q := Host.Queries[1]; !strings.Contains(q.Args, carolRef) || !strings.Contains(q.Args, "google") {
		t.Fatalf("the reference read: %+v", q)
	}
	// MUTATION: the store id or the token in a log line.
	for _, line := range Host.Logs {
		if strings.Contains(line, "tok-1234567890") {
			t.Fatalf("a token in the log: %s", line)
		}
	}
}

func TestCommitStoreLine_aLaterAnswerLandedFirst_owesNothing(t *testing.T) {
	ResetHost()
	Host.ClockMs = verified1
	l := appleLineAt(ms2099, verified1)
	l.State = StateGrace
	Host.QueryResults = []string{`{"rows":[]}`, `{"rows":[{"user_id":"carol"}]}`}
	Host.TxResults = []string{TxAuto}
	Host.TxReadRows = map[string]string{"SELECT last_verified_at FROM subscriptions": `[{"last_verified_at":1800000099999}]`}
	c, err := CommitStoreLine("carol", l, nil)
	// MUTATION: a push for the state an older answer described.
	if err != nil || c.Applied || c.Notice != "" || len(Host.Pushes) != 0 {
		t.Fatalf("%+v %v %v", c, err, Host.Pushes)
	}
}

func TestCommitStoreLine_anotherAccountsPurchase_writesNothing(t *testing.T) {
	ResetHost()
	l := appleLineAt(ms2099, verified1)
	held := `{"rows":[{"subscription_id":"x","user_id":"dave","tier":"VIP","state":"ACTIVE","starts_at":"s","granting":1}]}`
	Host.QueryResults = []string{held, `{"rows":[]}`}
	if _, err := CommitStoreLine("carol", l, nil); !errors.Is(err, ErrStoreOtherAccount) || len(Host.TxOps) != 0 {
		t.Fatalf("%v, %d commits", err, len(Host.TxOps))
	}
	ResetHost()
	if _, err := CommitStoreLine("carol", l, nil); !errors.Is(err, errStoreRead) {
		t.Fatalf("a failed read is not 'no line': %v", err)
	}
}

// Orama's SQL guard (core/pkg/sqlguard/sqlguard.go, the protected names) refuses
// any statement in which a platform table's name appears as a word, an alias
// included, and the host then writes NO envelope: "AS grants" made every store
// claim answer STORAGE_ERROR with no cause.
func TestStoredLineSQL_namesNoTableTheHostGuards(t *testing.T) {
	// MUTATION: the alias back to "grants" — the host refuses the read.
	for _, w := range strings.FieldsFunc(storedLineSQL, func(r rune) bool {
		return !(r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z')
	}) {
		if strings.EqualFold(w, "grants") {
			t.Fatalf("the read names %q, a table Orama's guard protects", w)
		}
	}
}
