//go:build !wasip1

// The server's clock checks on a roster link: the same authority
// the chain rule judges at `issued_at`, judged again on the database clock.
package oramahost

import "testing"

func authorityFixture() (FakeAccount, FakeDevice, FakeDevice, RosterLink, RosterLink) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	tablet := NewFakeDevice(alice, "android-tablet", 0x22)
	g := BuildGenesis(alice, phone)
	v2 := BuildNext(alice, g, NextLink{Add: []FakeDevice{tablet}, By: &phone})
	return alice, phone, tablet, g, v2
}

func headAt(t *testing.T, alice FakeAccount, links ...RosterLink) *ChainHead {
	t.Helper()
	walk := WalkChain(nil, links, alice.UserID, alice.AccountPublicKey(), nil)
	if walk.Kind != WalkAccepted {
		t.Fatalf("fixture chain refused: %s at %d", walk.At.Reason, walk.At.Version)
	}
	return walk.Head
}

func never() (bool, error) { panic("the recovery state must not be read for this link") }

func TestLinkAuthority_refusesALinkSignedInTheFuture(t *testing.T) {
	alice, phone, _, g, v2 := authorityFixture()
	head := headAt(t, alice, g, v2)
	link := BuildNext(alice, v2, NextLink{By: &phone, IssuedAt: "2026-09-26T00:10:00.000Z"})
	now, _ := ParseStrictTime("2026-09-26T00:00:00.000Z")
	// MUTATION: dropping the future check accepts it.
	if reason, _ := LinkAuthority(head, link, now, never); reason != ReasonIssuedInFuture {
		t.Fatalf("want %s, got %q", ReasonIssuedInFuture, reason)
	}
	// Within the skew it passes, and an OLD issued_at passes too: an outbox
	// delivers late.
	if reason, _ := LinkAuthority(head, link, now+IssuedAtFutureSkewMs, never); reason != "" {
		t.Fatalf("within the skew: want ok, got %q", reason)
	}
}

func TestLinkAuthority_refusesACosignerThatHasLapsedNow(t *testing.T) {
	// Valid at its issued_at, lapsed by the database clock: a lapsed device
	// must not backdate a link to a moment it still was.
	alice, phone, _, g, v2 := authorityFixture()
	head := headAt(t, alice, g, v2)
	link := BuildNext(alice, v2, NextLink{By: &phone, IssuedAt: "2026-09-26T00:00:00.000Z"})
	now, _ := ParseStrictTime("2027-01-01T00:00:00.000Z")
	// MUTATION: dropping the "valid now" check accepts it.
	if reason, _ := LinkAuthority(head, link, now, never); reason != ReasonCosignerExpired {
		t.Fatalf("want %s, got %q", ReasonCosignerExpired, reason)
	}
}

func TestLinkAuthority_aRevivePassesUnlessARecoveryIsPending(t *testing.T) {
	alice, phone, _, g, v2 := authorityFixture()
	head := headAt(t, alice, g, v2)
	at := "2027-01-01T00:00:00.000Z"
	renewed := phone.Renewed(at)
	revive := BuildNext(alice, v2, NextLink{
		By: &phone, Renew: &renewed, Remove: []string{"android-tablet"}, IssuedAt: at,
	})
	if step := ExtendChain(head, revive, alice.AccountPublicKey()); step.Kind != StepExtended {
		t.Fatalf("the revive must extend the chain: %s", step.Reason)
	}
	now, _ := ParseStrictTime(at)
	if reason, err := LinkAuthority(head, revive, now, func() (bool, error) { return false, nil }); err != nil || reason != "" {
		t.Fatalf("a revive with no recovery pending: want ok, got %q (%v)", reason, err)
	}
	// MUTATION: dropping the recovery read lets a drawer phone come back and
	// cancel its owner's recovery.
	if reason, _ := LinkAuthority(head, revive, now, func() (bool, error) { return true, nil }); reason != ReasonReviveBlockedByRecover {
		t.Fatalf("want %s, got %q", ReasonReviveBlockedByRecover, reason)
	}
}

func TestKeepsHeadDevicesOrRenews_acceptsOnlyTheCosignersOwnRenewal(t *testing.T) {
	alice, phone, tablet, _, v2 := authorityFixture()
	at := "2026-10-30T12:00:00.000Z"
	renewed := phone.Renewed(at)
	renewal := BuildNext(alice, v2, NextLink{By: &phone, Renew: &renewed, IssuedAt: at})
	if !KeepsHeadDevicesOrRenews(v2, renewal) {
		t.Fatal("a device's own renewal must be accepted")
	}
	// The tablet listed under a new window by the phone: not a renewal of the
	// co-signer's own, so a changed entry under a known id is an addition.
	bent := renewal
	bent.Devices = append([]RosterEntry(nil), renewal.Devices...)
	for i, d := range bent.Devices {
		if d.DeviceID == tablet.DeviceID {
			bent.Devices[i].CredExpiresAt = "2027-01-01T00:00:00.000Z"
		}
	}
	if KeepsHeadDevicesOrRenews(v2, bent) {
		t.Fatal("another device's entry changed under its id must be refused")
	}
	// A device added outright.
	laptop := NewFakeDevice(alice, "mac-laptop", 0x23)
	added := BuildNext(alice, v2, NextLink{Add: []FakeDevice{laptop}, By: &phone})
	if KeepsHeadDevicesOrRenews(v2, added) {
		t.Fatal("an addition outside device.approve must be refused")
	}
}

func TestDevicesPlusPruned_allowsTheRequestedDeviceAndLapsedPruningOnly(t *testing.T) {
	alice := NewFakeAccount("user-1", 0x11)
	phone := NewFakeDevice(alice, "ios-phone", 0x21)
	old := NewFakeDevice(alice, "android-old", 0x24)
	old.Credential.CreatedAt = "2026-07-01T10:00:00.000Z"
	old.Credential.ExpiresAt = "2026-09-29T10:00:00.000Z"
	g := BuildGenesis(alice, phone)
	withOld := BuildNext(alice, g, NextLink{Add: []FakeDevice{old}, By: &phone})
	newPhone := NewFakeDevice(alice, "ios-new", 0x25)
	at := "2026-10-01T12:00:00.000Z"
	approve := BuildNext(alice, withOld, NextLink{
		Add: []FakeDevice{newPhone}, Remove: []string{old.DeviceID}, By: &phone, IssuedAt: at,
	})
	if !DevicesPlusPruned(withOld, approve, newPhone.DeviceID, newPhone.Credential) {
		t.Fatal("an approval that prunes a lapsed companion must be accepted")
	}
	// Revoking a VALID device in an approval is not pruning.
	valid := NewFakeDevice(alice, "android-valid", 0x26)
	withValid := BuildNext(alice, g, NextLink{Add: []FakeDevice{valid}, By: &phone})
	sneaky := BuildNext(alice, withValid, NextLink{
		Add: []FakeDevice{newPhone}, Remove: []string{valid.DeviceID}, By: &phone, IssuedAt: at,
	})
	// MUTATION: dropping the "lapsed at issued_at" check accepts it.
	if DevicesPlusPruned(withValid, sneaky, newPhone.DeviceID, newPhone.Credential) {
		t.Fatal("an approval that revokes a valid device must be refused")
	}
	// The added entry must describe the requested credential exactly.
	other := NewFakeDevice(alice, "ios-new", 0x27)
	if DevicesPlusPruned(withOld, approve, newPhone.DeviceID, other.Credential) {
		t.Fatal("an approval under another credential must be refused")
	}
}
