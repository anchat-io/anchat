//go:build !wasip1

// A vanished account's privacy exceptions end with it, in every
// conversation, in the commit that marks it left everywhere.
//
// A vanish is signed by a device active in
// the latest roster, within 5 minutes of the server's clock, under a nonce
// used once.
//
// RULE FOR THIS FILE: every assertion traces to one of those contracts.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewFakeAccount("user-1", 0x11)
	phone = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	thief = oh.NewFakeDevice(alice, "android-thief", 0x66)
	g     = oh.BuildGenesis(alice, phone)
	nonce = append(make([]byte, 31), 3)
)

// vanish renders a request signed by `by`, at `at`, over `version`.
func vanish(by oh.FakeDevice, deviceID string, version int64, at time.Time) string {
	ts := at.UTC().Format("2006-01-02T15:04:05.000Z")
	sig := by.Sign(oh.LabelVanish, oh.SuiteCurrent, "user-1", version, nonce, ts)
	return `{"user_id":"user-1","vanish_at":"2026-09-16T10:00:00.000Z","device_id":"` + deviceID +
		`","roster_version":` + strconv.FormatInt(version, 10) + `,"nonce":"` + oh.B64(nonce) + `","timestamp":"` + ts +
		`","device_sig":"` + sig + `"}`
}

// script: the caller, no record of a vanish, the stored chain, the device's
// credential, the nonce lookup, the copies an earlier run still owes (none),
// and the groups the account owns (none).
func script(nonceUsed bool) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	used := `{"rows":[]}`
	if nonceUsed {
		used = `{"rows":[{"nonce":"` + oh.B64(nonce) + `"}]}`
	}
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`, oh.NoRecord,
		`{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":0}]}`,
		used,
		// The signer's delivery keys, beside its credential.
		`{"rows":[{"suite":1,"delivery_x25519_pub":"` + oh.B64(phone.DeliveryX25519Pub) +
			`","delivery_mlkem_pub":"` + oh.B64(phone.DeliveryMlkemPub) + `"}]}`,
		oh.NothingOwed, // copies an earlier run owes
		`[]`,           // owned groups
	}
	oh.Host.BatchResults = []string{oh.HeadBatch(alice.AccountPublicKey(), g)}
}

func TestVanish_endsTheAccountsExceptionsEverywhere(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM conversation_privacy_exceptions")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_exceptions"); got != "[[user-1]]" {
		t.Fatalf("every exception of the account must go, and only its own; got %s", got)
	}
	if got := oh.ArgsOf(ops, "SET ghost_trail_exempt = 0"); got != "[[user-1]]" {
		t.Fatalf("the account's Ghost Trail flags must be cleared; got %s", got)
	}
}

// The decision table (migration 0148) keeps ended exceptions' last
// decisions, so unlike the exception rows nothing else ever deletes it.
func TestVanish_endsTheAccountsPrivacyDecisionsWithIt(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the delete dropped - the decisions of a gone account are
	// orphaned for good.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM conversation_privacy_decisions")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_decisions"); got != "[[user-1]]" {
		t.Fatalf("every decision of the account must go, and only its own; got %s", got)
	}
}

// The last decision on each value an account set (migration
// 0164) is kept past the value itself, so nothing else ever deletes it.
func TestVanish_endsTheAccountsDecisionsWithIt(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the delete dropped - a gone account's decisions, naming it and
	// its devices, stay for good.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM state_decisions")
	// Its own (as the decider) and the block decisions naming it as the TARGET: another owner's memory of a pair with an account that is gone.
	if got := oh.ArgsOf(ops, "DELETE FROM state_decisions"); got != "[[user-1] [user-1]]" {
		t.Fatalf("every decision of the account must go, and only its own; got %s", got)
	}
	// MUTATION: the target's decisions left behind - a block of a gone account
	// keeps its decision row on the owner's topic for good.
	if !strings.Contains(oh.SQLOf(ops, "DELETE FROM state_decisions WHERE kind IN"), "'block-call', 'group-ban'") {
		t.Fatal("the decisions of blocks naming the account as their target must go")
	}
}

// The lookup budget (migration 0151) is rows keyed by the caller;
// the only call that prunes them is the caller's own next lookup.
func TestVanish_endsTheAccountsLookupBudgetWithIt(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the delete dropped - a gone account's budget times stay for good.
	// MUTATION: the self-removal budget's rows left behind - a Forget of this account was sent.
	// MUTATION: the block budget's rows left behind - blocks were made by this account.
	// MUTATION: the gift budget's rows left behind - gift codes were tried by this account.
	// MUTATION: the Solana relay budget's rows left behind - requests were relayed for this account.
	// MUTATION: the contact and key-mailbox budgets' rows left behind - requests, invitations or key deposits were made by this account.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM user_lookups")
	// MUTATION: the fetch-caps budget's rows left behind - a public group's file caps were asked again.
	// MUTATION: the push-topic budget's rows left behind - when the account's devices named their push topics.
	// MUTATION: the pair-code budget's rows left behind - when the account set its pair code.
	// MUTATION: the archive-want signal budget's rows left behind - when the account asked for keys.
	// MUTATION: the escrow-read budget's rows left behind - when the account read its profile escrow.
	// MUTATION: the NFT-reconcile budget's rows left behind - when the account asked its NFT tier again.
	// MUTATION: the group-creation budget's rows left behind - when the account created public groups.
	if got := oh.ArgsOf(ops, "DELETE FROM user_lookups WHERE caller_user_id IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"); got != "[[user-1 self-revoke:user-1 block:user-1 gift:user-1 group-invite:user-1 join-request:user-1 archivekeymail:user-1 fetchcaps:user-1 pushtopic:user-1 pair-code:user-1 archive-want:user-1 escrowfetch:user-1 nft-reconcile:user-1 group-create:user-1]]" {
		t.Fatalf("every lookup row of the account must go, and only its own; got %s", got)
	}
	// MUTATION: only the Helius relay key deleted — the Alchemy and Esplora budgets of a gone
	// account stay for good.
	relay := oh.RelayBudgetRowKeys("user-1")
	got := oh.ArgsOf(ops, "DELETE FROM user_lookups WHERE caller_user_id IN (SELECT value FROM json_each(?))")
	if len(relay) < 3 {
		t.Fatalf("three relay providers at least; got %v", relay)
	}
	for _, k := range relay {
		if !strings.Contains(got, k) {
			t.Fatalf("relay budget key %s is deleted; got %s", k, got)
		}
	}
}

// A vanished account leaves nothing of the delivery plane behind — its
// devices' mailboxes and their deposits, its issuance counts — in the vanish's
// own commit; its doors are closed and marked vanished, so a contact
// holding one is told ACCOUNT_VANISHED.
func TestVanish_purgesTheDeliveryPlaneInItsCommit(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the MailboxAccountPurgeOps append dropped - the mailboxes and doors outlive the account.
	ops := oh.CommitWith(t, "INTO vanished_accounts", "DELETE FROM mailboxes WHERE user_id = ?",
		"UPDATE mailbox_doors SET revoked_min = COALESCE(revoked_min, ?), vanished = 1 WHERE user_id = ?",
		"DELETE FROM intro_issued WHERE user_id = ?")
	if got := oh.ArgsOf(ops, "DELETE FROM mailboxes WHERE user_id = ?"); got != "[[user-1]]" {
		t.Fatalf("the account's mailboxes go, and only its own; got %s", got)
	}
	// MUTATION: the DirectoryAccountPurgeOps append dropped - a
	// lookup of a vanished account's name still opens its record and its door.
	// MUTATION: the eraser's kick not owed — the DM files the purge queued
	// wait for the eraser's next minute.
	kick := oh.CommitWith(t, "INTO vanished_accounts", "INSERT INTO file_erasures", "INSERT INTO fanout_owed")
	if got := oh.ArgsOf(kick, "INSERT INTO fanout_owed"); !strings.Contains(got, oh.EraseKickTopic) {
		t.Fatalf("the eraser's kick is owed in the commit; got %s", got)
	}
	dir := oh.CommitWith(t, "INTO vanished_accounts", "DELETE FROM directory_records WHERE user_id = ?")
	if got := oh.ArgsOf(dir, "DELETE FROM directory_records WHERE user_id = ?"); got != "[[user-1]]" {
		t.Fatalf("the account's intro records go, and only its own; got %s", got)
	}
}

// The signed credential copy keeps the delivery-key commitment it was
// signed over, recomputed from the keys stored beside it, and only while they
// are still the row's.
func TestVanish_copiesTheDeliveryKeysCommitment(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the commitment left out of the copy - no device can re-verify the stored credential.
	ops := oh.CommitWith(t, "INTO vanished_accounts")
	got := oh.ArgsOf(ops, "INTO vanished_accounts")
	want := oh.B64(phone.Credential.DeliveryKeysHash)
	if !strings.Contains(got, want) || !strings.Contains(got, oh.B64(phone.DeliveryX25519Pub)) {
		t.Fatalf("the copy carries the commitment %s, held to the stored keys; got %s", want, got)
	}
}

// The friend codes, a person's blocks, mutes and conversation pins left
// the server (account records and doors): a vanish
// deletes from no table that no longer exists.
func TestVanish_touchesNoTableThatLeftTheServerInW1(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: one of the deletes restored — the commit fails on a dropped table.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at")
	for _, op := range ops {
		for _, gone := range []string{"friend_invitations", "user_blocks", "conversation_mutes",
			"conversation_pins", "conversation_folder", "conversation_backgrounds"} {
			if strings.Contains(op.SQL, gone) {
				t.Fatalf("the vanish names %s: %s", gone, op.SQL)
			}
		}
	}
}

// Which of AnChat's notices the account was sent goes with it; the
// notice itself stays for the accounts it went to.
func TestVanish_takesTheAccountOffEveryNoticeItWasSent(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the delete dropped - a gone account stays a notice's recipient.
	// MUTATION: the delete widened (no user filter) - every account loses it.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM system_notice_recipients")
	if got := oh.ArgsOf(ops, "DELETE FROM system_notice_recipients"); got != "[[user-1]]" {
		t.Fatalf("only the account's own rows go; got %s", got)
	}
	if oh.SQLOf(ops, "DELETE FROM system_notices ") != "" {
		t.Fatal("the notice itself stays")
	}
}

// Which account redeemed which code is the account's; the code's own
// counter is not (a use that was spent stays spent).
func TestVanish_endsTheAccountsGiftRedemptionsWithIt(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the delete dropped - a gone account stays named on every code it redeemed.
	// MUTATION: the delete widened (no user filter) or the counter lowered - a use is refunded.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM gift_redemptions")
	if got := oh.ArgsOf(ops, "DELETE FROM gift_redemptions"); got != "[[user-1]]" {
		t.Fatalf("only the account's own redemptions go; got %s", got)
	}
	if oh.SQLOf(ops, "UPDATE gift_codes") != "" {
		t.Fatal("a vanish never gives a use back")
	}
}

// A store subscription is the account's for its life and released
// when it goes; its own-time lines stay (a payment is never redeemed twice).
func TestVanish_releasesItsStoreLinesAndReferences_andKeepsTheOthers(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the store lines kept - the buyer can never restore the
	// subscription into a new account. Every line deleted - a crypto payment's
	// signature freed for a second redemption, the trial handed out again.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM subscriptions", "DELETE FROM store_purchase_intents")
	if got := oh.SQLOf(ops, "DELETE FROM subscriptions"); !strings.Contains(got, "user_id = ? AND source IN ('APPLE', 'GOOGLE')") {
		t.Fatalf("only the account's store lines go; got %s", got)
	}
	if got := oh.ArgsOf(ops, "DELETE FROM store_purchase_intents"); got != "[[user-1]]" {
		t.Fatalf("only the account's own references go; got %s", got)
	}
}

func TestVanish_spendsItsNonceInTheSameCommit(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	ops := oh.CommitWith(t, "INTO vanish_nonces", "UPDATE users")
	if got := oh.ArgsOf(ops, "INTO vanish_nonces"); got != "[[user-1 "+oh.B64(nonce)+"]]" {
		t.Fatalf("the nonce is recorded with the vanish; got %s", got)
	}
}

func TestVanish_keepsTheSignedStatementInTheSameCommit(t *testing.T) {
	// The wallets go in this commit, so the account's other
	// devices can no longer read the announcement. The signed statement is
	// what they verify instead, and it must land with the vanish or not at all.
	script(false)
	at := time.UnixMilli(oh.FakeNowMs())

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, at))

	ops := oh.CommitWith(t, "INTO vanished_accounts", "DELETE FROM wallets")
	got := oh.ArgsOf(ops, "INTO vanished_accounts")
	ts := at.UTC().Format("2006-01-02T15:04:05.000Z")
	for _, want := range []string{"user-1", "ios-phone", oh.B64(nonce), ts, "2026-09-16T10:00:00.000Z"} {
		if !strings.Contains(got, want) {
			t.Fatalf("the statement must carry %q; got %s", want, got)
		}
	}
}

func refused(t *testing.T, out, reason string) {
	t.Helper()
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, reason) {
		t.Fatalf("want AUTH_FORBIDDEN %s, got %s", reason, out)
	}
	if oh.Wrote() {
		t.Fatal("a refused vanish writes nothing")
	}
}

func TestVanish_withoutAValidDeviceSignatureIsRefused(t *testing.T) {
	// The seed holder's own key, under the owner's device id.
	script(false)
	refused(t, oh.RunMain(t, main, vanish(thief, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs()))), "signature_invalid")

	// A device the roster does not list.
	script(false)
	refused(t, oh.RunMain(t, main, vanish(thief, "android-thief", 1, time.UnixMilli(oh.FakeNowMs()))), "device_not_active")
}

func TestVanish_signedOverAnOlderRosterIsRefused(t *testing.T) {
	script(false)
	refused(t, oh.RunMain(t, main, vanish(phone, "ios-phone", 2, time.UnixMilli(oh.FakeNowMs()))), "roster_version_not_head")
}

func TestVanish_aReusedNonceIsRefused(t *testing.T) {
	script(true)
	refused(t, oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs()))), "nonce_reused")
}

func TestVanish_outsideTheFiveMinuteWindowIsRefused(t *testing.T) {
	script(false)
	refused(t, oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs()).Add(-6*time.Minute))), "outside_window")
	script(false)
	refused(t, oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs()).Add(6*time.Minute))), "outside_window")
}

func TestVanish_withoutTheDeviceFieldsIsRefused(t *testing.T) {
	script(false)
	out := oh.RunMain(t, main, `{"user_id":"user-1","vanish_at":"2026-09-16T10:00:00.000Z"}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

// A replay of the same nonce racing this vanish
// fails the commit on the nonce's key. That is the nonce reused, and says so
// — not a storage error a client would retry.
func TestVanish_aConcurrentReplayOfTheNonceIsNonceReused(t *testing.T) {
	script(false)
	// The nonce is the change's first statement: after the home seq's two and
	// the record.
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":3,"results":[` +
		`{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},` +
		`{"kind":"exec","error":"UNIQUE constraint failed: vanish_nonces.user_id, vanish_nonces.nonce","code":"CONSTRAINT_VIOLATION"}]}`}

	out := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "nonce_reused") {
		t.Fatalf("want AUTH_FORBIDDEN nonce_reused, got %s", out)
	}
}

// The head is checked again AT the commit. A roster published
// between the signature check and the commit (the signer removed) leaves the
// signed version behind the head; the statement's version is then NULL, the
// commit fails on that statement, and the device is told why — not a storage
// error a client would retry.
func TestVanish_aRosterPublishedBeforeTheCommitIsNotHead(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	// The refusal is recognised by the statement's place in the change, so it
	// must be there: the change's second, after the home seq's two, the record
	// and the nonce.
	ops := oh.CommitWith(t, "INTO vanished_accounts")
	if !strings.Contains(ops[4].SQL, "INTO vanished_accounts") ||
		!strings.Contains(ops[4].SQL, "SELECT MAX(roster_version) FROM device_rosters WHERE user_id = ?") {
		t.Fatalf("the change's second statement must be the statement, with the head check; got %s", ops[4].SQL)
	}

	refusedAt := func(head string) string {
		script(false)
		oh.Host.TxResults = []string{`{"committed":false,"failed_index":4,"results":[` +
			`{"kind":"exec"},{"kind":"exec"},{"kind":"exec"},{"kind":"exec","rows_affected":1},` +
			`{"kind":"exec","error":"NOT NULL constraint failed: vanished_accounts.cred_ed25519_pub","code":"CONSTRAINT_VIOLATION"}]}`}
		// The head is read again only after the commit is refused.
		oh.Host.QueryResults = append(oh.Host.QueryResults, head)
		return oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	}

	// The head moved on: that is the reason, by name.
	if out := refusedAt(`{"rows":[{"v":2}]}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "roster_version_not_head") {
		t.Fatalf("want AUTH_FORBIDDEN roster_version_not_head, got %s", out)
	}
	// Still the head: refused for another fact, not reported as this one.
	if out := refusedAt(`{"rows":[{"v":1}]}`); strings.Contains(out, "roster_version_not_head") || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a refusal at the head is not roster_version_not_head, got %s", out)
	}
}

// The nonce is remembered by its bytes. Base64 with
// non-zero padding bits decodes, leniently, to the same bytes under another
// spelling — a replay that a text comparison would take for a new nonce.
func TestVanish_aNonceSpelledNonCanonicallyIsRefused(t *testing.T) {
	canonical := oh.B64(nonce)
	if !strings.HasSuffix(canonical, "M=") {
		t.Fatalf("fixture: expected the nonce to end in M=, got %s", canonical)
	}
	respelled := strings.TrimSuffix(canonical, "M=") + "N="
	script(false)

	out := oh.RunMain(t, main, strings.Replace(vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())), canonical, respelled, 1))

	if !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED and no write, got %s", out)
	}
}

// A vanishing owner's groups go to an admin, or are deleted — and
// that is settled before the vanish commits, so a group is never left with an
// owner who is gone.
func TestVanish_settlesTheGroupsItOwnsBeforeItsOwnCommit(t *testing.T) {
	script(false)
	// Replace "owns nothing" with one group and no admin to take it.
	oh.Host.QueryResults[len(oh.Host.QueryResults)-1] = `[{"conversation_id":"g1"}]`
	// No admin; the audience: the participants; after the group's commit,
	// nothing more owed under the vanish's key.
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[]`, `[{"user_id":"user-1"}]`, oh.NothingOwed)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	writes := oh.WriteTxs(t)
	if len(writes) < 2 || !strings.Contains(writes[0], "SET status = 'DELETED'") ||
		!strings.Contains(writes[len(writes)-1], "INTO vanish_nonces") {
		t.Fatalf("the group is settled first, the vanish after; transactions %v", writes)
	}
}

func TestVanish_groupsItCouldNotSettleHoldTheVanish(t *testing.T) {
	script(false)
	oh.Host.QueryResults[len(oh.Host.QueryResults)-1] = `` // the owned groups unread

	ack := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("an unsettled group holds the vanish, retryably; got %s", ack)
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("nothing of the vanish is written, its nonce unspent; transactions %v", oh.Host.TxOps)
	}
}

// A device that lapsed speaks for nobody — the forgotten phone in a
// drawer least of all may erase the account.
func TestVanish_byALapsedDeviceIsRefused(t *testing.T) {
	script(false)
	oh.Host.QueryResults[2] = `{"rows":[{"suite":1,"ed25519_pub":"` + oh.B64(phone.Credential.Ed25519Pub) + `","registered_at_ms":1,"lapsed":1}]}`
	refused(t, oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs()))), "signer_expired")
	if oh.Wrote() {
		t.Fatal("nothing may be written for a lapsed signer")
	}
}

// The record is the caller's own key, in the vanish's own commit.
func TestVanish_recordsItselfInTheVanishsOwnCommit(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the record moved out of the commit, or dropped.
	ops := oh.CommitWith(t, "UPDATE users", "INTO vanish_nonces", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("account.vanish", "user-1", "user-1")) {
		t.Fatalf("the record is the caller's own key for this vanish, got %s", got)
	}
	if oh.Executed("idempotency_log") {
		t.Fatalf("nothing is recorded outside the commit; executes were %v", oh.Host.Executes)
	}
}

// The answer carries the seq the vanish's record holds — never a topic's seq
// read after the commit. The profile's wake is owed in the commit,
// and the account's topic, users/global and every peer's feed are owed
// copies, written in the same commit.
func TestVanish_answersItsRecordedSeqAndOwesEveryOtherTopic(t *testing.T) {
	script(false)
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	if !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"vanished_at":"2026-09-16T10:00:00.000Z"`) {
		t.Fatalf("the vanish is answered with the seq its record holds, got %s", ack)
	}
	ops := oh.CommitWith(t, "INTO vanish_nonces", "INSERT INTO fanout_owed")
	if !oh.HomeWakeOwed(ops, "user/user-1/profile") {
		t.Fatalf("the commit owes the profile its wake; ops %v", ops)
	}
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	// MUTATION: a copy left out of the commit — told by a loop after it, lost
	// when the run stops.
	for _, want := range []string{"user/user-1/account", "account.purged"} {
		if !strings.Contains(owed, want) {
			t.Fatalf("the commit owes %s; owed %s", want, owed)
		}
	}
	// MUTATION: the ghosted `user.updated` back on the topic every
	// signed-in socket could hear.
	if strings.Contains(owed, "users/global") || strings.Contains(owed, "user.updated") {
		t.Fatalf("nothing is published on users/global any more; owed %s", owed)
	}
	// MUTATION: the peers' feeds selected without the account itself excluded
	// — its own devices told to erase it, from a copy nothing reads.
	if sql := oh.SQLOf(ops, "'user/' || p2.user_id || '/feed'"); !strings.Contains(sql, "p2.user_id != ?") ||
		!strings.Contains(sql, "p2.left_at IS NULL") {
		t.Fatalf("every active co-participant but the account; got %s", sql)
	}
	for _, p := range oh.Host.Publishes {
		if p.Topic == "account-vanish:fanout" {
			t.Fatalf("no trigger for a second function: the commit owes the fan-out itself")
		}
	}
}

// A vanish that committed and is sent again is answered as done, before its
// signature's gates: its nonce is spent, and refused nonce_reused the device
// would take a vanish the server made for one that never happened.
func TestVanish_aReplayIsAnsweredAsDoneBeforeItsSpentNonce(t *testing.T) {
	script(true) // the nonce is spent — the gate would refuse it
	oh.Host.QueryResults[1] = oh.RecordedRow(t, struct {
		UserID string `json:"user_id"`
	}{"user-1"}, true, 7, `{"result":{"server_seq":7,"vanished_at":"2026-09-16T10:00:00.000Z"}}`)
	oh.Host.QueryResults[2] = oh.NothingOwed

	out := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the hit check removed — refused nonce_reused.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":7`) {
		t.Fatalf("a replay is answered as done with its seq, got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and tells nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
	if q := oh.Host.Queries[1]; q.Args != `["`+oh.RecordKey("account.vanish", "user-1", "user-1")+`"]` {
		t.Fatalf("the replay is looked up under the caller's own key; got %s", q.Args)
	}
}

func TestVanish_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	script(false)
	oh.Host.QueryResults[1] = `` // the record read fails; the rest would vanish

	out := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: a failed read taken for "not seen" — the vanish runs again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("it is refused retryably, got %s", out)
	}
	if oh.Wrote() {
		t.Fatalf("nothing is written; tx=%v", oh.Host.TxOps)
	}
}

// The account vanishes once: a second vanish — another device, another nonce
// — finds the first's record and is answered as it was, never refused as a
// different request under the same key.
func TestVanish_aSecondVanishOfTheAccountIsAnsweredAsTheFirst(t *testing.T) {
	script(false)
	oh.Host.QueryResults[1] = oh.RecordedRow(t, struct {
		UserID string `json:"user_id"`
	}{"user-1"}, true, 7, `{"result":{"server_seq":7,"vanished_at":"2026-09-15T08:00:00.000Z"}}`)
	oh.Host.QueryResults[2] = oh.NothingOwed

	out := oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the whole request digested — the second device is told
	// CONFLICT about an account that is gone.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, "2026-09-15T08:00:00.000Z") || oh.Wrote() {
		t.Fatalf("answered as the vanish that happened, writing nothing; got %s", out)
	}
}

// No 1:1 call has a server row (call history is each device's own), so the vanish touches no
// call-history table, no call block and no ring
// ledger — and stays within one commit's statement bound.
func TestVanish_touchesNoCallHistoryAndStaysWithinOneCommit(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	ops := oh.CommitWith(t, "INTO vanished_accounts")
	for _, op := range ops {
		// MUTATION: a statement on a table migration 0247 dropped — the whole
		// vanish fails on every retry and the account is never erased.
		for _, gone := range []string{"call_history", "call_blocks", "call_push_log", "call_grant_keys"} {
			if strings.Contains(op.SQL, gone) {
				t.Fatalf("the vanish touches %s: %s", gone, op.SQL)
			}
		}
	}
	// MUTATION: the bound (99 statements) passed — the host refuses the whole
	// vanish on every retry and the account is never erased.
	if len(ops) > 99 {
		t.Fatalf("a commit holds at most 99 statements; the vanish holds %d", len(ops))
	}
}

// The account's avatar file goes with it: the profile
// is a ciphertext the vanish cannot read, so the account's claims in avatar_files
// are moved to the release owner in the vanish's commit, the release job is owed
// there, and the row keeps nothing of the person.
func TestVanish_owesTheUnpinOfTheAccountsAvatar(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	// MUTATION: the unpin left out — the file stays pinned with no owner, and
	// any account can claim it as its own avatar and keep it for good.
	ops := oh.CommitWith(t, "INTO vanished_accounts", "INSERT INTO fanout_owed")
	got := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	if !strings.Contains(got, oh.JobUnpinSuperseded) || !strings.Contains(got, `{"owner":"user:user-1"}`) {
		t.Fatalf("the avatar's unpin is owed in the vanish's commit; owed %s", got)
	}
	// MUTATION: the claims left under the account — the job finds nothing to release.
	if args := oh.ArgsOf(ops, "UPDATE OR REPLACE avatar_files SET owner = ?"); args != "[[release:user:user-1 user:user-1]]" {
		t.Fatalf("every claim of the account moves to its release owner; got %s", args)
	}
	// MUTATION: the profile's ciphertexts or the username tag kept on a vanished account.
	if sql := oh.SQLOf(ops, "UPDATE users"); !strings.Contains(sql, "username_tag = NULL") {
		t.Fatalf("the tag goes with the row: %s", sql)
	}
	if oh.SQLOf(ops, "DELETE FROM profiles WHERE user_id = ?") == "" {
		t.Fatalf("the profile's two ciphertexts are deleted in the vanish's commit")
	}
	// MUTATION: the own-device keyring kept — the contacts' profile keys of a vanished account stay in the dump.
	// MUTATION: the profile-root escrow left behind with a gone account.
	if oh.SQLOf(ops, "DELETE FROM profile_escrows WHERE user_id = ?") == "" {
		t.Fatal("the vanish deletes the account's profile escrow")
	}
	// MUTATION: the profile signer's public keys left behind with a gone account.
	if oh.SQLOf(ops, "DELETE FROM profile_signer_keys WHERE user_id = ?") == "" {
		t.Fatal("the vanish deletes the profile signer's keys")
	}
	if oh.SQLOf(ops, "DELETE FROM profile_keyrings WHERE user_id = ?") == "" {
		t.Fatalf("the own-device keyring is deleted in the vanish's commit")
	}
	for _, bad := range []string{"username =", "display_name", "bio", "profile_picture_url", "avatar_encryption_key"} {
		if sql := oh.SQLOf(ops, "UPDATE users"); strings.Contains(sql, bad) {
			t.Fatalf("the row has no profile column %q: %s", bad, sql)
		}
	}
}

// opIndex is the place of the first statement holding every fragment, or -1.
func opIndex(ops []oh.TxOp, fragments ...string) int {
	for i, op := range ops {
		all := true
		for _, f := range fragments {
			all = all && strings.Contains(op.SQL, f)
		}
		if all {
			return i
		}
	}
	return -1
}

// Every group peer is owed the vanish, selected inside the commit.
// No peer is found through a person's block or a DM any
// more — the server holds neither; contacts are told by the vanishing device's
// deposits and by ACCOUNT_VANISHED on their doors.
func TestVanish_bug1039_owesThePurgeToItsGroupPeersOnly(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	ops := oh.CommitWith(t, "INTO vanish_nonces", "INSERT INTO fanout_owed")
	owe := opIndex(ops, "INSERT INTO fanout_owed", "p2.user_id")
	if owe < 0 {
		t.Fatal("the purge audience is in the commit")
	}
	sql := ops[owe].SQL
	for _, want := range []string{"p2.user_id != ?", "p2.left_at IS NULL"} {
		if !strings.Contains(sql, want) {
			t.Fatalf("the purge audience lacks %q; got %s", want, sql)
		}
	}
	// MUTATION: the block term restored — the audience reads a table the
	// server no longer has.
	if strings.Contains(sql, "user_blocks") {
		t.Fatalf("no peer is found through a person's block: %s", sql)
	}
	// The selection is bound to the account and to nobody else's relations.
	if got := oh.ArgsOf(ops[owe:owe+1], "INSERT INTO fanout_owed"); !strings.Contains(got, "account.purged") ||
		strings.Count(got, "user-1") < 2 {
		t.Fatalf("the purge is owed for this account, and its audience is bound to it; got %s", got)
	}
}

// The statements the audience's meaning rests on, in the commit's own
// order, for tests/specs/account-vanish-peers-sql to EXECUTE on a real SQLite.
// WRITE_VANISH_PEERS_VECTOR=1 go test -count=1 -run TestVanish_bug1039_vector .
func TestVanish_bug1039_vector(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanish_nonces", "INSERT INTO fanout_owed")

	var picked []map[string]interface{}
	for _, frag := range [][]string{
		// The groups of the account's open join requests, marked and their seqs
		// moved: the rows end at them, and their close is owed.
		{"INSERT INTO commit_marks"},
		{"INSERT INTO event_seq", "FROM commit_marks"},
		{"UPDATE event_seq SET next_seq = next_seq + 1", "FROM commit_marks"},
		{"INSERT INTO fanout_owed", "/admins"},
		{"DELETE FROM commit_marks"},
		{"INSERT INTO fanout_owed", "p2.user_id"},
		{"UPDATE conversation_participants SET left_at"},
		// The memory of who decided a block last, and the budget spent on blocks: erased with the account.
		{"DELETE FROM state_decisions WHERE kind IN"},
		{"DELETE FROM state_decisions WHERE user_id"},
		{"DELETE FROM user_lookups WHERE caller_user_id IN (?,"},
		// Every relay provider's budget (Helius, Alchemy, Esplora).
		{"DELETE FROM user_lookups WHERE caller_user_id IN (SELECT value FROM json_each(?))"},
	} {
		i := opIndex(ops, frag...)
		if i < 0 {
			t.Fatalf("the commit holds no statement for %v", frag)
		}
		picked = append(picked, map[string]interface{}{"kind": "exec", "at": i, "sql": ops[i].SQL, "args": ops[i].Args})
	}
	// In the commit's order: the vector is executed in the order it lists.
	sort.SliceStable(picked, func(i, j int) bool { return picked[i]["at"].(int) < picked[j]["at"].(int) })
	for _, p := range picked {
		delete(p, "at")
	}
	out, err := json.MarshalIndent(picked, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "account-vanish-peers-ops.json")
	if os.Getenv("WRITE_VANISH_PEERS_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the vanish's peer statements changed: run tests/specs/account-vanish-peers-sql against the new ones - " +
			"WRITE_VANISH_PEERS_VECTOR=1 go test -count=1 -run TestVanish_bug1039_vector .")
	}
}

// A join request is no membership. The purge
// reads neither side of a request as a member, and the account's open requests
// are closed on their groups' admins' topics, each row at its group's seq.
// Executed in tests/specs/account-vanish-peers-sql.
func TestVanish_bug1218_aRequestIsNoMembership(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanish_nonces", "INSERT INTO commit_marks")

	purge := opIndex(ops, "INSERT INTO fanout_owed", "p2.user_id")
	marks := opIndex(ops, "INSERT INTO commit_marks")
	rows := opIndex(ops, "UPDATE conversation_participants SET left_at")
	closes := opIndex(ops, "INSERT INTO fanout_owed", "'/admins'")
	if purge < 0 || marks < 0 || rows < 0 || closes < 0 {
		t.Fatalf("the purge, the marks, the rows' end and the closes are all in the commit; got %d %d %d %d",
			purge, marks, rows, closes)
	}
	// MUTATION: the marks read after the rows ended — no request is open by then.
	if !(marks < purge && marks < rows && rows < closes) {
		t.Fatalf("marked before the rows end, the closes owed after; marks %d rows %d closes %d", marks, rows, closes)
	}
	request := oh.JoinRequestRowSQL("p1")
	if sql := ops[purge].SQL; !strings.Contains(sql, "p1.ever_member = 1 OR NOT "+request) ||
		!strings.Contains(sql, "AND NOT "+oh.JoinRequestRowSQL("p2")) {
		t.Fatalf("the purge reads neither side of a request as a member; got %s", sql)
	}
	if sql := ops[marks].SQL; !strings.Contains(sql, "p.left_at IS NULL AND "+oh.JoinRequestRowSQL("p")) {
		t.Fatalf("only the account's OPEN requests are marked; got %s", sql)
	}
	if sql := ops[rows].SQL; !strings.Contains(sql, oh.AcrossSeqOf("conversation_participants.conversation_id")) {
		t.Fatalf("a request's row ends at its group's seq; got %s", sql)
	}
	if got := oh.ArgsOf(ops[closes:closes+1], "INSERT INTO fanout_owed"); !strings.Contains(got, "join-request.closed") ||
		!strings.Contains(got, "open-requests") {
		t.Fatalf("each marked group's admins are owed the close; got %s", got)
	}
}

// A group call's seats name nobody, so a vanish has nothing of them to
// delete — and must not reach for a table that names a party (migration 0249).
func TestVanish_touchesNoGroupCall(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanished_accounts")
	for _, op := range ops {
		// MUTATION: the 0195 deletes kept — they name tables that no longer exist.
		if strings.Contains(op.SQL, "group_call") {
			t.Fatalf("a vanish touches no group call: %s", op.SQL)
		}
	}
}

// A vanish leaves no key material of the account: no recovery
// vault (offline guessing material for the recovery words), no prekey anyone
// could open a session on, no credential (and so no device a wake goes to:
// PushStandingSQL), no mailbox — in its own
// commit, the credentials after the statement copied the signer's. The rosters
// and the pinned account key stay: `account.vanish-status` serves the links
// and they verify under that key.
func TestVanish_m14_leavesNoKeyMaterial(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanished_accounts")
	statement := opIndex(ops, "INTO vanished_accounts")
	for _, table := range []string{
		// MUTATION: the vault kept — its verifier is offline guessing material.
		"recovery_vaults",
		// MUTATION: the prekeys kept — prekeys.fetch serves a vanished account.
		"user_one_time_prekeys", "user_signed_prekeys", "signed_prekey_marks",
		// MUTATION: the credentials kept, active or pending.
		"device_credentials", "device_join_requests", "pending_recoveries",
	} {
		stmt := "DELETE FROM " + table + " WHERE user_id = ?"
		i := opIndex(ops, stmt)
		if i < 0 {
			t.Fatalf("the vanish's commit deletes %s", table)
		}
		if got := oh.ArgsOf(ops, stmt); got != "[[user-1]]" {
			t.Fatalf("%s: the account's own rows only; got %s", table, got)
		}
		// MUTATION: the credentials deleted before the statement — its copy of
		// the signer's credential reads NULL and the vanish fails for good.
		if i < statement {
			t.Fatalf("%s is deleted after the statement copied the signer's credential", table)
		}
	}
	// MUTATION: the rosters or the pinned key deleted — account.vanish-status
	// serves no link, or a chain with no key to verify it under.
	for _, kept := range []string{"device_rosters", "account_identities"} {
		for _, op := range ops {
			if strings.HasPrefix(strings.TrimSpace(op.SQL), "DELETE FROM "+kept) {
				t.Fatalf("the vanish keeps %s: %s", kept, op.SQL)
			}
		}
	}
}

// The NFT scan's budget is the signed-in wallet's (the scan runs
// before the account exists); its rows go with the account's wallets, before
// the wallets do.
func TestVanish_endsTheWalletsNFTScanBudget(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanished_accounts")
	scan := opIndex(ops, "DELETE FROM user_lookups", "'"+oh.NFTVerifyBudgetKeyPrefix+"' || wallet_address")
	// MUTATION: the delete dropped, or placed after the wallets' — it then
	// finds no wallet and the scan's times stay for good.
	if scan < 0 || scan > opIndex(ops, "DELETE FROM wallets WHERE user_id = ?") {
		t.Fatalf("the wallets' scan budget goes before the wallets; at %d", scan)
	}
	if got := oh.ArgsOf([]oh.TxOp{ops[scan]}, ""); got != "[[user-1]]" {
		t.Fatalf("the account's own wallets only; got %s", got)
	}
}

// The group avatars a vanishing account set go to each group's
// owner (or to nobody for a deleted group) in the vanish's commit, after it left
// every group — never left charged to an account that is gone.
func TestVanish_m4_theAccountsGroupAvatarChargesMoveInTheCommit(t *testing.T) {
	script(false)

	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))

	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at")
	left, charge := -1, -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "UPDATE conversation_participants SET left_at") {
			left = i
		}
		if strings.Contains(op.SQL, "SET charged_to = (SELECT c.created_by") {
			charge = i
		}
	}
	// MUTATION: the move dropped — a throwaway admin sets a 1 MiB avatar and
	// vanishes, and the file stays pinned in nobody's quota. MUTATION: placed
	// before the leave — the account still stands, nothing moves.
	if charge < 0 || charge < left {
		t.Fatalf("the charges move after the leave, in the commit: left %d, charge %d", left, charge)
	}
	if got := oh.ArgsOf(ops, "SET charged_to = (SELECT c.created_by"); got != "[[user-1]]" {
		t.Fatalf("the account's own charges, every group; got %s", got)
	}
}

// What a member who joins a public group after the vanish
// reads of the account. The statements that decide it, in the commit's order,
// for tests/specs/account-vanish-replay-sql to EXECUTE on a real SQLite: every
// conversation the account was a member of (never one it only asked to join)
// is marked after its rows end; its messages' bodies on those topics become
// tombstones; one `member.purged` goes on each topic; its pins and the pins it
// made go; its attachments are marked for the clearing job, which is owed.
// WRITE_VANISH_REPLAY_VECTOR=1 go test -count=1 -run TestVanish_bug1552_vector .
func TestVanish_bug1552_vector(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanish_nonces", "UPDATE events SET data")

	argsHold := func(op oh.TxOp, s string) bool { return strings.Contains(fmt.Sprint(op.Args), s) }
	picks := []func(op oh.TxOp) bool{
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "UPDATE conversation_participants SET left_at") },
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "INSERT INTO commit_marks") },
		func(op oh.TxOp) bool {
			return strings.Contains(op.SQL, "event_seq") && strings.Contains(op.SQL, "FROM commit_marks") &&
				!strings.Contains(op.SQL, "INSERT INTO events") && !strings.Contains(op.SQL, "fanout_owed")
		},
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "UPDATE messages SET deleted_at") },
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "UPDATE events SET data") },
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "UPDATE events SET type") },
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "DELETE FROM message_pins") },
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "UPDATE message_attachments SET clearing_key") },
		func(op oh.TxOp) bool {
			return strings.Contains(op.SQL, "UPDATE users") && strings.Contains(op.SQL, "deleted_at = ?")
		},
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "INSERT INTO events") && argsHold(op, memberOf) },
		func(op oh.TxOp) bool {
			return strings.Contains(op.SQL, "INSERT INTO fanout_owed") &&
				(argsHold(op, memberOf) || argsHold(op, oh.JobClearAttachments))
		},
		func(op oh.TxOp) bool { return strings.Contains(op.SQL, "DELETE FROM commit_marks") },
	}
	var picked []map[string]interface{}
	seen := make([]bool, len(picks))
	for _, op := range ops {
		for i, p := range picks {
			if p(op) {
				seen[i] = true
				picked = append(picked, map[string]interface{}{"kind": "exec", "sql": op.SQL, "args": op.Args})
				break
			}
		}
	}
	for i, s := range seen {
		// MUTATION: any of the erase, the event, the pins, the attachments or the
		// job dropped from the commit.
		if !s {
			t.Fatalf("the commit holds no statement for pick %d", i)
		}
	}
	// The member-of set is marked after the rows end (a request's row keeps the
	// seq its own set gave it), and the erase reads it.
	rows := opIndex(ops, "UPDATE conversation_participants SET left_at")
	marked := -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO commit_marks") && argsHold(op, memberOf) {
			marked = i
		}
	}
	erase := opIndex(ops, "UPDATE events SET data")
	if !(rows < marked && marked < erase) {
		t.Fatalf("rows end %d, then the set is marked %d, then the bodies are erased %d", rows, marked, erase)
	}
	// MUTATION: the reach dropped - groups it was only invited to, only asked
	// to join, or left long ago are told it existed.
	if sql := ops[marked].SQL; !strings.Contains(sql, vanishLogReach) {
		t.Fatalf("only the conversations its events may still be in are marked; got %s", sql)
	}
	// The reactions and the pins are neutralised on the marked topics.
	for _, frag := range []string{"SET type = 'reaction.removed'", "SET type = 'message.unpinned'"} {
		if i := opIndex(ops, frag); i < 0 || i < marked {
			t.Fatalf("%s on the marked topics, after the marks; at %d", frag, i)
		}
	}
	out, err := json.MarshalIndent(picked, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "account-vanish-replay-ops.json")
	if os.Getenv("WRITE_VANISH_REPLAY_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the vanish's replay statements changed: run tests/specs/account-vanish-replay-sql against the new ones - " +
			"WRITE_VANISH_REPLAY_VECTOR=1 go test -count=1 -run TestVanish_bug1552_vector .")
	}
}

// A key the vanished account minted looped every 5 s on a member's phone. Its
// devices' unacked archive-key envelopes stayed in other members' key mailboxes, where nobody
// could ever judge their sender, and each hid its want from every holder (oh.ShareHidesWantSQL).
// The vanish deletes them in its commit; tests/specs/archivekey-wants-sql EXECUTES the statement
// (the vanished sender's gone, everyone else's kept). Write again after a change:
// WRITE_VANISH_SHARES_VECTOR=1 go test -count=1 -run TestVanish_deletesTheSharesItsDevicesSent .
func TestVanish_deletesTheSharesItsDevicesSent(t *testing.T) {
	script(false)
	oh.RunMain(t, main, vanish(phone, "ios-phone", 1, time.UnixMilli(oh.FakeNowMs())))
	ops := oh.CommitWith(t, "INTO vanished_accounts")

	// MUTATION: the delete dropped — the vanished account's envelopes hide its key's wants for good.
	i := opIndex(ops, "DELETE FROM archive_key_shares WHERE sender_user_id = ?")
	if i < 0 {
		t.Fatal("the vanish deletes the archive-key envelopes its devices sent")
	}
	if len(ops[i].Args) != 1 || ops[i].Args[0] != "user-1" {
		t.Fatalf("by the vanishing account alone; got %v", ops[i].Args)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "vanish shares", "kind": "exec", "sql": ops[i].SQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "account-vanish-shares-ops.json")
	if os.Getenv("WRITE_VANISH_SHARES_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the vanish's share statement changed: " +
			"WRITE_VANISH_SHARES_VECTOR=1 go test -count=1 -run TestVanish_deletesTheSharesItsDevicesSent .")
	}
}
