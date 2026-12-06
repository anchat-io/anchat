//go:build !wasip1

// roster.publish stores a link only when the chain rule accepts it,
// and a genesis only once the recovery vault it commits to is confirmed
// (vault first).
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice  = oh.NewFakeAccount("user-1", 0x11)
	phone  = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	tablet = oh.NewFakeDevice(alice, "android-tablet", 0x22)
	thief  = oh.NewFakeDevice(alice, "android-thief", 0x66)
	// The first phone's hardware key: the session its genesis is published through.
	phoneSession = oh.NewFakeSessionKey(0x61)
)

// genesisProof is the binding proof a genesis carries, and the session it is
// published through: called after script(), as every genesis body is built.
func genesisProof() string {
	oh.Host.CallerDeviceID = phoneSession.Did
	return phoneSession.BindingProofJSON(alice.UserID, phone.DeviceID, phone.Key)
}

func body(link oh.RosterLink, extra string) string {
	return `{` + oh.Wire(link).RequestFields() +
		`,"account_public_key":"` + oh.B64(alice.AccountPublicKey()) + `"` +
		`,"created_at":"2026-09-25T10:00:00.000Z"` + extra +
		`,"intent":{"kind":"whatever"}}`
}

func genesisBody() string {
	return body(oh.BuildGenesis(alice, phone), `,"credential":"`+phone.WireCredential(alice)+`"`+phone.DeliveryKeysJSON()+genesisProof())
}

// script: the caller, the stored chain, the contacts, then (genesis) no other
// account holding the device id, and the vault.
func script(head string, vault string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`}
	if vault != "" {
		oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`, vault)
	}
	oh.Host.BatchResults = []string{head}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

func confirmedVault(pub []byte) string {
	return `{"rows":[{"recovery_pub":"` + oh.B64(pub) + `","confirmed_at":"2026-09-25T09:59:00.000Z"}]}`
}

func wrote() bool { return oh.Wrote() }

func TestGenesis_isRefusedWithoutAConfirmedVaultForItsRecoveryKey(t *testing.T) {
	other := oh.NewFakeAccount("user-1", 0x44)
	cases := map[string]struct {
		vault  string
		reason string
	}{
		"no vault":          {`{"rows":[]}`, "recovery_vault_missing"},
		"unconfirmed vault": {`{"rows":[{"recovery_pub":"` + oh.B64(alice.RecoveryPublicKey()) + `","confirmed_at":null}]}`, "recovery_vault_unconfirmed"},
		"another R":         {confirmedVault(other.RecoveryPublicKey()), "recovery_key_mismatch"},
	}
	for name, c := range cases {
		script(oh.HeadBatch(nil), c.vault)
		out := oh.RunMain(t, main, genesisBody())
		if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, c.reason) {
			t.Fatalf("%s: want CONFLICT %s, got %s", name, c.reason, out)
		}
		if wrote() {
			t.Fatalf("%s: nothing may be written", name)
		}
	}
}

func TestGenesis_withItsVaultStoresTheRosterPinsTheKeyAndRegistersTheDevice(t *testing.T) {
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))

	out := oh.RunMain(t, main, genesisBody())

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("genesis refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INTO account_identities", "INTO device_credentials", "INTO events")
	if got := oh.ArgsOf(ops, "INTO device_credentials"); !strings.Contains(got, "ios-phone") {
		t.Fatalf("the genesis device must be registered; got %s", got)
	}
}

// The genesis device's delivery key is stored beside its credential, and
// only the key the credential commits to.
func TestGenesis_registersTheDeliveryKeyItsCredentialCommitsTo(t *testing.T) {
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))
	out := oh.RunMain(t, main, genesisBody())
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("genesis refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_credentials")
	// MUTATION: CredentialRowOp writes no delivery key - the device is served without one.
	if got := oh.ArgsOf(ops, "INTO device_credentials"); !strings.Contains(got, oh.B64(phone.DeliveryMlkemPub)) {
		t.Fatalf("the delivery key must be registered with the credential; got %s", got)
	}
}

func TestGenesis_withoutItsDeliveryKeyOrWithAnotherIsRefusedByName(t *testing.T) {
	other := oh.NewFakeDevice(alice, "ios-other", 0x31)
	for name, c := range map[string]struct{ keys, reason string }{
		"none":    {"", oh.ReasonDeliveryKeysMissing},
		"another": {other.DeliveryKeysJSON(), oh.ReasonDeliveryKeysMismatch},
	} {
		script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))
		// MUTATION: ReadDeliveryKeys skipped in publishGenesis - any keys are stored beside the credential.
		out := oh.RunMain(t, main, body(oh.BuildGenesis(alice, phone), `,"credential":"`+phone.WireCredential(alice)+`"`+c.keys+genesisProof()))
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, c.reason) || wrote() {
			t.Fatalf("%s: want VALIDATION_FAILED %s and no write, got %s", name, c.reason, out)
		}
	}
}

// A renewal replaces the delivery key in the row with the one the renewed
// credential commits to, and refuses any other.
func TestRenewal_rotatesTheStoredDeliveryKey(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	at := "2026-09-25T23:00:00.000Z"
	renewed := phone.Renewed(at)
	link := oh.BuildNext(alice, g, oh.NextLink{By: &phone, Renew: &renewed, IssuedAt: at})

	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	// MUTATION: ReadDeliveryKeys skipped in publishNext - the old key stays beside the new credential.
	out := oh.RunMain(t, main, body(link, `,"credential":"`+renewed.WireCredential(alice)+`"`+phone.DeliveryKeysJSON()))
	if !strings.Contains(out, oh.ReasonDeliveryKeysMismatch) || wrote() {
		t.Fatalf("the old delivery key beside a renewed credential: want %s, got %s", oh.ReasonDeliveryKeysMismatch, out)
	}

	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	out = oh.RunMain(t, main, body(link, `,"credential":"`+renewed.WireCredential(alice)+`"`+renewed.DeliveryKeysJSON()))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a renewal must be stored: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE device_credentials")
	// MUTATION: CredentialRowUpdate leaves the delivery columns alone.
	if got := oh.ArgsOf(ops, "UPDATE device_credentials"); !strings.Contains(got, oh.B64(renewed.DeliveryX25519Pub)) {
		t.Fatalf("the renewed delivery key must replace the old one; got %s", got)
	}
}

func TestGenesis_withoutItsCredentialIsRefused(t *testing.T) {
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))
	out := oh.RunMain(t, main, body(oh.BuildGenesis(alice, phone), ""))
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || wrote() {
		t.Fatalf("want VALIDATION_FAILED and no write, got %s", out)
	}
}

func TestDeviceLink_withABadCosignatureIsRefused(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	next := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	// The seed holder re-signs as the account but cannot co-sign as the phone:
	// a co-signature by another key, then a valid account signature over it.
	forged := oh.SignLink(alice, next, thief.Key)
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(forged, ""))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "bad-cosignature") {
		t.Fatalf("want AUTH_FORBIDDEN bad-cosignature, got %s", out)
	}
	if wrote() {
		t.Fatal("nothing may be written for a refused link")
	}
}

func TestDeviceLink_cosignedByADeviceTheChainNeverListedIsRefused(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	forged := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{thief}, By: &thief})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(forged, ""))

	if !strings.Contains(out, "cosigner-not-active") || wrote() {
		t.Fatalf("want cosigner-not-active and no write, got %s", out)
	}
}

func TestDeviceLink_thatExtendsTheHeadIsStoredAndAnnounced(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	next := oh.BuildNext(alice, g, oh.NextLink{By: &phone, IssuedAt: "2026-09-25T18:00:00.000Z"})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(next, ""))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("an expiry refresh must be stored: %s", out)
	}
	oh.CommitWith(t, "INTO device_rosters", "INTO events")
}

func TestDeviceLink_ourOwnRetryIsNotAConflict(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	script(oh.HeadBatch(alice.AccountPublicKey(), g, v2), "")

	out := oh.RunMain(t, main, body(v2, ""))

	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("the same link at the head is our own retry; got %s", out)
	}
}

func TestDeviceLink_aGapIsAConflictTheWriterRebuildsOn(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	v3 := oh.BuildNext(alice, v2, oh.NextLink{By: &tablet})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(v3, ""))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "version-gap") {
		t.Fatalf("want CONFLICT version-gap, got %s", out)
	}
}

func TestRecoveryLink_isRefusedHere(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	rec := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, Remove: []string{"ios-phone"}})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(rec, ""))

	if !strings.Contains(out, "recovery_via_recovery_start") || wrote() {
		t.Fatalf("a recovery roster goes through recovery.start; got %s", out)
	}
}

func TestDeviceLink_thatRevokesADevicePurgesIt(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	v2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	v3 := oh.BuildNext(alice, v2, oh.NextLink{Remove: []string{"android-tablet"}, By: &phone})
	script(oh.HeadBatch(alice.AccountPublicKey(), g, v2), "")
	// After the caller and the contacts: the Space seats of the removed
	// devices, none held.
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)

	out := oh.RunMain(t, main, body(v3, ""))

	if !strings.Contains(out, `"ok":true`) || strings.Contains(out, "seats_unread") {
		t.Fatalf("publish failed: %s", out)
	}
	ops := oh.CommitWith(t, "INTO revoked_devices", "DELETE FROM device_credentials")
	if got := oh.ArgsOf(ops, "DELETE FROM device_credentials"); got != fmt.Sprint([]string{"[user-1 android-tablet]"}) {
		t.Fatalf("the removed device's credential must go; got %s", got)
	}
}

// A device joins only through device.approve (the
// owner's code check) or recovery.complete (the 24 hours). A seed holder's
// link that adds one here — co-signed by a real device's key — is refused.
func TestDeviceLink_thatAddsADeviceIsRefused(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	adds := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &phone})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(adds, ""))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "additions_only_by_approval") || wrote() {
		t.Fatalf("want AUTH_FORBIDDEN additions_only_by_approval and no write, got %s", out)
	}
}

// A link that lost its version wrote its events
// anyway — "roster.changed" for a roster that was never stored.
func TestDeviceLink_thatLosesItsVersionAnnouncesNothing(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	next := oh.BuildNext(alice, g, oh.NextLink{By: &phone, IssuedAt: "2026-09-25T18:00:00.000Z"})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	oh.Host.TxResults = []string{oh.TxAutoLost}

	out := oh.RunMain(t, main, body(next, ""))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "roster_version_taken") {
		t.Fatalf("want CONFLICT roster_version_taken, got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INTO events")
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO events") && !strings.Contains(op.SQL, "FROM device_rosters") {
			t.Fatalf("an event not conditional on the roster landing: %s", op.SQL)
		}
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatal("a roster that was not stored wakes no one")
	}
	if len(oh.Host.TxOps) != 2 { // the chain read, then the one commit
		t.Fatalf("nothing is announced to contacts for a link that did not land; transactions: %d", len(oh.Host.TxOps))
	}
}

// Every CONFLICT a roster writer answers carries a
// machine-readable reason.
func TestLink_underAnotherPinnedAccountKeyIsAConflictWithAReason(t *testing.T) {
	other := oh.NewFakeAccount("user-1", 0x44)
	g := oh.BuildGenesis(alice, phone)
	script(oh.HeadBatch(other.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(oh.BuildNext(alice, g, oh.NextLink{By: &phone}), ""))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"reason":"account_key_mismatch"`) {
		t.Fatalf("want CONFLICT account_key_mismatch, got %s", out)
	}
}

// An account created without recovery words commits to no
// recovery key, and is accepted only where no confirmed vault exists.
func genesisWithoutWords() string {
	g := oh.BuildGenesis(alice, phone)
	g.RecoveryPub = oh.NoRecoveryKey
	g = oh.SignLink(alice, g, phone.Key)
	return body(g, `,"credential":"`+phone.WireCredential(alice)+`"`+phone.DeliveryKeysJSON()+genesisProof())
}

func TestGenesis_withoutRecoveryWordsIsStoredWhenNoConfirmedVaultExists(t *testing.T) {
	script(oh.HeadBatch(nil), `{"rows":[]}`)

	out := oh.RunMain(t, main, genesisWithoutWords())

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a genesis without words must be stored; got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INTO device_credentials", "DELETE FROM recovery_vaults")
	if got := oh.ArgsOf(ops, "DELETE FROM recovery_vaults"); !strings.Contains(got, "user-1") {
		t.Fatalf("a vault left unconfirmed is dropped with the genesis; got %s", got)
	}
}

func TestGenesis_withoutRecoveryWordsIsRefusedOverAConfirmedVault(t *testing.T) {
	// Another holder of the seed confirmed their words first: a genesis may not
	// slip past them by claiming there are none.
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))

	out := oh.RunMain(t, main, genesisWithoutWords())

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_key_mismatch") || wrote() {
		t.Fatalf("want CONFLICT recovery_key_mismatch and no write, got %s", out)
	}
}

// The vault is read before the commit, so a confirmation can
// land between the two. The genesis row is written only while no confirmed
// vault exists, and a genesis refused on that says so — it is not a version
// another link took.
func TestGenesis_withoutRecoveryWordsLosesToAVaultConfirmedBeforeItsCommit(t *testing.T) {
	script(oh.HeadBatch(nil), `{"rows":[]}`)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[{"n":1}]}`)

	out := oh.RunMain(t, main, genesisWithoutWords())

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_key_mismatch") {
		t.Fatalf("want CONFLICT recovery_key_mismatch, got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters")
	if !strings.Contains(ops[0].SQL, "confirmed_at IS NOT NULL") {
		t.Fatalf("the genesis row must be conditional on no confirmed vault; got %s", ops[0].SQL)
	}

	// Lost, with no confirmed vault: another genesis took the version.
	script(oh.HeadBatch(nil), `{"rows":[]}`)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[{"n":0}]}`)
	if out := oh.RunMain(t, main, genesisWithoutWords()); !strings.Contains(out, "roster_version_taken") {
		t.Fatalf("want roster_version_taken, got %s", out)
	}
}

// A renewal registers the renewed credential in the link's own
// commit — the same keys, a new window — and the roster row is written only
// while the device holds a credential with those keys.
func TestRenewal_registersTheRenewedCredentialWithItsLink(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	at := "2026-09-25T23:00:00.000Z"
	renewed := phone.Renewed(at)
	link := oh.BuildNext(alice, g, oh.NextLink{By: &phone, Renew: &renewed, IssuedAt: at})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")

	out := oh.RunMain(t, main, body(link, `,"credential":"`+renewed.WireCredential(alice)+`"`+renewed.DeliveryKeysJSON()))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a renewal must be stored: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "UPDATE device_credentials", "INTO events")
	args := oh.ArgsOf(ops, "UPDATE device_credentials")
	if !strings.Contains(args, at) || !strings.Contains(args, renewed.Credential.ExpiresAt) {
		t.Fatalf("the renewed window must be written; got %s", args)
	}
	// The roster row is guarded by the device holding these keys.
	if got := oh.SQLOf(ops, "INTO device_rosters"); !strings.Contains(got, "FROM device_credentials") {
		t.Fatalf("the roster row must be guarded by the credential row; got %s", got)
	}
}

func TestRenewal_withoutItsCredentialIsRefused(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	at := "2026-09-25T23:00:00.000Z"
	renewed := phone.Renewed(at)
	link := oh.BuildNext(alice, g, oh.NextLink{By: &phone, Renew: &renewed, IssuedAt: at})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	out := oh.RunMain(t, main, body(link, ""))
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || wrote() {
		t.Fatalf("want VALIDATION_FAILED and no write, got %s", out)
	}
}

func TestRenewal_withAnotherCredentialThanTheLinkCarriesIsRefused(t *testing.T) {
	// MUTATION: dropping the hash comparison registers a credential no
	// verifier will match against the roster.
	g := oh.BuildGenesis(alice, phone)
	at := "2026-09-25T23:00:00.000Z"
	renewed := phone.Renewed(at)
	link := oh.BuildNext(alice, g, oh.NextLink{By: &phone, Renew: &renewed, IssuedAt: at})
	other := phone.Renewed("2026-09-25T23:30:00.000Z")
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	out := oh.RunMain(t, main, body(link, `,"credential":"`+other.WireCredential(alice)+`"`+other.DeliveryKeysJSON()))
	if !strings.Contains(out, "renewal_credential_mismatch") || wrote() {
		t.Fatalf("want renewal_credential_mismatch and no write, got %s", out)
	}
}

// A link whose co-signer has lapsed by the database clock is refused
// even when it was valid at the link's own issued_at.
func TestDeviceLink_byACosignerLapsedNowIsRefused(t *testing.T) {
	g := oh.BuildGenesis(alice, phone)
	link := oh.BuildNext(alice, g, oh.NextLink{By: &phone, IssuedAt: "2026-09-25T18:00:00.000Z"})
	script(oh.HeadBatch(alice.AccountPublicKey(), g), "")
	oh.Host.ClockMs, _ = oh.ParseStrictTime("2027-01-01T00:00:00.000Z")
	out := oh.RunMain(t, main, body(link, ""))
	if !strings.Contains(out, "cosigner_expired") || wrote() {
		t.Fatalf("want cosigner_expired and no write, got %s", out)
	}
}

// Device ids are one namespace across accounts. A genesis
// naming a device id another account holds live is refused by name — else it
// could revoke that id and empty the other account's key mailbox.
func TestGenesis_aDeviceIDAnotherAccountHoldsIsRefused(t *testing.T) {
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))
	oh.Host.QueryResults[2] = `{"rows":[{"device_id":"ios-phone"}]}`

	out := oh.RunMain(t, main, genesisBody())

	// MUTATION: dropping the check stores the genesis.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, oh.ReasonDeviceIDTaken) || wrote() {
		t.Fatalf("want CONFLICT %s and no write, got %s", oh.ReasonDeviceIDTaken, out)
	}
	if q := oh.Host.Queries[2]; !strings.Contains(q.Query, "user_id != ?") ||
		!strings.Contains(q.Args, `"ios-phone"`) || !strings.Contains(q.Args, `"user-1"`) {
		t.Fatalf("the lookup asks about another account's live credential; got %+v", q)
	}
}

// The first device's session is bound in its genesis's own commit,
// from the proof both keys made over it. The account's first device is an
// ACTIVE one at the gateway; one removed before its first device.bind would
// otherwise be on file nowhere, ended by no device of the account.
func TestGenesis_bindsTheSessionItIsPublishedThrough(t *testing.T) {
	script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))

	out := oh.RunMain(t, main, genesisBody())

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("genesis refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_rosters", "INSERT INTO device_session_bindings")
	proof := phoneSession.Proof(alice.UserID, phone.DeviceID, phone.Key)
	// MUTATION: no binding at genesis.
	// MUTATION: the binding's session taken from the request, not the gateway.
	if got := oh.ArgsOf(ops, "INSERT INTO device_session_bindings"); !strings.HasPrefix(got,
		"[[user-1 ios-phone "+phoneSession.Did+" "+proof.BindingSig+" "+proof.SessionKeySig+" "+proof.SessionKeyJwk+" user-1 1 ") {
		t.Fatalf("the first device's binding with its proof, guarded by its genesis: %s", got)
	}
}

func TestGenesis_withoutTheSessionsProofIsRefused(t *testing.T) {
	other := oh.NewFakeSessionKey(0x62)
	for name, mutate := range map[string]func(string) string{
		// Published through another session than the one the proof names.
		"another session": func(b string) string { oh.Host.CallerDeviceID = other.Did; return b },
		// The device's word alone: no session key over it.
		"no session key": func(b string) string {
			return strings.Replace(b, `"session_key_sig":"`, `"session_key_sig":"A`, 1)
		},
	} {
		script(oh.HeadBatch(nil), confirmedVault(alice.RecoveryPublicKey()))
		out := oh.RunMain(t, main, mutate(genesisBody()))
		// MUTATION: the proof not verified — a genesis binds any session.
		if !strings.Contains(out, "AUTH_FORBIDDEN") || wrote() {
			t.Fatalf("%s: want AUTH_FORBIDDEN and no write, got %s", name, out)
		}
	}
}

// THE DEVICE LIMIT (at most 5): no link lists more ACTIVE devices than
// oh.WireMaxDevicesPerAccount, and the answer is its own code with the limit —
// ahead of the "additions only by approval" rule, so the owner is told the real
// reason. This writer never ADDS a device (device.approve and recovery.complete do,
// and have their own tests), so what is held here is that a roster AT the limit
// still publishes what it may — a refresh, a revocation, which frees a slot —
// and that a link past the limit is refused whoever signed it.
func TestDeviceLimit_aRosterAtTheLimitStillPublishesARefreshAndARevocation(t *testing.T) {
	stored, devices := oh.FleetChain(alice, oh.WireMaxDevicesPerAccount)
	head := stored[len(stored)-1]

	refresh := oh.BuildNext(alice, head, oh.NextLink{By: &devices[0], IssuedAt: "2026-09-25T18:00:00.000Z"})
	script(oh.HeadBatch(alice.AccountPublicKey(), stored...), "")
	if out := oh.RunMain(t, main, body(refresh, "")); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a full roster refreshes its expiry: %s", out)
	}

	revokes := oh.BuildNext(alice, head, oh.NextLink{Remove: []string{devices[oh.WireMaxDevicesPerAccount-1].DeviceID}, By: &devices[0]})
	script(oh.HeadBatch(alice.AccountPublicKey(), stored...), "")
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	if out := oh.RunMain(t, main, body(revokes, "")); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a full roster revokes a device, which frees its slot: %s", out)
	}
}

func TestDeviceLimit_aLinkThatListsOneMoreIsRefusedAsTheDeviceLimit(t *testing.T) {
	stored, devices := oh.FleetChain(alice, oh.WireMaxDevicesPerAccount)
	head := stored[len(stored)-1]
	adds := oh.BuildNext(alice, head, oh.NextLink{Add: []oh.FakeDevice{tablet}, By: &devices[0]})
	script(oh.HeadBatch(alice.AccountPublicKey(), stored...), "")

	out := oh.RunMain(t, main, body(adds, ""))

	// MUTATION: no device-limit in the chain rule — the refusal falls to
	// "additions only by approval", and a rule meant for a signed-in owner is
	// the only thing between a seed holder and a device past the limit.
	if !strings.Contains(out, `"DEVICE_LIMIT"`) || !strings.Contains(out, fmt.Sprintf(`"limit":%d`, oh.WireMaxDevicesPerAccount)) ||
		strings.Contains(out, "additions_only_by_approval") || wrote() {
		t.Fatalf("want DEVICE_LIMIT with the limit and no write, got %s", out)
	}
}
