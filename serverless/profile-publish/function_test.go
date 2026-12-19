//go:build !wasip1

// profile.publish stores an account's two profile ciphertexts: the gateway checks what it can — whose signature, which
// device, which version — and a reader checks the rest. These tests hold the
// guard's rules against the signed bytes the TypeScript side writes
// (tests/vectors/profile-v2.json holds the cross-language proof; here the blobs
// are built in Go so each rule has a case of its own).
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewFakeAccount("user-1", 0x11)
	phone = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	other = oh.NewFakeDevice(alice, "android", 0x22)
	g     = oh.BuildGenesis(alice, phone)
)

const (
	finished = `[{"user_id":"user-1","is_active":1}]`
	// The sending device: listed, and bound to the caller's session.
	senderStanding = `{"results":[{"rows":[{"device_id":"d","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`
)

// blob builds a profile blob the way profileWire.ts does, with random-looking
// ciphertext (the gateway never decrypts) and the signature profileBlob.ts makes.
func blob(userID string, tier int, epoch, version int64, deviceID string, key ed25519.PrivateKey) []byte {
	return blobAt(userID, tier, epoch, version, 1, deviceID, key)
}

// blobAt names the roster version the blob is published under (format 2): the head
// of `g`, version 1, unless a test says otherwise.
func blobAt(userID string, tier int, epoch, version, rosterVersion int64, deviceID string, key ed25519.PrivateKey) []byte {
	h := oh.ProfileBlobHeader{Suite: oh.ProfileSuiteCurrent, Tier: tier, Epoch: epoch, Version: version,
		RosterVersion: rosterVersion, SignerDeviceID: deviceID, Nonce: make([]byte, 24), Ct: make([]byte, 1040)}
	for i := range h.Ct {
		h.Ct[i] = byte(i * 7)
	}
	sig := ed25519.Sign(key, oh.ProfileSignedBytes(userID, h))
	out := []byte{oh.ProfileFormat, oh.ProfileSuiteCurrent, byte(tier)}
	out = binary.BigEndian.AppendUint32(out, uint32(epoch))
	out = binary.BigEndian.AppendUint64(out, uint64(version))
	out = binary.BigEndian.AppendUint64(out, uint64(rosterVersion))
	out = binary.BigEndian.AppendUint16(out, uint16(len(deviceID)))
	out = append(out, deviceID...)
	out = append(out, h.Nonce...)
	out = append(out, h.Ct...)
	return append(out, sig...)
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

type body map[string]interface{}

func publishBody(over body) string {
	m := body{
		"user_id": "user-1", "nonce": "n-1", "sender_device_id": "ios-phone", "expected_version": 0, "epoch": 1,
		"full_blob": b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 1, 1, "ios-phone", phone.Key)),
		// The first publish creates epoch 1 on a chain that commits a recovery key: it carries
		// the escrow. A test that must not carry one says `"escrow": nil`.
		"escrow": sealedEscrow(),
	}
	for k, v := range over {
		if v == nil {
			delete(m, k)
			continue
		}
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return string(raw)
}

// sealedEscrow is an escrow as a request carries it: the suite, and 1536 bytes whose first is
// that suite (the gateway never opens it).
func sealedEscrow() body {
	raw := make([]byte, oh.ProfileEscrowSealedBytes)
	raw[0] = byte(oh.ProfileSuiteCurrent)
	for i := 1; i < len(raw); i++ {
		raw[i] = byte(i * 13)
	}
	return body{"suite": oh.ProfileSuiteCurrent, "sealed": b64(raw)}
}

// script: the caller, no record of this write, the device standing, the stored
// roster chain, the signing device's credential, and the profile now stored.
func script(stored string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		finished, oh.NoRecord,
		`{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":0}]}`,
		stored,
	}
	oh.Host.BatchResults = []string{senderStanding, oh.HeadBatch(alice.AccountPublicKey(), g)}
	oh.Host.TxResults = []string{oh.TxAuto}
	// The avatar files the tests claim are stored, within an avatar's bound.
	for _, cid := range []string{cidA, cidB} {
		oh.StoredAs(cid, 70000)
	}
}

const (
	cidA = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"
	cidB = "QmSnuWmxptJZdLJpKRarxBMS2Ju2oANVrgbr2xWbie9b2D"
)

const none = `[{"epoch":0,"version":0}]`

func TestPublish_storesBothBlobsInOneCommitAtTheNextVersion(t *testing.T) {
	script(none)

	ack := oh.RunMain(t, main, publishBody(nil))

	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"version":1`) {
		t.Fatalf("published at version 1; got %s", ack)
	}
	// One commit holds the record, the profile, the event and what it owes.
	ops := oh.CommitWith(t, "INSERT INTO profiles", "INSERT INTO events", "INSERT INTO idempotency_log")
	args := oh.ArgsOf(ops, "INSERT INTO profiles")
	if !strings.HasPrefix(args, "[[user-1 1 1 ") {
		t.Fatalf("the account, epoch 1, version 1 then the ciphertexts; got %.60s", args)
	}
	// MUTATION: the profile written where the guard refused it.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO profiles"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the profile is written only where the guard held")
	}
	// MUTATION: a clock or an author column — an edit stops being an activity signal.
	for _, bad := range []string{"updated_at", "created_at", "unixepoch", "last_seen"} {
		if strings.Contains(oh.SQLOf(ops, "INSERT INTO profiles"), bad) {
			t.Fatalf("a profile write carries no clock (%s)", bad)
		}
	}
	// The event is ids and numbers, never content, on the owner's own topic.
	events := oh.ArgsOf(ops, "INSERT INTO events")
	if !strings.Contains(events, "user/user-1/profile") || !strings.Contains(events, "profile.updated") ||
		!strings.Contains(events, `"epoch":1`) || !strings.Contains(events, `"version":1`) {
		t.Fatalf("profile.updated on the profile topic; got %s", events)
	}
	for _, bad := range []string{"full_blob", "card_blob", "display_name", "username"} {
		if strings.Contains(events, bad) {
			t.Fatalf("the event carries no content (%s): %s", bad, events)
		}
	}
	// And no users row moves with it.
	for _, o := range ops {
		if strings.HasPrefix(strings.TrimSpace(o.SQL), "UPDATE users") {
			t.Fatalf("users.updated_at does not move on a profile edit: %s", o.SQL)
		}
	}
}

func TestPublish_theGuardIsTheExpectedVersionAndTheEpochInTheCommit(t *testing.T) {
	script(`[{"epoch":2,"version":5}]`)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"version":0}]`)
	oh.RunMain(t, main, publishBody(body{"expected_version": 5, "epoch": 3,
		"full_blob": b64(blob("user-1", 1, 3, 6, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 3, 6, "ios-phone", phone.Key)),
		"keyring":   sealedKeyring(0)}))

	ops := oh.CommitWith(t, "INSERT INTO profiles")
	seq := oh.SQLOf(ops, "UPDATE event_seq")
	// MUTATION: no guard — two devices publishing at version 5 both land.
	if !strings.Contains(seq, "COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?") ||
		!strings.Contains(seq, "COALESCE(MAX(epoch), 0)") {
		t.Fatalf("the seq is allocated where the version and epoch guard holds; got %s", seq)
	}
	if args := oh.ArgsOf(ops, "UPDATE event_seq"); !strings.Contains(args, "user-1 5 3 user-1 user-1") {
		t.Fatalf("the guard's arguments: account, expected 5, epoch 3, account, account; got %s", args)
	}
}

// A device that lost the race is told where the profile stands, by name, and
// writes nothing.
func TestPublish_aStaleWriterIsToldWhereTheProfileStands(t *testing.T) {
	script(`[{"epoch":2,"version":9}]`)
	ack := oh.RunMain(t, main, publishBody(body{"expected_version": 5, "epoch": 2,
		"full_blob": b64(blob("user-1", 1, 2, 6, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 2, 6, "ios-phone", phone.Key))}))
	// MUTATION: a conflict without the numbers — the writer cannot rebuild.
	for _, want := range []string{`"CONFLICT"`, `"reason":"profile_version"`, `"current_version":9`, `"current_epoch":2`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("want %s in %s", want, ack)
		}
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("nothing is written for a stale writer; %v", oh.Host.TxOps)
	}
}

func TestPublish_anEpochOutsideTheCurrentAndTheNextIsItsOwnConflict(t *testing.T) {
	script(`[{"epoch":2,"version":5}]`)
	ack := oh.RunMain(t, main, publishBody(body{"expected_version": 5, "epoch": 4,
		"full_blob": b64(blob("user-1", 1, 4, 6, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 4, 6, "ios-phone", phone.Key))}))
	// MUTATION: a skipped epoch accepted — a gateway or a modified client burns epochs.
	if !strings.Contains(ack, `"reason":"profile_epoch"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("epoch 4 on a profile at 2 is refused by name; got %s", ack)
	}
	// A first publish is epoch 1: an account with no profile cannot start at 2.
	script(none)
	ack = oh.RunMain(t, main, publishBody(body{"epoch": 2,
		"full_blob": b64(blob("user-1", 1, 2, 1, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 2, 1, "ios-phone", phone.Key))}))
	if !strings.Contains(ack, `"reason":"profile_epoch"`) {
		t.Fatalf("a first publish is epoch 1; got %s", ack)
	}
}

// A key holder can encrypt but cannot sign. A blob signed by anything but
// the calling device's key — or claiming another device — is refused by name.
func TestPublish_aBlobTheCallingDeviceDidNotSignIsRefused(t *testing.T) {
	cases := []struct{ name, full, card, reason string }{
		{"signed by another key",
			b64(blob("user-1", 1, 1, 1, "ios-phone", other.Key)), b64(blob("user-1", 2, 1, 1, "ios-phone", phone.Key)),
			oh.ProfileRefusedBadSignature},
		{"the card signed by another key",
			b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)), b64(blob("user-1", 2, 1, 1, "ios-phone", other.Key)),
			oh.ProfileRefusedBadSignature},
		{"another account's blob",
			b64(blob("user-2", 1, 1, 1, "ios-phone", phone.Key)), b64(blob("user-1", 2, 1, 1, "ios-phone", phone.Key)),
			oh.ProfileRefusedBadSignature},
		{"names a device that is not the calling one",
			b64(blob("user-1", 1, 1, 1, "android", phone.Key)), b64(blob("user-1", 2, 1, 1, "android", phone.Key)),
			oh.ProfileRefusedNotThisRequest},
		{"the full in the card's slot",
			b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)), b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)),
			oh.ProfileRefusedWrongTier},
		{"the pair of two epochs",
			b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)), b64(blob("user-1", 2, 2, 1, "ios-phone", phone.Key)),
			oh.ProfileRefusedNotThisRequest},
		{"a version that is not the next",
			b64(blob("user-1", 1, 1, 4, "ios-phone", phone.Key)), b64(blob("user-1", 2, 1, 4, "ios-phone", phone.Key)),
			oh.ProfileRefusedVersionNotNext},
		{"not base64", "!!!", b64(blob("user-1", 2, 1, 1, "ios-phone", phone.Key)), oh.ProfileRefusedUnreadable},
		{"truncated", b64(blob("user-1", 1, 1, 1, "ios-phone", phone.Key)[:200]), b64(blob("user-1", 2, 1, 1, "ios-phone", phone.Key)),
			oh.ProfileRefusedUnreadable},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(none)
			ack := oh.RunMain(t, main, publishBody(body{"full_blob": c.full, "card_blob": c.card}))
			// MUTATION: a check dropped from checkBlobs admits the case.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"reason":"`+c.reason+`"`) || len(oh.WriteTxs(t)) != 0 {
				t.Fatalf("refused as %s and nothing written; got %s", c.reason, ack)
			}
		})
	}
}

func TestPublish_aBlobUnderAnUnknownSuiteIsRefusedByName(t *testing.T) {
	script(none)
	bad := blob("user-1", 1, 1, 1, "ios-phone", phone.Key)
	bad[1] = 9
	ack := oh.RunMain(t, main, publishBody(body{"full_blob": b64(bad)}))
	// MUTATION: read as a bad signature — the writer is told to retry a build problem.
	if !strings.Contains(ack, `"reason":"unsupported_cipher_suite"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("an unknown suite is its own refusal; got %s", ack)
	}
}

// A profile blob is never a session's object: suite 2 on one
// is the wrong scope, the name the client gives it too, and nothing is written.
func TestPublish_aBlobUnderASessionSuiteIsTheWrongScope(t *testing.T) {
	script(none)
	bad := blob("user-1", 1, 1, 1, "ios-phone", phone.Key)
	bad[1] = oh.SuiteSparsePQ
	ack := oh.RunMain(t, main, publishBody(body{"full_blob": b64(bad)}))
	// MUTATION: the registry not asked — the server calls it unknown, the client wrong scope.
	if !strings.Contains(ack, `"reason":"wrong_scope"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a session suite is the wrong scope; got %s", ack)
	}
}

func TestPublish_onlyTheAccountItselfAFinishedOneFromADeviceThatStands(t *testing.T) {
	// Another account's profile.
	script(none)
	if ack := oh.RunMain(t, main, publishBody(body{"user_id": "user-2"})); !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("not the caller's account: %s", ack)
	}
	// An unfinished signup: nothing past signup.
	script(none)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if ack := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(ack, `"ACCOUNT_UNFINISHED"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("an unfinished account publishes nothing: %s", ack)
	}
	// A device that is not in the roster's head: its key is not asked for.
	script(none)
	oh.Host.QueryResults[2] = `{"rows":[]}`
	if ack := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(ack, oh.ProfileRefusedSignerNotADevice) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a device without a credential signs nothing: %s", ack)
	}
	// A lapsed device speaks for nobody.
	script(none)
	oh.Host.QueryResults[2] = `{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":1}]}`
	if ack := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(ack, oh.ReasonSignerExpired) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a lapsed device is refused: %s", ack)
	}
	// No nonce, no write.
	script(none)
	if ack := oh.RunMain(t, main, publishBody(body{"nonce": ""})); !strings.Contains(ack, "request_key_required") || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("an unkeyed publish is refused: %s", ack)
	}
	// No expected version: a writer that does not say what it saw is refused.
	script(none)
	raw := publishBody(nil)
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(raw), &m)
	delete(m, "expected_version")
	out, _ := json.Marshal(m)
	if ack := oh.RunMain(t, main, string(out)); !strings.Contains(ack, "expected_version_required") {
		t.Fatalf("expected_version is required: %s", ack)
	}
}

// A retry rebuilds its blobs from the latest state, so the request's
// digest is the account and the nonce only — a publish that landed is answered as
// it was, whatever bytes the retry carries.
func TestPublish_aRetryWithRebuiltBlobsIsAnsweredAsTheFirstWas(t *testing.T) {
	script(none)
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, requestKey{UserID: "user-1", Nonce: "n-1"}, true, 4, `{"result":{"version":1}}`), oh.NothingOwed}
	ack := oh.RunMain(t, main, publishBody(body{"expected_version": 1, "epoch": 1,
		"full_blob": b64(blob("user-1", 1, 1, 2, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 1, 2, "ios-phone", phone.Key))}))
	// MUTATION: the digest over the whole request — the rebuilt retry is CONFLICT
	// request_key_reused and the write is lost.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"version":1`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("answered as it was, writes nothing; got %s", ack)
	}
}

func TestPublish_aFailedCommitIsAnErrorNeverAPublishedProfile(t *testing.T) {
	script(none)
	oh.Host.TxResults = []string{`{"error":"database is locked"}`}
	ack := oh.RunMain(t, main, publishBody(nil))
	if strings.Contains(ack, `"ok":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit publishes nothing; got %s %v", ack, oh.Host.Publishes)
	}
}

// The file the profile shows is claimed in the commit, the one
// it replaced is moved to the release owner, and the release job is owed.
func TestPublish_theAvatarIsClaimedAndTheReplacedOneReleased(t *testing.T) {
	const newCID = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"
	const oldCID = "QmSnuWmxptJZdLJpKRarxBMS2Ju2oANVrgbr2xWbie9b2D"
	script(none)
	ack := oh.RunMain(t, main, publishBody(body{"avatar_claim": body{"cid": "ipfs://" + newCID, "prev_cid": oldCID}}))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("published; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO profiles", "avatar_files", "INSERT INTO fanout_owed")
	// MUTATION: the claim left out — any account can name the file as its own.
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO avatar_files (cid, owner)\n\t\t      SELECT ?, ? WHERE"), newCID) &&
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO avatar_files"), newCID+" user:user-1") {
		t.Fatalf("the new file is claimed as user:user-1; ops %v", ops)
	}
	// MUTATION: the replaced claim kept under the account — the file is never released.
	if args := oh.ArgsOf(ops, "UPDATE OR REPLACE avatar_files SET owner = ?"); !strings.Contains(args, "release:user:user-1 "+oldCID+" user:user-1") {
		t.Fatalf("the replaced claim moves to the release owner; got %s", args)
	}
	// MUTATION: no job owed — the replaced file stays pinned for good.
	if owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(owed, oh.JobUnpinSuperseded) || !strings.Contains(owed, `{"owner":"user:user-1"}`) {
		t.Fatalf("the release job is owed; got %s", owed)
	}
	// The same file named again releases nothing.
	script(none)
	oh.RunMain(t, main, publishBody(body{"avatar_claim": body{"cid": newCID, "prev_cid": newCID}}))
	ops = oh.CommitWith(t, "INSERT INTO profiles")
	if oh.Executed("UPDATE OR REPLACE avatar_files") || strings.Contains(oh.ArgsOf(ops, "INSERT INTO fanout_owed"), oh.JobUnpinSuperseded) {
		t.Fatal("an avatar named again is not released")
	}
	// A value that names a file but is no content id is refused.
	script(none)
	if ack := oh.RunMain(t, main, publishBody(body{"avatar_claim": body{"cid": "https://x/y.png"}})); !strings.Contains(ack, "avatar_not_a_content_id") {
		t.Fatalf("a URL is no content id: %s", ack)
	}
}

// Taken: the avatar file is another owner's — answered by name, nothing committed.
func TestPublish_anAvatarAnotherOwnerHoldsIsRefusedByName(t *testing.T) {
	script(none)
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":6,"results":[` +
		`{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},` +
		`{"kind":"exec","error":"NOT NULL constraint failed: avatar_files.owner","code":"CONSTRAINT_VIOLATION"}]}`}
	ack := oh.RunMain(t, main, publishBody(body{"avatar_claim": body{"cid": "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"}}))
	if strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a constraint is not success; got %s", ack)
	}
}

// -----------------------------------------------------------------------------
// The keyring: a rotation carries it, in the same commit.
// -----------------------------------------------------------------------------

// sealedKeyring is a ciphertext the gateway cannot read: 64 bytes of anything.
func sealedKeyring(expected int64) body {
	raw := make([]byte, 64)
	for i := range raw {
		raw[i] = byte(i * 5)
	}
	return body{"expected_version": expected, "suite": oh.ProfileSuiteCurrent, "ciphertext": b64(raw)}
}

// rotation: the stored profile stands at epoch 1 / version 2; the request moves to
// epoch 2 / version 3 and carries a keyring; `keyringStood` is where the keyring is.
func rotation(over body) string {
	m := body{"expected_version": 2, "epoch": 2,
		"full_blob": b64(blob("user-1", 1, 2, 3, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 2, 3, "ios-phone", phone.Key)),
		"keyring":   sealedKeyring(0)}
	for k, v := range over {
		m[k] = v
	}
	return publishBody(m)
}

func scriptRotation(keyringStood int64) {
	script(`[{"epoch":1,"version":2}]`)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"version":`+strconv.FormatInt(keyringStood, 10)+`}]`)
}

func TestPublish_aRotationWritesTheKeyringInTheSameCommitAsTheNewEpoch(t *testing.T) {
	scriptRotation(0)

	ack := oh.RunMain(t, main, rotation(nil))

	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"version":3`) {
		t.Fatalf("published at version 3; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO profiles", "INSERT INTO profile_keyrings", "INSERT INTO events")
	// MUTATION: the keyring written in a second call — a crash between them leaves epoch 2 over a keyring sealed under epoch 1.
	args := oh.ArgsOf(ops, "INSERT INTO profile_keyrings")
	if !strings.HasPrefix(args, "[[user-1 2 1 1 ") {
		t.Fatalf("the keyring is at the NEW epoch (2), version expected+1 (1), suite 1; got %.60s", args)
	}
	// MUTATION: the keyring written where the guard refused the write.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO profile_keyrings"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the keyring is written only where the guard held")
	}
	// MUTATION: no keyring term in the guard — a lost race on the keyring still moves the epoch.
	seq := oh.SQLOf(ops, "UPDATE event_seq")
	if !strings.Contains(seq, "FROM profile_keyrings WHERE user_id = ?") {
		t.Fatalf("the seq is allocated where the keyring's version holds too; got %s", seq)
	}
	if got := oh.ArgsOf(ops, "UPDATE event_seq"); !strings.Contains(got, "user-1 2 2 user-1 user-1 user-1 1 user-1 0") {
		t.Fatalf("the guard's arguments end with the keyring's expected version 0; got %s", got)
	}
	// The event carries ids and numbers, never the keyring.
	events := oh.ArgsOf(ops, "INSERT INTO events")
	if strings.Contains(events, "ciphertext") || strings.Contains(events, "keyring") {
		t.Fatalf("the event carries no keyring: %s", events)
	}
}

func TestPublish_aRotationWithoutAKeyringIsRefusedAndWritesNothing(t *testing.T) {
	scriptRotation(0)
	raw := rotation(nil)
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(raw), &m)
	delete(m, "keyring")
	out, _ := json.Marshal(m)

	ack := oh.RunMain(t, main, string(out))

	// MUTATION: the requirement dropped — epoch 2 lands over a keyring sealed under epoch 1.
	if !strings.Contains(ack, `"reason":"keyring_required_for_rotation"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a rotation carries its keyring; got %s", ack)
	}
}

func TestPublish_anOrdinaryOrFirstPublishMayNotCarryAKeyring(t *testing.T) {
	// Ordinary: same epoch.
	script(`[{"epoch":1,"version":2}]`)
	ack := oh.RunMain(t, main, publishBody(body{"expected_version": 2, "epoch": 1,
		"full_blob": b64(blob("user-1", 1, 1, 3, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 1, 3, "ios-phone", phone.Key)),
		"keyring":   sealedKeyring(0)}))
	// MUTATION: allowed — an ordinary edit rewrites the keyring behind keyring.publish's compare-and-set.
	if !strings.Contains(ack, `"reason":"keyring_not_allowed"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("an ordinary publish touches no keyring; got %s", ack)
	}
	// First: no epoch yet (its keyring is written by keyring.publish).
	script(none)
	ack = oh.RunMain(t, main, publishBody(body{"keyring": sealedKeyring(0)}))
	if !strings.Contains(ack, `"reason":"keyring_not_allowed"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a first publish is not a rotation; got %s", ack)
	}
}

func TestPublish_aRotationThatLostTheKeyringsVersionIsToldTheNumbersAndWritesNothing(t *testing.T) {
	scriptRotation(4)

	ack := oh.RunMain(t, main, rotation(nil))

	// MUTATION: the keyring's version not compared — a stale device overwrites a newer keyring.
	for _, want := range []string{`"CONFLICT"`, `"reason":"keyring_version"`, `"current_keyring_version":4`,
		`"current_version":2`, `"current_epoch":1`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("want %s in %s", want, ack)
		}
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("nothing is written; %v", oh.Host.TxOps)
	}
}

func TestPublish_aKeyringTheGatewayCanSeeIsNotOneIsRefusedByName(t *testing.T) {
	cases := []struct {
		name   string
		kr     body
		reason string
	}{
		{"an unknown suite", body{"expected_version": 0, "suite": 9, "ciphertext": sealedKeyring(0)["ciphertext"]}, oh.ProfileRefusedUnsupportedSuite},
		{"a session suite", body{"expected_version": 0, "suite": 2, "ciphertext": sealedKeyring(0)["ciphertext"]}, oh.ReasonWrongScope},
		{"no suite", body{"expected_version": 0, "ciphertext": sealedKeyring(0)["ciphertext"]}, oh.ProfileRefusedUnsupportedSuite},
		{"not base64", body{"expected_version": 0, "suite": 1, "ciphertext": "!!!"}, oh.ReasonKeyringUnreadable},
		{"too short to be a box", body{"expected_version": 0, "suite": 1, "ciphertext": b64([]byte("short"))}, oh.ReasonKeyringUnreadable},
		{"no expected version", body{"suite": 1, "ciphertext": sealedKeyring(0)["ciphertext"]}, "keyring_expected_version_required"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			scriptRotation(0)
			ack := oh.RunMain(t, main, rotation(body{"keyring": c.kr}))
			// MUTATION: a check dropped from KeyringRefusal admits the case.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"reason":"`+c.reason+`"`) || len(oh.WriteTxs(t)) != 0 {
				t.Fatalf("refused as %s and nothing written; got %s", c.reason, ack)
			}
		})
	}
}

// -----------------------------------------------------------------------------
// The escrow (protocol P6): every commit that creates an epoch on a
// chain with a recovery key carries the epoch's root sealed to the escrow key, in
// the same commit; nothing else may.
// -----------------------------------------------------------------------------

// gNoWords: the same account made without recovery words — its genesis commits to
// NoRecoveryKey.
var gNoWords = oh.SignLink(alice, oh.RosterLink{
	Suite:           oh.SuiteCurrent,
	UserID:          alice.UserID,
	RosterVersion:   1,
	PrevRosterHash:  oh.GenesisPrevHash,
	RecoveryPub:     oh.NoRecoveryKey,
	IssuedAt:        oh.FakeIssued,
	PrimaryDeviceID: phone.DeviceID,
	Authorization:   oh.RosterAuthorization{Kind: oh.AuthGenesis, DeviceID: phone.DeviceID, Credential: phone.Credential},
	Devices:         []oh.RosterEntry{oh.EntryOf(phone.Credential)},
	ExpiresAt:       oh.FakeExpires,
}, phone.Key)

func scriptNoWords(stored string) {
	script(stored)
	oh.Host.BatchResults = []string{senderStanding, oh.HeadBatch(alice.AccountPublicKey(), gNoWords)}
}

func TestPublish_theFirstPublishWritesTheEscrowInTheSameCommitAsEpochOne(t *testing.T) {
	script(none)

	ack := oh.RunMain(t, main, publishBody(nil))

	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("published; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO profiles", "INSERT INTO profile_escrows", "INSERT INTO events")
	// MUTATION: the escrow written at another epoch than the one the commit creates.
	if args := oh.ArgsOf(ops, "INSERT INTO profile_escrows"); !strings.HasPrefix(args, "[[user-1 1 1 ") {
		t.Fatalf("the account, epoch 1, suite 1 then the sealed bytes; got %.60s", args)
	}
	// MUTATION: the escrow written outside `applied` — a refused guard leaves an escrow of an
	// epoch the profile never reached.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO profile_escrows"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the escrow is written only where the guard held")
	}
	// The event carries no escrow.
	if events := oh.ArgsOf(ops, "INSERT INTO events"); strings.Contains(events, "sealed") || strings.Contains(events, "escrow") {
		t.Fatalf("the event carries no escrow: %s", events)
	}
}

func TestPublish_aRotationWritesTheEscrowAtTheNewEpoch(t *testing.T) {
	scriptRotation(0)

	ack := oh.RunMain(t, main, rotation(nil))

	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("rotated; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO profiles", "INSERT INTO profile_keyrings", "INSERT INTO profile_escrows")
	if args := oh.ArgsOf(ops, "INSERT INTO profile_escrows"); !strings.HasPrefix(args, "[[user-1 2 1 ") {
		t.Fatalf("the escrow is at the NEW epoch (2); got %.60s", args)
	}
}

func TestPublish_aNewEpochWithoutAnEscrowOnAChainWithARecoveryKeyIsRefused(t *testing.T) {
	// MUTATION: the requirement dropped (EscrowRule) — an account that can be recovered is left
	// with an escrow of an older epoch, or none, and a full-loss recovery restores nothing.
	for name, run := range map[string]func() string{
		"the first publish": func() string { script(none); return publishBody(body{"escrow": nil}) },
		"a rotation":        func() string { scriptRotation(0); return rotation(body{"escrow": nil}) },
	} {
		t.Run(name, func(t *testing.T) {
			ack := oh.RunMain(t, main, run())
			if !strings.Contains(ack, `"reason":"`+oh.ReasonEscrowRequiredForNewEpoch+`"`) || len(oh.WriteTxs(t)) != 0 {
				t.Fatalf("refused by name and nothing written; got %s", ack)
			}
		})
	}
}

func TestPublish_anOrdinaryPublishMayNotCarryAnEscrow(t *testing.T) {
	script(`[{"epoch":1,"version":2}]`)
	ack := oh.RunMain(t, main, publishBody(body{"expected_version": 2, "epoch": 1,
		"full_blob": b64(blob("user-1", 1, 1, 3, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 1, 3, "ios-phone", phone.Key))}))
	// MUTATION: allowed — the escrow moves without its epoch (one writer rule broken).
	if !strings.Contains(ack, `"reason":"`+oh.ReasonEscrowNotAllowed+`"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("refused by name and nothing written; got %s", ack)
	}
	// And without one it lands, writing no escrow.
	script(`[{"epoch":1,"version":2}]`)
	ack = oh.RunMain(t, main, publishBody(body{"expected_version": 2, "epoch": 1, "escrow": nil,
		"full_blob": b64(blob("user-1", 1, 1, 3, "ios-phone", phone.Key)),
		"card_blob": b64(blob("user-1", 2, 1, 3, "ios-phone", phone.Key))}))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("an ordinary publish lands; got %s", ack)
	}
	for _, o := range oh.CommitWith(t, "INSERT INTO profiles") {
		if strings.Contains(o.SQL, "profile_escrows") {
			t.Fatalf("an ordinary publish writes no escrow: %s", o.SQL)
		}
	}
}

func TestPublish_anAccountWithoutRecoveryWordsHasNoEscrow(t *testing.T) {
	// Without one: accepted, nothing escrowed.
	scriptNoWords(none)
	ack := oh.RunMain(t, main, publishBody(body{"escrow": nil}))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("an account without words publishes without an escrow; got %s", ack)
	}
	for _, o := range oh.CommitWith(t, "INSERT INTO profiles") {
		if strings.Contains(o.SQL, "profile_escrows") {
			t.Fatalf("no escrow is written: %s", o.SQL)
		}
	}
	// With one: refused by name (there is no escrow key to have sealed it to).
	scriptNoWords(none)
	ack = oh.RunMain(t, main, publishBody(nil))
	// MUTATION: the chain's recovery key not read — NoRecoveryKey taken as a key.
	if !strings.Contains(ack, `"reason":"`+oh.ReasonEscrowWithoutRecoveryKey+`"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("refused by name and nothing written; got %s", ack)
	}
}

func TestPublish_anEscrowTheGatewayCanSeeIsNotOneIsRefusedByName(t *testing.T) {
	good := sealedEscrow()
	short := make([]byte, oh.ProfileEscrowSealedBytes-1)
	short[0] = byte(oh.ProfileSuiteCurrent)
	wrongFirst := make([]byte, oh.ProfileEscrowSealedBytes)
	wrongFirst[0] = 7
	cases := []struct {
		name   string
		e      body
		reason string
	}{
		{"an unknown suite", body{"suite": 2, "sealed": good["sealed"]}, oh.ProfileRefusedUnsupportedSuite},
		{"no suite", body{"sealed": good["sealed"]}, oh.ProfileRefusedUnsupportedSuite},
		// MUTATION: accept 1535 bytes.
		{"1535 bytes", body{"suite": 1, "sealed": b64(short)}, oh.ReasonEscrowSize},
		{"not base64", body{"suite": 1, "sealed": strings.Repeat("!", oh.ProfileEscrowSealedBase64)}, oh.ReasonEscrowSize},
		// MUTATION: accept a suite byte that differs from `suite`.
		{"a first byte that is not the suite", body{"suite": 1, "sealed": b64(wrongFirst)}, oh.ReasonEscrowSuiteMismatch},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(none)
			ack := oh.RunMain(t, main, publishBody(body{"escrow": c.e}))
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"reason":"`+c.reason+`"`) || len(oh.WriteTxs(t)) != 0 {
				t.Fatalf("refused as %s and nothing written; got %s", c.reason, ack)
			}
		})
	}
}

// -----------------------------------------------------------------------------
// The roster version the blobs name: the head, before and in the commit.
// -----------------------------------------------------------------------------

func TestPublish_aBlobThatNamesAnotherRosterThanTheHeadIsRefusedByNameAndWritesNothing(t *testing.T) {
	// The head is version 2 (phone added `other`); `phone` names version 1: back-dated.
	g2 := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{other}, By: &phone})
	for name, rv := range map[string]int64{"back-dated": 1, "ahead": 3} {
		t.Run(name, func(t *testing.T) {
			script(none)
			oh.Host.BatchResults = []string{senderStanding, oh.HeadBatch(alice.AccountPublicKey(), g, g2)}
			ack := oh.RunMain(t, main, publishBody(body{
				"full_blob": b64(blobAt("user-1", 1, 1, 1, rv, "ios-phone", phone.Key)),
				"card_blob": b64(blobAt("user-1", 2, 1, 1, rv, "ios-phone", phone.Key)),
			}))
			// MUTATION: the roster version not compared with the head — a device removed later
			// back-dates a profile to a roster it was in.
			if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"reason":"`+oh.ProfileRefusedRosterNotHead+`"`) ||
				!strings.Contains(ack, `"current_roster_version":2`) || len(oh.WriteTxs(t)) != 0 {
				t.Fatalf("refused by name with the head, nothing written; got %s", ack)
			}
		})
	}
	// At the head: accepted.
	script(none)
	oh.Host.BatchResults = []string{senderStanding, oh.HeadBatch(alice.AccountPublicKey(), g, g2)}
	ack := oh.RunMain(t, main, publishBody(body{
		"full_blob": b64(blobAt("user-1", 1, 1, 1, 2, "ios-phone", phone.Key)),
		"card_blob": b64(blobAt("user-1", 2, 1, 1, 2, "ios-phone", phone.Key)),
	}))
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a blob at the head lands; got %s", ack)
	}
}

func TestPublish_theCommitHoldsTheRosterHeadAndKeepsTheSignersKeys(t *testing.T) {
	script(none)
	oh.RunMain(t, main, publishBody(nil))
	ops := oh.CommitWith(t, "INSERT INTO profiles", "INSERT INTO profile_signer_keys")
	// MUTATION: the roster head not in the guard — a roster change between the check and the
	// commit lets a blob land under a roster that is no longer the head.
	if seq := oh.SQLOf(ops, "UPDATE event_seq"); !strings.Contains(seq, "FROM device_rosters WHERE user_id = ?") {
		t.Fatalf("the guard compares the roster head; got %s", seq)
	}
	// MUTATION: the signer's keys not kept, or kept outside `applied` — a reader of a profile
	// whose signer is removed later cannot judge it (the revocation deletes the credential).
	sk := oh.SQLOf(ops, "INSERT INTO profile_signer_keys")
	if !strings.Contains(sk, "FROM device_credentials c") || !strings.Contains(sk, "applied = 1") {
		t.Fatalf("the signer's public keys are copied from its credential where the guard held; got %s", sk)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO profile_signer_keys"); !strings.HasPrefix(got, "[[user-1 ios-phone ") {
		t.Fatalf("the account and the signing device; got %s", got)
	}
}

// -----------------------------------------------------------------------------
// The avatar's stored size: measured where it is claimed.
// -----------------------------------------------------------------------------

func TestPublish_anAvatarLargerThanItsSealedCapIsRefusedForGood(t *testing.T) {
	limit := oh.AvatarMaxSealedBytes()
	claim := body{"avatar_claim": body{"cid": cidA}}

	// At the cap: accepted.
	script(none)
	oh.StoredAs(cidA, limit)
	if ack := oh.RunMain(t, main, publishBody(claim)); !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("an avatar at the cap is claimed; got %s", ack)
	}
	// One byte over: refused by name, final, nothing written.
	// MUTATION: the bound removed — an account pins an object of any size as its avatar.
	script(none)
	oh.StoredAs(cidA, limit+1)
	ack := oh.RunMain(t, main, publishBody(claim))
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"reason":"`+oh.ReasonStoredTooLarge+`"`) ||
		!strings.Contains(ack, `"retryable":false`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("refused stored_too_large, final, nothing written; got %s", ack)
	}
	if len(oh.StorageStatCalls) != 1 || oh.StorageStatCalls[0] != cidA {
		t.Fatalf("the claimed file is measured; asked %v", oh.StorageStatCalls)
	}
}

func TestPublish_anAvatarNotYetVisibleIsRetriedNeverRefused(t *testing.T) {
	for _, code := range []string{"CONTENT_NOT_YET_VISIBLE", "NOT_FOUND"} {
		script(none)
		oh.StatRefusedAs(cidA, code)
		ack := oh.RunMain(t, main, publishBody(body{"avatar_claim": body{"cid": cidA}}))
		// MUTATION: a stored object not seen yet read as final or as a failure —
		// an honest upload claimed right after it went up fails, or loses its reason.
		if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"reason":"`+oh.ReasonStoredObjectNotVisible+`"`) ||
			!strings.Contains(ack, `"retryable":true`) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%s: retryable stored_object_not_visible, nothing written; got %s", code, ack)
		}
	}
	// A publish with no avatar measures nothing.
	script(none)
	oh.RunMain(t, main, publishBody(nil))
	if len(oh.StorageStatCalls) != 0 {
		t.Fatalf("no avatar, no stat; asked %v", oh.StorageStatCalls)
	}
}
