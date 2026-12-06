//go:build !wasip1

// A revoke is a link the chain rule accepts, it purges exactly the devices the
// link revokes, and our own retry of one is not a conflict.
//
// The outbox retries a revoke under the same link. An attempt that stored the
// roster and died before its purges used to be answered CONFLICT on every
// retry — the purges and the revocation record skipped for good.
package main

import (
	"bytes"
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
)

func revoke(link oh.RosterLink, ids ...string) string {
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = `"` + id + `"`
	}
	return `{"device_id":"` + ids[0] + `","device_ids":[` + strings.Join(quoted, ",") + `],` +
		oh.Wire(link).RequestFields() + `,"created_at":"2026-09-24T12:00:00.000Z","intent":{"kind":"revoke"}}`
}

// script: the caller, the stored chain, the contacts; the writes commit.
func script(stored ...oh.RosterLink) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	// The caller, the contacts, then the Space seats of the removed devices: none held.
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`, `{"rows":[]}`}
	oh.Host.BatchResults = []string{oh.HeadBatch(alice.AccountPublicKey(), stored...)}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

func allTx() string { return strings.Join(oh.Host.TxOps, "\n") }

func TestRevoke_storesTheLinkThenPurgesTheDevice(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(g, v2)

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("revoke failed: %s", out)
	}
	// The device's push goes with its mailbox row, which names its topics: the row of this device, and no other.
	ops := oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials", "DELETE FROM mailboxes WHERE")
	if got := oh.ArgsOf(ops, "DELETE FROM mailboxes WHERE"); got != fmt.Sprint([]string{"[user-1 ios-b]"}) {
		t.Fatalf("the device's mailbox row (its push topics) must go; got %s", got)
	}
	oh.CommitWith(t, "INTO device_rosters")
}

func TestRevoke_removesEveryOtherDeviceInOneLink(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b", "ios-c"}, By: &phone})
	script(g, v2)

	out := oh.RunMain(t, main, revoke(v3, "ios-b", "ios-c"))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("revoke failed: %s", out)
	}
	ops := oh.CommitWith(t, "INTO revoked_devices")
	if got := oh.ArgsOf(ops, "DELETE FROM device_credentials"); got != fmt.Sprint([]string{"[user-1 ios-b]", "[user-1 ios-c]"}) {
		t.Fatalf("both devices must be purged; got %s", got)
	}
}

func TestRevoke_device_idsMustBeExactlyWhatTheLinkRevokes(t *testing.T) {
	both := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b", "ios-c"}, By: &phone})
	one := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	for name, c := range map[string]struct {
		link oh.RosterLink
		ids  []string
	}{
		"fewer ids than the link revokes": {both, []string{"ios-b"}},
		"more ids than the link revokes":  {one, []string{"ios-b", "ios-c"}},
		"another id":                      {one, []string{"ios-c"}},
	} {
		script(g, v2)
		out := oh.RunMain(t, main, revoke(c.link, c.ids...))
		if !strings.Contains(out, "device_ids_not_revoked_by_link") {
			t.Fatalf("%s: want device_ids_not_revoked_by_link, got %s", name, out)
		}
		if oh.Wrote() {
			t.Fatalf("%s: nothing may be written", name)
		}
	}
}

func TestRevoke_finishesItsOwnEarlierAttemptInsteadOfRefusingIt(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(g, v2, v3)
	// The earlier attempt stored v3 and died before its purge: nothing is
	// recorded for ios-b.
	oh.Host.BatchResults = []string{oh.HeadBatchRecorded(alice.AccountPublicKey(), nil, g, v2, v3)}

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("our own retry must not be a conflict; got %s", out)
	}
	if strings.Contains(allTx(), "INTO device_rosters") {
		t.Fatal("the stored roster must not be written again")
	}
	oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
}

func TestRevoke_refusesADifferentLinkAtTheSameVersion(t *testing.T) {
	stored := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-c"}, By: &phone})
	mine := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	script(g, v2, stored)

	out := oh.RunMain(t, main, revoke(mine, "ios-b"))

	if !strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("another link at this version is a real conflict; got %s", out)
	}
	if oh.Wrote() {
		t.Fatal("nothing may be recorded for a revoke that did not land")
	}
}

func TestRevoke_cosignedByTheDeviceBeingRevokedByAnotherAccountKeyIsRefused(t *testing.T) {
	// A link the account key did not sign: the seed is not this account's.
	mallory := oh.NewFakeAccount("user-1", 0x99)
	forged := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-a"}, By: &tablet})
	forged = oh.SignLink(mallory, forged, tablet.Key)
	script(g, v2)

	out := oh.RunMain(t, main, revoke(forged, "ios-a"))

	if !strings.Contains(out, "bad-account-signature") || oh.Wrote() {
		t.Fatalf("want bad-account-signature and no write, got %s", out)
	}
}

// An attempt that stored its link and lost its
// purge, then was overtaken by another link, was answered "rolled back" on
// every retry — and the purge never ran. The heal runs on every path.
func TestRevoke_aRetryOvertakenByAnotherLinkStillFinishesThePurge(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone})
	v4 := oh.BuildNext(alice, v3, oh.NextLink{By: &phone, ExpiresAt: "2026-11-25T00:00:00.000Z"})
	script(g, v2, v3, v4)
	oh.Host.BatchResults = []string{oh.HeadBatchRecorded(alice.AccountPublicKey(), nil, g, v2, v3, v4)}

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "rolled-back") {
		t.Fatalf("the old link is behind the head; got %s", out)
	}
	ops := oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
	if got := oh.ArgsOf(ops, "DELETE FROM device_credentials"); got != fmt.Sprint([]string{"[user-1 ios-b]"}) {
		t.Fatalf("the lost purge must be finished; got %s", got)
	}
}

// A revocation removes; a link that also adds a
// device is refused, whatever it revokes.
func TestRevoke_aLinkThatAlsoAddsADeviceIsRefused(t *testing.T) {
	thief := oh.NewFakeDevice(alice, "android-thief", 0x66)
	link := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, Add: []oh.FakeDevice{thief}, By: &phone})
	script(g, v2)

	out := oh.RunMain(t, main, revoke(link, "ios-b"))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, oh.ReasonAdditionsOnlyByApproval) {
		t.Fatalf("want AUTH_FORBIDDEN %s, got %s", oh.ReasonAdditionsOnlyByApproval, out)
	}
	if oh.Wrote() {
		t.Fatal("nothing may be written")
	}
}

// verifiedAt is the profile the removing device verified: epoch, version, digest.
func verifiedAt(version int64) *oh.ProfileAtRemoval {
	return &oh.ProfileAtRemoval{State: oh.ProfileVerified, Epoch: 1, Version: version, Digest: bytes.Repeat([]byte{7}, 32)}
}

// The removal commits to the profile its device verified —
// the point a reader holds the removed device's blobs to — and the commit holds its version to the
// stored head (the server cannot judge the digest; the reader does).
func TestRevoke_theRemovalCommitsToTheStoredProfileVersionInTheCommit(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone, Profile: verifiedAt(4)})
	script(g, v2)

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("revoke failed: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters")
	// MUTATION: the profile version not in the roster row's condition — a removal lands naming a
	// version below a blob its device really published (readers then refuse that blob for good),
	// or above it (the removed device may still sign up to it).
	sql := oh.SQLOf(ops, "INTO device_rosters")
	if !strings.Contains(sql, "FROM profiles WHERE user_id = ?) = ?") {
		t.Fatalf("the link is stored only while its removal names the stored profile version; got %s", sql)
	}
	if args := oh.ArgsOf(ops, "INTO device_rosters"); !strings.HasSuffix(args, "user-1 4]]") {
		t.Fatalf("the condition holds the link's value (4); got %s", args)
	}
}

func TestRevoke_aRemovalTheProfileHasMovedPastIsRefusedWithTheHead(t *testing.T) {
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"ios-b"}, By: &phone, Profile: verifiedAt(4)})
	script(g, v2)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	// The caller, the contacts, then (the write lost) the stored profile version.
	oh.Host.QueryResults = []string{oh.Host.QueryResults[0], oh.Host.QueryResults[1], `[{"version":5}]`}

	out := oh.RunMain(t, main, revoke(v3, "ios-b"))

	// MUTATION: the lost write named roster_version_taken — the client rebuilds on the same stale
	// version, forever.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"reason":"`+oh.ReasonRosterProfileVersionStale+`"`) ||
		!strings.Contains(out, `"current_profile_version":5`) {
		t.Fatalf("refused by name with the head; got %s", out)
	}
}
