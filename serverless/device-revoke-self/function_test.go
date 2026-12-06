//go:build !wasip1

// device.revoke-self: a public request with
// no session, so the signed link is all that is believed. Each rule it holds a
// link to is a case below, and so is each answer the phone acts on: landed,
// already landed (a lost answer), already removed, and the final refusals by
// name.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice  = oh.NewFakeAccount("user-1", 0x11)
	phone  = oh.NewFakeDevice(alice, "ios-a", 0x21)
	tablet = oh.NewFakeDevice(alice, "ios-b", 0x22)
	laptop = oh.NewFakeDevice(alice, "ios-c", 0x23)

	g  = oh.BuildGenesis(alice, phone)
	v2 = oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet, laptop}, By: &phone})
	// The tablet forgets the account: it removes itself, co-signed by itself.
	tabletLeaves = oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &tablet})
)

func sent(link oh.RosterLink) string {
	return `{"user_id":"` + link.UserID + `",` + oh.Wire(link).RequestFields() + `}`
}

// activeRow is the leaving device's credential row, as ActiveDeviceKey reads it.
func activeRow(d oh.FakeDevice, lapsed int) string {
	return fmt.Sprintf(`{"rows":[{"suite":1,"ed25519_pub":"%s","registered_at_ms":1,"lapsed":%d}]}`,
		oh.B64(d.Credential.Ed25519Pub), lapsed)
}

// script: no caller at all (the request is public), the stored chain, the
// leaving device's credential, the contacts, the Space seats; writes commit.
func script(leaving oh.FakeDevice, stored ...oh.RosterLink) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.QueryResults = []string{activeRow(leaving, 0), `[]`, `{"rows":[]}`}
	oh.Host.BatchResults = []string{pinnedKey(alice), oh.HeadBatch(alice.AccountPublicKey(), stored...)}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

// pinnedKey is the first read: the account key the server pinned, and
// nothing stored at the request's version.
func pinnedKey(a oh.FakeAccount) string {
	return oh.BatchOf([]map[string]interface{}{{"account_public_key": oh.B64(a.AccountPublicKey())}},
		[]map[string]interface{}{}, []map[string]interface{}{{"head_version": 0}}, []map[string]interface{}{})
}

// pinnedKeyHolding is the first read of a chain that holds `link` at its
// version, with `head` the head's version and the device's revocation recorded
// or not.
func pinnedKeyHolding(a oh.FakeAccount, link oh.RosterLink, head int64, recorded bool) string {
	w := oh.Wire(link)
	rec := []map[string]interface{}{}
	if recorded {
		rec = append(rec, map[string]interface{}{"recorded": 1})
	}
	return oh.BatchOf([]map[string]interface{}{{"account_public_key": oh.B64(a.AccountPublicKey())}},
		[]map[string]interface{}{{"roster_blob": w.Blob, "account_sig": w.AccountSig, "cosig": w.Cosig}},
		[]map[string]interface{}{{"head_version": head}}, rec)
}

func allTx() string { return strings.Join(oh.Host.TxOps, "\n") }

// wroteRoster — anything of a removal reached the database: the roster, or a
// purge. The budget's own row is not one.
func wroteRoster() bool {
	tx := allTx()
	return strings.Contains(tx, "INTO device_rosters") || strings.Contains(tx, "INTO revoked_devices")
}

func refusedAs(t *testing.T, out, reason string) {
	t.Helper()
	if !strings.Contains(out, `"reason":"`+reason+`"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want the final refusal %s, got %s", reason, out)
	}
	if wroteRoster() {
		t.Fatalf("%s: nothing of a removal may be written; transactions %v", reason, oh.Host.TxOps)
	}
}

func TestRevokeSelf_storesTheLinkThenPurgesTheLeavingDevice_withNoCaller(t *testing.T) {
	script(tablet, g, v2)

	out := oh.RunMain(t, main, sent(tabletLeaves))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"outcome":"landed"`) {
		t.Fatalf("a self-removal must land; got %s", out)
	}
	// The same commit device.revoke makes: the roster with roster.changed on
	// the account topic (what the other phones apply, as any removal)...
	oh.CommitWith(t, "INTO device_rosters", "INSERT INTO events")
	if !strings.Contains(allTx(), `roster.changed`) {
		t.Fatalf("the account topic must hear roster.changed; got %v", oh.Host.TxOps)
	}
	// ...then the purges of exactly the leaving device.
	ops := oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials", "DELETE FROM mailboxes WHERE")
	if got := oh.ArgsOf(ops, "DELETE FROM device_credentials"); got != fmt.Sprint([]string{"[user-1 ios-b]"}) {
		t.Fatalf("only the leaving device is purged; got %s", got)
	}
	// MUTATION: the budget dropped — a public request for one account unbounded.
	budget := oh.CommitWith(t, "INSERT INTO user_lookups")
	if got := oh.ArgsOf(budget, "INSERT INTO user_lookups"); !strings.Contains(got, "self-revoke:user-1") {
		t.Fatalf("the request is charged to the account it names; got %s", got)
	}
}

func TestRevokeSelf_theAccountsLastDeviceMayLeave(t *testing.T) {
	alone := oh.BuildNext(alice, g, oh.NextLink{Remove: []string{"ios-a"}, By: &phone})
	script(phone, g)

	out := oh.RunMain(t, main, sent(alone))

	if !strings.Contains(out, `"outcome":"landed"`) {
		t.Fatalf("one phone, Forget: it leaves the roster empty; got %s", out)
	}
	oh.CommitWith(t, "INTO device_rosters")
}

func TestRevokeSelf_aLinkOnAHeadThatMovedIsStale(t *testing.T) {
	// The phone signed on v2; another phone removed the laptop meanwhile.
	moved := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-c"}, By: &phone})
	script(tablet, g, v2, moved)

	// MUTATION: a moved head answered as landed — the device stays listed and
	// the phone stops sending.
	refusedAs(t, oh.RunMain(t, main, sent(tabletLeaves)), "link_stale")
}

func TestRevokeSelf_aLinkThatRemovesAnotherDeviceTooIsRefused(t *testing.T) {
	both := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b", "ios-c"}, By: &tablet})
	script(tablet, g, v2)

	// MUTATION: SelfRemovalOnly allowing another live device — a leaving
	// device's key takes the laptop with it.
	refusedAs(t, oh.RunMain(t, main, sent(both)), "not_self_removal")
}

func TestRevokeSelf_aLinkThatAddsADeviceIsRefused(t *testing.T) {
	thief := oh.NewFakeDevice(alice, "android-thief", 0x66)
	adds := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, Add: []oh.FakeDevice{thief}, By: &tablet})
	script(tablet, g, v2)

	// MUTATION: the head's devices not held — an addition rides a removal.
	refusedAs(t, oh.RunMain(t, main, sent(adds)), "not_self_removal")
}

func TestRevokeSelf_aLinkThatRemovesSomeoneElseIsRefusedBeforeAnyRead(t *testing.T) {
	// device.revoke's shape: the phone removes the tablet. Not a self-removal,
	// whoever sends it: it never reaches the chain.
	other := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(tablet, g, v2)

	// MUTATION: RevokesItsSigner dropped — any removal link, sent with no session.
	refusedAs(t, oh.RunMain(t, main, sent(other)), "not_self_removal")
	if len(oh.Host.Queries) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused from the link alone, with nothing read or charged; got %v %v", oh.Host.Queries, oh.Host.TxOps)
	}
}

func TestRevokeSelf_aWrongSignatureIsRefused(t *testing.T) {
	// The tablet's link co-signed by another key: not the leaving device's.
	cosig := oh.SignLink(alice, tabletLeaves, phone.Key)
	// The account key of another seed.
	mallory := oh.NewFakeAccount("user-1", 0x99)
	account := oh.SignLink(mallory, tabletLeaves, tablet.Key)
	for rule, link := range map[string]oh.RosterLink{oh.RefuseBadCosignature: cosig, oh.RefuseBadAccountSignature: account} {
		script(tablet, g, v2)
		out := oh.RunMain(t, main, sent(link))
		// MUTATION: the chain rule's verdict not mapped — a forged link lands.
		refusedAs(t, out, "signature_invalid")
		if !strings.Contains(out, `"rule":"`+rule+`"`) {
			t.Fatalf("the rule's own name rides along (%s); got %s", rule, out)
		}
	}
}

func TestRevokeSelf_aDeviceThatIsNotActiveNowIsRefused(t *testing.T) {
	for name, row := range map[string]string{
		"lapsed by the database clock": activeRow(tablet, 1),
		"no credential registered":     `{"rows":[]}`,
	} {
		script(tablet, g, v2)
		oh.Host.QueryResults[0] = row
		out := oh.RunMain(t, main, sent(tabletLeaves))
		// MUTATION: the standing not asked — a device the server no longer
		// counts as active signs a roster change.
		refusedAs(t, out, "device_not_active")
		if name == "lapsed by the database clock" && !strings.Contains(out, `"standing":"expired"`) {
			t.Fatalf("%s: say which standing; got %s", name, out)
		}
	}
}

func TestRevokeSelf_theSameLinkAgainIsAnsweredAsLanded_andItsPurgesFinished(t *testing.T) {
	// The first send landed and its answer was lost; the phone sends it again
	// at the next launch. Idempotent, not stale: the debt is paid.
	script(tablet, g, v2, tabletLeaves)
	oh.Host.BatchResults = []string{pinnedKey(alice), oh.HeadBatchRecorded(alice.AccountPublicKey(), nil, g, v2, tabletLeaves)}
	oh.Host.QueryResults = []string{`[]`, `{"rows":[]}`}

	out := oh.RunMain(t, main, sent(tabletLeaves))

	// MUTATION: StepUnchanged answered as a refusal — the phone drops a link
	// that landed as if it had not, or keeps resending it for ever.
	if !strings.Contains(out, `"outcome":"already_landed"`) {
		t.Fatalf("our own landed link is not a conflict; got %s", out)
	}
	if strings.Contains(allTx(), "INTO device_rosters") {
		t.Fatal("the stored roster must not be written again")
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}

func TestRevokeSelf_aLandedLinkOvertakenByAnotherIsAnsweredAsRemoved(t *testing.T) {
	v4 := oh.BuildNext(alice, tabletLeaves, oh.NextLink{Remove: []string{"ios-c"}, By: &phone})
	script(tablet, g, v2, tabletLeaves, v4)

	out := oh.RunMain(t, main, sent(tabletLeaves))

	// MUTATION: RevokedEver not asked — a link that landed and was built on
	// reads as stale, and the phone tells the owner to remove a device that is
	// gone.
	if !strings.Contains(out, `"outcome":"already_removed"`) {
		t.Fatalf("the device is off the chain already; got %s", out)
	}
	if wroteRoster() {
		t.Fatal("nothing to write")
	}
}

func TestRevokeSelf_aStaleLinkWithAForgedSignatureIsNotAnsweredAsRemoved(t *testing.T) {
	v4 := oh.BuildNext(alice, tabletLeaves, oh.NextLink{Remove: []string{"ios-c"}, By: &phone})
	mallory := oh.NewFakeAccount("user-1", 0x99)
	forged := oh.SignLink(mallory, tabletLeaves, tablet.Key)
	script(tablet, g, v2, tabletLeaves, v4)

	// MUTATION: the signatures not checked behind the head — anyone learns, with
	// no session, which of an account's devices left.
	refusedAs(t, oh.RunMain(t, main, sent(forged)), "signature_invalid")

	// The account's signature over a co-signature the leaving device never made.
	cosigned := oh.SignLink(alice, tabletLeaves, phone.Key)
	script(tablet, g, v2, tabletLeaves, v4)
	// MUTATION: only the account signature checked behind the head — a seed
	// holder alone is answered as the device.
	refusedAs(t, oh.RunMain(t, main, sent(cosigned)), "signature_invalid")
}

func TestRevokeSelf_aLapsedCompanionIsPrunedWithIt(t *testing.T) {
	// The laptop's credential ran out before the tablet's Forget: the chain
	// rule makes every link prune it, so the leaving link must too.
	short := laptop
	short.Credential.ExpiresAt = "2026-10-01T00:00:00.000Z"
	head := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet, short}, By: &phone})
	issued := "2026-10-02T00:00:00.000Z"
	leaves := oh.BuildNext(alice, head, oh.NextLink{Remove: []string{"ios-b", "ios-c"}, By: &tablet, IssuedAt: issued})
	script(tablet, g, head)
	ms, _ := oh.ParseStrictTime(issued)
	oh.Host.ClockMs = ms

	out := oh.RunMain(t, main, sent(leaves))

	// MUTATION: pruning refused — a Forget beside a phone left in a drawer
	// could never leave.
	if !strings.Contains(out, `"outcome":"landed"`) {
		t.Fatalf("the lapsed companion goes with it; got %s", out)
	}
}

func TestRevokeSelf_overBudgetIsRetryable_andWritesNoRemoval(t *testing.T) {
	script(tablet, g, v2)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`}
	stamps := make([]map[string]interface{}, 0, oh.SelfRevokesPerHour)
	for i := 0; i < oh.SelfRevokesPerHour; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": oh.FakeNowMs() - int64(1000*(i+1))})
	}
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		oh.BatchOf(stamps, []map[string]interface{}{{"hour_limit": oh.SelfRevokesPerHour}}))

	out := oh.RunMain(t, main, sent(tabletLeaves))

	// Retryable: the phone keeps the link and sends it later.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, oh.ReasonSelfRevokeBudget) {
		t.Fatalf("want a retryable RATE_LIMITED; got %s", out)
	}
	if wroteRoster() {
		t.Fatal("nothing of a removal may be written over budget")
	}
}

func TestRevokeSelf_anAccountWithNoRosterIsAFinalRefusal_andCostsNoBudget(t *testing.T) {
	script(tablet)
	oh.Host.BatchResults = []string{oh.BatchOf([]map[string]interface{}{}, []map[string]interface{}{},
		[]map[string]interface{}{{"head_version": 0}}, []map[string]interface{}{})}

	refusedAs(t, oh.RunMain(t, main, sent(tabletLeaves)), "no_roster")
	if oh.Wrote() {
		t.Fatalf("no budget row for an account with no chain; got %v", oh.Host.TxOps)
	}
}

func TestRevokeSelf_aRequestWhoseUserIsNotTheLinksIsUnreadable(t *testing.T) {
	script(tablet, g, v2)
	raw := strings.Replace(sent(tabletLeaves), `"user_id":"user-1"`, `"user_id":"user-2"`, 1)

	refusedAs(t, oh.RunMain(t, main, raw), "link_unreadable")
}

func TestRevokeSelf_aLinkTheAccountDidNotSignCostsNoBudgetAndNoChainRead(t *testing.T) {
	// A stranger who knows the user id signs the tablet's removal with a seed
	// of their own (a co-signature they can make: the link carries the key it
	// is checked under). Sent ten times an hour, it used to spend the owner's
	// self-removal budget, so the real Forget was refused RATE_LIMITED.
	mallory := oh.NewFakeAccount("user-1", 0x99)
	forged := oh.SignLink(mallory, tabletLeaves, tablet.Key)
	script(tablet, g, v2)

	out := oh.RunMain(t, main, sent(forged))

	refusedAs(t, out, "signature_invalid")
	// MUTATION: the pinned-key check moved after AckSelfRevokeBudgetSpent (or
	// removed) — the budget row is written and the whole chain is read for a
	// link nobody of the account signed.
	if strings.Contains(allTx(), "user_lookups") {
		t.Fatalf("a forged link spends no budget; got %v", oh.Host.TxOps)
	}
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "account_identities") ||
		strings.Contains(oh.Host.TxOps[0], "ORDER BY roster_version") {
		t.Fatalf("want the first read alone, no chain read; got %v", oh.Host.TxOps)
	}
}

// A link the chain already holds, its device's revocation recorded, is answered
// from the first read: every stored link is served to contacts, so
// a replay of an old Forget must not spend the account's budget again.
func TestRevokeSelf_aStoredLinkReplayedCostsNoBudgetAndNoChainRead(t *testing.T) {
	v4 := oh.BuildNext(alice, tabletLeaves, oh.NextLink{Remove: []string{"ios-c"}, By: &phone})
	for _, c := range []struct {
		head    int64
		outcome string
	}{{3, "already_landed"}, {4, "already_removed"}} {
		script(tablet, g, v2, tabletLeaves, v4)
		oh.Host.BatchResults[0] = pinnedKeyHolding(alice, tabletLeaves, c.head, true)
		out := oh.RunMain(t, main, sent(tabletLeaves))
		if !strings.Contains(out, `"outcome":"`+c.outcome+`"`) {
			t.Fatalf("head %d: %s", c.head, out)
		}
		// MUTATION: the stored-link answer dropped — a contact replays an old
		// Forget ten times an hour and the owner's next Forget is RATE_LIMITED.
		if len(oh.Host.TxOps) != 1 || strings.Contains(allTx(), "user_lookups") {
			t.Fatalf("head %d: answered from the first read alone; got %v", c.head, oh.Host.TxOps)
		}
	}
	// Its purge unfinished (no revocation recorded): the whole way, which
	// finishes it.
	script(tablet, g, v2, tabletLeaves)
	oh.Host.BatchResults = []string{pinnedKeyHolding(alice, tabletLeaves, 3, false),
		oh.HeadBatchRecorded(alice.AccountPublicKey(), nil, g, v2, tabletLeaves)}
	oh.Host.QueryResults = []string{`[]`, `{"rows":[]}`}
	out := oh.RunMain(t, main, sent(tabletLeaves))
	if !strings.Contains(out, `"outcome":"already_landed"`) {
		t.Fatalf("an unfinished purge is finished: %s", out)
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}
