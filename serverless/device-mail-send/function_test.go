//go:build !wasip1

// One device's mail (migration 0113): who may put an
// envelope in it, how much may wait, and that a retry is the same mail.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The sending device: listed, and bound to the caller's session.
const senderStanding = `{"results":[{"rows":[{"device_id":"d","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},` + oh.BoundToTheCaller + `]}`

// The recipient's device (DeviceStanding: no session is its).
const standingOK = `{"results":[{"rows":[{"device_id":"d","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]}]}`
const standingNone = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[]}]}`

func committed(affected int, owner string) string {
	held := `[]`
	if owner != "" {
		held = `[{"sender_user_id":"` + owner + `"}]`
	}
	return `{"committed":true,"results":[{"kind":"exec","rows_affected":` + string(rune('0'+affected)) +
		`},{"kind":"query","rows":` + held + `}]}`
}

// The caller, its device, the key-access gate (a shared group), the recipient's
// standing.
func script(recipient string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-a"
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{senderStanding, recipient}
}

// A want to a group co-member: the plain case, with no rule of its own beyond
// the gates every kind passes.
const mail = `{"sender_device_id":"ios-a","mail_id":"mail-1","recipient_user_id":"user-b",` +
	`"recipient_device_id":"pixel-b","kind":"profile.want","envelope":"AAAA"}`

var confirm = strings.Replace(mail, "profile.want", "session.confirm", 1)

func TestSend_storesTheMailInOneCommitWithItsBound(t *testing.T) {
	script(standingOK)
	oh.Host.TxResults = []string{committed(1, "user-a")}
	out := oh.RunMain(t, main, mail)
	if !strings.Contains(out, `"ok":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("stored; got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO device_mail")
	insert := oh.SQLOf(ops, "INSERT INTO device_mail")
	// MUTATION: no bound — a sender in a loop fills the table.
	if !strings.Contains(insert, "SELECT COUNT(*) FROM device_mail") {
		t.Fatalf("the bound is in the write; got %s", insert)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO device_mail"); !strings.Contains(args, "mail-1 user-b pixel-b user-a ios-a profile.want") {
		t.Fatalf("the caller as the sender; args %s", args)
	}
	if len(oh.Host.Publishes) != 1 || !strings.Contains(oh.Host.Publishes[0].Topic, "user/user-b/account") {
		t.Fatalf("the recipient's account is woken; got %v", oh.Host.Publishes)
	}
}

func TestSend_aRetryIsTheSameMail(t *testing.T) {
	script(standingOK)
	oh.Host.TxResults = []string{committed(0, "user-a")}
	out := oh.RunMain(t, main, mail)
	if !strings.Contains(out, `"deduped":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("answered delivered, nobody woken twice; got %s", out)
	}
}

func TestSend_refusesAMailIdAnotherAccountHolds(t *testing.T) {
	script(standingOK)
	oh.Host.TxResults = []string{committed(0, "user-x")}
	// MUTATION: the owner not compared — another account's mail confirmed as ours.
	if out := oh.RunMain(t, main, mail); !strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("refused; got %s", out)
	}
}

func TestSend_refusedByTheBoundIsRetryable(t *testing.T) {
	script(standingOK)
	oh.Host.TxResults = []string{committed(0, "")}
	out := oh.RunMain(t, main, mail)
	// MUTATION: the reason dropped — the sender cannot tell a full mailbox from a rate limit.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, `"recipient_mailbox_full"`) {
		t.Fatalf("rate limited, named; got %s", out)
	}
}

func TestSend_toADeviceThatDoesNotStandIsFinal(t *testing.T) {
	script(standingNone)
	out := oh.RunMain(t, main, mail)
	// MUTATION: no recipient check — mail waiting for a device that is gone.
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("refused for good; got %s", out)
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatal("nothing written")
	}
}

func TestSend_aStrangerFillsNobodysMailbox(t *testing.T) {
	script(standingOK)
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[]`}
	out := oh.RunMain(t, main, mail)
	// MUTATION: no key-access gate.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("refused before anything is written; got %s", out)
	}
}

func TestSend_onlyTheKindsItKnows(t *testing.T) {
	script(standingOK)
	out := oh.RunMain(t, main, strings.Replace(mail, "profile.want", "anything", 1))
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("refused; got %s", out)
	}
}

// A confirm says "this device is running", so it goes only
// where presence goes. That is never another account through this
// mailbox: a contact's confirm is a deposit, and a group co-member never saw
// presence. Refused before any relation or setting is read.
func TestSend_aConfirmNeverGoesToAnotherAccount(t *testing.T) {
	script(standingOK)
	out := oh.RunMain(t, main, confirm)
	// MUTATION: the confirm let through to a co-member — a per-device online
	// oracle for anyone who shares a group.
	if !strings.Contains(out, `"presence_not_shared"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("refused before anything is written; got %s", out)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "ghost_trail_enabled") {
			t.Fatalf("no setting is read for it: %s", q.Query)
		}
	}
}

func TestSend_aConfirmToThisAccountsOwnDeviceNeedsNoPresence(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-a"
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`}
	oh.Host.BatchResults = []string{senderStanding, standingOK}
	oh.Host.TxResults = []string{committed(1, "user-a")}
	own := strings.Replace(confirm, `"recipient_user_id":"user-b"`, `"recipient_user_id":"user-a"`, 1)
	if out := oh.RunMain(t, main, own); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a sibling device is confirmed to; got %s", out)
	}
}

// THE BOUND IS DERIVED, and it is exactly the largest envelope a control
// plaintext makes: one at the bound is taken, one character more is refused for
// good. (The arithmetic is written beside the constant and in
// scripts/wire-sizes-codegen.mjs; tests/specs/direct-message-v2.test.ts holds it
// against real envelopes.)
func TestSend_takesTheLargestControlEnvelopeAndNothingLarger(t *testing.T) {
	if maxEnvelopeBytes != oh.MaxControlEnvelopeBase64 {
		t.Fatalf("the bound is %d, derived %d", maxEnvelopeBytes, oh.MaxControlEnvelopeBase64)
	}
	withEnvelope := func(n int) string {
		return strings.Replace(mail, `"envelope":"AAAA"`, `"envelope":"`+strings.Repeat("A", n)+`"`, 1)
	}

	script(standingOK)
	oh.Host.TxResults = []string{committed(1, "user-a")}
	out := oh.RunMain(t, main, withEnvelope(maxEnvelopeBytes))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the largest envelope must be taken; got %s", out)
	}

	script(standingOK)
	out = oh.RunMain(t, main, withEnvelope(maxEnvelopeBytes+1))
	// MUTATION: the bound left at 16 KiB, or at 48 KiB — either is not what the
	// envelopes are, and a bound above them is a mailbox that takes payloads.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "envelope too large") ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("one past the bound is refused for good; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing is written for it; wrote %v", oh.Host.TxOps)
	}
}

// A grant, a want and the own-device key bundle
// travel in this mailbox under the gate every kind passes. A grant reaches an
// account the sender shares a conversation with and nobody else; a want too; the
// bundle carries the root key and goes to the sender's OWN devices only.
func TestSend_bug880_theProfileKindsPassTheSameGates(t *testing.T) {
	for _, kind := range []string{"profile.grant", "profile.want"} {
		body := strings.Replace(mail, "profile.want", kind, 1)

		// To a related account: stored. No presence rule: a grant is not "this
		// device is running", and the answer to a want is the owner's act.
		script(standingOK)
		oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`}
		oh.Host.TxResults = []string{committed(1, "user-a")}
		if kind == "profile.grant" {
			oh.Host.TxResults = []string{committedNotice(1, "user-a")} // a grant's commit starts with its replace
		}
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ok":true`) {
			t.Fatalf("%s to a related account is stored; got %s", kind, out)
		}

		// To a stranger: refused before anything is written, as the same
		// no_shared_conversation every key fetch gives.
		script(standingOK)
		oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[]`}
		out := oh.RunMain(t, main, body)
		// MUTATION: the profile kinds skip the key-access gate — a grant to anyone.
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%s to a stranger: refused, nothing written; got %s", kind, out)
		}
	}
}

func TestSend_bug880_theRootKeyBundleGoesToTheSendersOwnDevicesOnly(t *testing.T) {
	body := strings.Replace(mail, "profile.want", "profile.keys", 1)

	// To another account, even a related one: refused, final, nothing written.
	script(standingOK)
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`}
	out := oh.RunMain(t, main, body)
	// MUTATION: the own-account rule dropped — the root key mailed to a contact.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("the bundle holds the root key; refused to another account, got %s", out)
	}

	// To the sender's own other device: stored, with no relation to check.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-a"
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`}
	oh.Host.BatchResults = []string{senderStanding, standingOK}
	oh.Host.TxResults = []string{committed(1, "user-a")}
	own := strings.Replace(body, `"recipient_user_id":"user-b"`, `"recipient_user_id":"user-a"`, 1)
	if out := oh.RunMain(t, main, own); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a sibling device is sent the bundle; got %s", out)
	}
}

// THE CHANGE NOTICE: "fetch, my profile moved", mailed to the
// devices that hold the current epoch's key once a publish lands.

// The commit of a notice: the replace, the write, the read back.
func committedNotice(affected int, owner string) string {
	held := `[]`
	if owner != "" {
		held = `[{"sender_user_id":"` + owner + `"}]`
	}
	return `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":` +
		string(rune('0'+affected)) + `},{"kind":"query","rows":` + held + `}]}`
}

// The caller, its device, key access to the recipient, the caller's Ghost Trail.
func scriptNotice(incognito int) {
	script(standingOK)
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`,
		`[{"ghost_trail_enabled":` + string(rune('0'+incognito)) + `}]`,
	}
}

var notice = strings.Replace(mail, "profile.want", "profile.changed", 1)

func TestSend_aChangeNoticeIsTakenUnderTheKeyAccessGate(t *testing.T) {
	scriptNotice(0)
	oh.Host.TxResults = []string{committedNotice(1, "user-a")}
	// MUTATION: the kind left out of `kinds` — every notice VALIDATION_FAILED, no rename seen.
	if out := oh.RunMain(t, main, notice); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a notice to a related account is stored; got %s", out)
	}

	script(standingOK)
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[]`}
	out := oh.RunMain(t, main, notice)
	// MUTATION: the notice skips the key-access gate — a fetch prompt to anyone.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a notice to a stranger: refused, nothing written; got %s", out)
	}
}

func TestSend_aChangeNoticeWhileIncognitoIsRefusedForGood(t *testing.T) {
	scriptNotice(1)
	out := oh.RunMain(t, main, notice)
	// MUTATION: no Ghost Trail read for the notice — mail nobody asked for, from an incognito owner.
	if !strings.Contains(out, `"presence_not_shared"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("refused, final; got %s", out)
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatal("nothing written")
	}
	var read string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "ghost_trail_enabled") {
			read = q.Query
		}
	}
	if !strings.Contains(read, "FROM user_settings") {
		t.Fatalf("Ghost Trail is the settings' column; read %q", read)
	}
}

func TestSend_aChangeNoticeGoesToAnotherAccountOnly(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-a"
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`}
	oh.Host.BatchResults = []string{senderStanding, standingOK}
	own := strings.Replace(notice, `"recipient_user_id":"user-b"`, `"recipient_user_id":"user-a"`, 1)
	out := oh.RunMain(t, main, own)
	// MUTATION: the own-account rule dropped — a sibling hears of a publish twice.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a notice to an own device is refused; got %s", out)
	}
}

func TestSend_aChangeNoticeReplacesTheOneWaitingInTheSameCommit(t *testing.T) {
	scriptNotice(0)
	oh.Host.TxResults = []string{committedNotice(1, "user-a")}
	oh.RunMain(t, main, notice)
	ops := oh.CommitWith(t, "DELETE FROM device_mail", "INSERT INTO device_mail")
	// MUTATION: the replace after the write — the bound counts the old notice, and a
	// notice to a full pair is refused instead of replacing.
	if !strings.HasPrefix(strings.TrimSpace(ops[0].SQL), "DELETE FROM device_mail") ||
		!strings.HasPrefix(strings.TrimSpace(ops[1].SQL), "INSERT INTO device_mail") {
		t.Fatalf("the replace comes first, then the bounded write; got %v", ops)
	}
	del := oh.SQLOf(ops, "DELETE FROM device_mail")
	// MUTATION: the kind dropped from the replace — a notice deletes a waiting grant.
	if !strings.Contains(del, "kind = ?") || !strings.Contains(del, "mail_id <> ?") {
		t.Fatalf("only an earlier mail of the kind is replaced, never the mail itself; got %s", del)
	}
	// MUTATION: the kind not bound to the request's — a notice deletes a waiting grant.
	// MUTATION: the pair not in the replace — one device's notice deletes another's.
	if args := oh.ArgsOf(ops, "DELETE FROM device_mail"); args != "[[profile.changed user-a ios-a pixel-b mail-1]]" {
		t.Fatalf("the replace is this sender device's to this recipient device; args %s", args)
	}
}

func TestSend_aGrantReplacesTheGrantsWaitingInTheSameCommit(t *testing.T) {
	script(standingOK)
	oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`}
	oh.Host.TxResults = []string{committedNotice(1, "user-a")}
	oh.RunMain(t, main, strings.Replace(mail, "profile.want", "profile.grant", 1))
	ops := oh.CommitWith(t, "DELETE FROM device_mail", "INSERT INTO device_mail")
	// MUTATION: the replace after the write — the bound counts the old grants first.
	if !strings.HasPrefix(strings.TrimSpace(ops[0].SQL), "DELETE FROM device_mail") ||
		!strings.HasPrefix(strings.TrimSpace(ops[1].SQL), "INSERT INTO device_mail") {
		t.Fatalf("the replace comes first, then the bounded write; got %v", ops)
	}
	// MUTATION: the kind not the request's — a grant deletes a waiting want or key bundle.
	// MUTATION: sender user/device or recipient device dropped — one device's grant deletes another's.
	if args := oh.ArgsOf(ops, "DELETE FROM device_mail"); args != "[[profile.grant user-a ios-a pixel-b mail-1]]" {
		t.Fatalf("this sender device's grants to this recipient device; args %s", args)
	}
}

func TestSend_onlyNoticesAndGrantsReplace(t *testing.T) {
	// A want to a related account, a key bundle to the sender's own device, a confirm to the own device.
	for _, c := range []struct{ kind, to string }{
		{"profile.want", "user-b"}, {"profile.keys", "user-a"}, {"session.confirm", "user-a"},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-a"
		oh.Host.QueryResults = []string{`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`}
		oh.Host.BatchResults = []string{senderStanding, standingOK}
		oh.Host.TxResults = []string{committed(1, "user-a")}
		body := strings.Replace(mail, "profile.want", c.kind, 1)
		body = strings.Replace(body, `"recipient_user_id":"user-b"`, `"recipient_user_id":"`+c.to+`"`, 1)
		oh.RunMain(t, main, body)
		ops := oh.CommitWith(t, "INSERT INTO device_mail")
		// MUTATION: the replace for every kind — a want, a key bundle or a confirm waiting for its device is lost.
		if len(ops) != 2 || oh.SQLOf(ops, "DELETE") != "" {
			t.Fatalf("%s is written as it was, with its bound; got %v", c.kind, ops)
		}
	}
}
