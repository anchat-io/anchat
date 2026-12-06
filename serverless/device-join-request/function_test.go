//go:build !wasip1

// A join request is one open request per account and at most three a day, and every accepted one alerts the owner.
package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var (
	alice    = oh.NewFakeAccount("user-1", 0x11)
	newPhone = oh.NewFakeDevice(alice, "ios-new", 0x23)
	commit   = oh.B64(make([]byte, 32))
	// The new phone's hardware key: the session it asks through.
	phoneSession = oh.NewFakeSessionKey(0x61)
	// A seed holder's own session, on another phone.
	thiefSession = oh.NewFakeSessionKey(0x62)
	// The account's device that can approve: the head lists it.
	oldPhone = oh.NewFakeDevice(alice, "ios-old", 0x21)
	genesis  = oh.BuildGenesis(alice, oldPhone)
)

const created = "2026-09-25T10:00:00.000Z"

func joinBody(d oh.FakeDevice) string {
	credB64 := d.WireCredential(alice)
	credBytes, _ := oh.DecodeB64(credB64, -1)
	commitBytes, _ := oh.DecodeB64(commit, 32)
	sig := d.Sign(oh.LabelJoinRequest, alice.UserID, d.DeviceID, credBytes, commitBytes, created)
	return `{"device_id":"` + d.DeviceID + `","credential":"` + credB64 + `","platform":"ios",` +
		`"display_name":"iPhone 15","commit":"` + commit + `","created_at":"` + created + `","request_sig":"` + sig + `"` +
		phoneSession.BindingProofJSON(alice.UserID, d.DeviceID, d.Key) + d.DeliveryKeysJSON() + `}`
}

type reads struct {
	own    []interface{}
	others []interface{}
	recent int
	noHead bool
	// This device's id is on record as revoked.
	revoked bool
	// The stored chain's links (oldest first); nil is the genesis that lists
	// the old phone.
	chain []oh.RosterLink
	// An open recovery (not cancelled, not completed) is held for this device id.
	recovering bool
}

func script(r reads) {
	oh.ResetHost()
	// The account's standing devices the security alert goes to.
	oh.ScriptDevices("apns", "ntfy", "fcm")
	oh.Host.CallerJWT = "wallet-1"
	// A new phone under the namespace's device policy `function`: the
	// gateway holds its session pending.
	oh.Host.CallerDeviceState = oh.SessionDevicePending
	oh.Host.CallerDeviceID = phoneSession.Did
	// The caller, then no other account holding the device id.
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `{"rows":[]}`}
	oh.Host.BatchResults = []string{batchFor(r), chainFor(r)}
	oh.Host.TxResults = []string{oh.TxAuto}
}

// chainFor renders the answer to LoadStoredChain's batch: who could approve.
func chainFor(r reads) string {
	links := r.chain
	if links == nil {
		links = []oh.RosterLink{genesis}
	}
	return oh.HeadBatch(alice.AccountPublicKey(), links...)
}

// batchFor renders the answer to the request's one read batch.
func batchFor(r reads) string {
	head := []interface{}{map[string]interface{}{"v": 1}}
	if r.noHead {
		head = []interface{}{map[string]interface{}{"v": 0}}
	}
	own := r.own
	if own == nil {
		own = []interface{}{}
	}
	others := r.others
	if others == nil {
		others = []interface{}{}
	}
	revoked := []interface{}{}
	if r.revoked {
		revoked = []interface{}{map[string]interface{}{"device_id": "ios-new"}}
	}
	recovering := []interface{}{}
	if r.recovering {
		recovering = []interface{}{map[string]interface{}{"device_id": "ios-new"}}
	}
	return oh.BatchOf(
		[]interface{}{map[string]interface{}{"account_public_key": oh.B64(alice.AccountPublicKey())}},
		head, revoked, []interface{}{}, own, recovering, others,
		[]interface{}{map[string]interface{}{"n": r.recent}},
	)
}

func TestJoinRequest_isAcceptedStoredAnnouncedAndAlerted(t *testing.T) {
	script(reads{})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"status":"pending"`) || !strings.Contains(out, `"expires_at_ms"`) {
		t.Fatalf("want a pending request, got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_join_requests", "INTO device_join_request_log", "INTO events")
	if got := oh.ArgsOf(ops, "INTO events"); !strings.Contains(got, "device.join_requested") {
		t.Fatalf("the account must be told; got %s", got)
	}
	if len(oh.Host.Pushes) == 0 {
		t.Fatal("every request alerts the owner")
	}
	for _, p := range oh.Host.Pushes {
		// No name, no platform and no id: the position, on the
		// account's own topic, of the request just committed; the phone approving
		// that very device by its own link reads the device there and draws no
		// banner for it, and every other device does.
		if strings.Contains(p.Message, "iPhone") {
			t.Fatalf("the alert must name no device: %s", p.Message)
		}
		if !strings.Contains(p.Message, `"security_alert"`) {
			t.Fatalf("the alert is the generic one: %s", p.Message)
		}
		// MUTATION: PushSecurityAlert(caller, "") — the linking phone cannot tell
		// its own approval's alert from another device's join, and banners it.
		if !strings.Contains(strings.ReplaceAll(p.Message, `\"`, `"`), `"p":`) || strings.Contains(p.Message, `ios-new`) {
			t.Fatalf("the alert carries the request's position, never the device's id: %s", p.Message)
		}
	}
	// The placeholder, the device's tag, the position and nothing else.
	oh.AssertPushesContentFree(t, "iPhone")
}

func TestJoinRequest_onlyOneOpenRequestPerAccount(t *testing.T) {
	script(reads{others: []interface{}{map[string]interface{}{"device_id": "android-other"}}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "join_pending") {
		t.Fatalf("want CONFLICT join_pending, got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) > 0 {
		t.Fatal("a refused request is neither stored nor alerted")
	}
}

func TestJoinRequest_atMostThreeADay(t *testing.T) {
	script(reads{recent: 3})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want RATE_LIMITED, not retryable; got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) > 0 {
		t.Fatal("a refused request is neither stored nor alerted")
	}
}

func TestJoinRequest_ourOwnRetryIsTheSameAnswerWithoutASecondAlert(t *testing.T) {
	expires := time.Now().UnixMilli() + 300000
	script(reads{own: []interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": commit,
		"request_sig": "other", "platform": "ios", "display_name": "iPhone 15",
		"status": "pending", "created_at": created, "expires_at_ms": expires,
		"session_subject": "wallet-1", "session_device_id": phoneSession.Did, "session_device_pending": 1,
	}}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("our own retry is ok; got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) > 0 {
		t.Fatal("a retry is neither stored again nor alerted again")
	}
}

func TestJoinRequest_aDeniedDeviceStaysDenied(t *testing.T) {
	script(reads{own: []interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": commit,
		"status": "denied", "created_at": created, "expires_at_ms": 1,
	}}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"DEVICE_DENIED"`) || oh.Wrote() {
		t.Fatalf("want DEVICE_DENIED and no write, got %s", out)
	}
}

func TestJoinRequest_withoutARosterIsTheGenesisPath(t *testing.T) {
	script(reads{noHead: true})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, "no_roster") {
		t.Fatalf("want NOT_FOUND no_roster, got %s", out)
	}
}

func TestJoinRequest_aCredentialAnotherAccountKeySignedIsRefused(t *testing.T) {
	mallory := oh.NewFakeAccount("user-1", 0x99)
	forged := oh.NewFakeDevice(mallory, "ios-new", 0x23)
	credB64 := forged.WireCredential(mallory)
	credBytes, _ := oh.DecodeB64(credB64, -1)
	commitBytes, _ := oh.DecodeB64(commit, 32)
	sig := forged.Sign(oh.LabelJoinRequest, "user-1", "ios-new", credBytes, commitBytes, created)
	script(reads{})

	out := oh.RunMain(t, main, `{"device_id":"ios-new","credential":"`+credB64+`","platform":"ios",`+
		`"display_name":"x","commit":"`+commit+`","created_at":"`+created+`","request_sig":"`+sig+`"`+
		phoneSession.BindingProofJSON("user-1", "ios-new", forged.Key)+forged.DeliveryKeysJSON()+`}`)

	if !strings.Contains(out, "credential_signature_invalid") || oh.Wrote() {
		t.Fatalf("want credential_signature_invalid and no write, got %s", out)
	}
}

func withNameAndPlatform(name, platform string) string {
	body := joinBody(newPhone)
	body = strings.Replace(body, `"display_name":"iPhone 15"`, `"display_name":`+jsonString(name), 1)
	return strings.Replace(body, `"platform":"ios"`, `"platform":`+jsonString(platform), 1)
}

func jsonString(v string) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// The name is shown on the approving device beside the code
// the owner compares. Unbounded, it could push the real text off the screen;
// with a bidi override it could make one name read as another.
func TestJoinRequest_refusesAnUnboundedOrDeceptiveNameAndAnUnknownPlatform(t *testing.T) {
	for name, body := range map[string]string{
		"65 characters":       withNameAndPlatform(strings.Repeat("é", 65), "ios"),
		"a line break":        withNameAndPlatform("iPhone\nApprove me", "ios"),
		"a bidi override":     withNameAndPlatform("iPhone \u202eenohP", "ios"),
		"a bidi isolate":      withNameAndPlatform("iPhone \u2067x", "ios"),
		"a line separator":    withNameAndPlatform("iPhone\u2028x", "ios"),
		"a C1 control":        withNameAndPlatform("iPhone\u0085x", "ios"),
		"an unknown platform": withNameAndPlatform("iPhone 15", "windows"),
	} {
		script(reads{})
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%s: want VALIDATION_FAILED and no write, got %s", name, out)
		}
	}
	script(reads{})
	if out := oh.RunMain(t, main, withNameAndPlatform(strings.Repeat("é", 64)+"", "android")); !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("64 characters on android is a valid request; got %s", out)
	}
}

// Both quotas are held by the write itself, and the
// quota slot and the alert are spent only by the request that was stored.
func TestJoinRequest_theQuotasAreConditionsOfTheWriteAndTheSlotAndEventFollowIt(t *testing.T) {
	script(reads{})
	oh.RunMain(t, main, joinBody(newPhone))

	ops := oh.CommitWith(t, "INTO device_join_requests", "INTO device_join_request_log", "INTO events")
	for _, op := range ops {
		switch {
		case strings.Contains(op.SQL, "INTO device_join_requests"):
			for _, cond := range []string{"NOT EXISTS (SELECT 1 FROM device_join_requests", "FROM device_join_request_log", ") < ?"} {
				if !strings.Contains(op.SQL, cond) {
					t.Fatalf("the request is stored without %q in its condition: %s", cond, op.SQL)
				}
			}
		case strings.Contains(op.SQL, "INTO device_join_request_log"), strings.Contains(op.SQL, "INTO events"),
			strings.Contains(op.SQL, "UPDATE event_seq"):
			if !strings.Contains(op.SQL, "request_sig = ? AND expires_at_ms = ?") {
				t.Fatalf("not conditional on THIS request being stored: %s", op.SQL)
			}
		}
	}
}

func TestJoinRequest_aRequestTheWriteRefusesIsAnsweredWithWhatMovedAndAlertsNoOne(t *testing.T) {
	for name, c := range map[string]struct {
		after  reads
		code   string
		reason string
	}{
		"another device asked first": {reads{others: []interface{}{map[string]interface{}{"device_id": "android-other"}}}, "CONFLICT", "join_pending"},
		"the day's quota ran out":    {reads{recent: 3}, "RATE_LIMITED", "join_quota"},
	} {
		script(reads{})
		oh.Host.TxResults = []string{oh.TxAutoLost}
		// The re-read after the refused write sees what moved.
		oh.Host.BatchResults = append(oh.Host.BatchResults, batchFor(c.after))

		out := oh.RunMain(t, main, joinBody(newPhone))

		if !strings.Contains(out, `"`+c.code+`"`) || !strings.Contains(out, c.reason) {
			t.Fatalf("%s: want %s %s, got %s", name, c.code, c.reason, out)
		}
		if len(oh.Host.Pushes) != 0 || len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: a request that was not stored alerts no one", name)
		}
	}
}

// The event identifies THIS instance of the request
// — a device that re-asks under the same id after expiry is a new request,
// and the approver keys its row on created_at and commit.
func TestJoinRequest_theEventCarriesTheInstancesCreatedAtAndCommit(t *testing.T) {
	script(reads{})
	oh.RunMain(t, main, joinBody(newPhone))
	ops := oh.CommitWith(t, "INTO events")
	got := oh.ArgsOf(ops, "INTO events")
	for _, want := range []string{`"created_at":"` + created + `"`, `"commit":"` + commit + `"`} {
		if !strings.Contains(got, want) {
			t.Fatalf("want %s in the event; got %s", want, got)
		}
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO device_join_requests") && !strings.Contains(op.SQL, "nonce_a = NULL, nonce_d = NULL") {
			t.Fatalf("a re-ask must not inherit a challenge: %s", op.SQL)
		}
	}
}

// A join request under a device id another account holds
// live is refused by name — device ids are one namespace across accounts.
func TestJoinRequest_aDeviceIDAnotherAccountHoldsIsRefused(t *testing.T) {
	script(reads{})
	oh.Host.QueryResults[1] = `{"rows":[{"device_id":"` + newPhone.DeviceID + `"}]}`

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: dropping the check stores the request.
	if !strings.Contains(out, oh.ReasonDeviceIDTaken) || oh.Wrote() {
		t.Fatalf("want %s and no write, got %s", oh.ReasonDeviceIDTaken, out)
	}
}

// The alphabet every roster parser holds: an id
// no link could name never enters the request table or the account's alert.
func TestJoinRequest_aDeviceIDOutsideTheAlphabetIsRefused(t *testing.T) {
	script(reads{})
	body := strings.Replace(joinBody(newPhone), `"device_id":"`+newPhone.DeviceID+`"`, `"device_id":"ios phone"`, 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: dropping the check lets it through to the credential checks.
	if !strings.Contains(out, "device_id is not a device id") || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED on the id, got %s", out)
	}
}

// The request names the gateway session it was made through, from the
// gateway's own word, so the approval can admit exactly that session. The pending flag is what the gateway said, nothing the request
// states.
func TestJoinRequest_recordsTheGatewaySessionItWasMadeThrough(t *testing.T) {
	script(reads{})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("want a pending request, got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_join_requests")
	for _, op := range ops {
		if !strings.Contains(op.SQL, "INTO device_join_requests") {
			continue
		}
		for _, want := range []string{"session_subject", "session_device_id", "session_device_pending"} {
			if !strings.Contains(op.SQL, want) {
				t.Fatalf("the insert must write %s; got %s", want, op.SQL)
			}
		}
		if !strings.Contains(op.SQL, "session_subject = excluded.session_subject") {
			t.Fatalf("a re-ask after expiry records ITS session, not the old one's; got %s", op.SQL)
		}
	}
	// The args print as `subject device pending`: wallet-1 did-test 1.
	if args := oh.ArgsOf(ops, "INTO device_join_requests"); !strings.Contains(args, "wallet-1 "+phoneSession.Did+" 1") {
		t.Fatalf("the insert carries the gateway's subject, device and pending flag; got %s", args)
	}
	// MUTATION: the binding proof not stored — the approval has nothing to
	// write as the device's binding, and a device approved and removed
	// before its first bind stays an active device at the gateway that no
	// device of the account can prove, and so end (migration 0163).
	proof := phoneSession.Proof(alice.UserID, "ios-new", newPhone.Key)
	if args := oh.ArgsOf(ops, "INTO device_join_requests"); !strings.Contains(args,
		"1 "+proof.BindingSig+" "+proof.SessionKeySig+" "+proof.SessionKeyJwk) {
		t.Fatalf("the insert carries the session's binding proof; got %s", args)
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO device_join_requests") &&
			!strings.Contains(op.SQL, "session_key_sig = excluded.session_key_sig") {
			t.Fatalf("a re-ask after expiry records ITS proof; got %s", op.SQL)
		}
	}
}

// THE HIJACK: the request's signature does not cover the
// session, so a seed holder who got the request's bytes re-sends them from its
// own session once the original ran out — and the approval, admitting the
// session on record, would make THAT session an active device of the account.
// The binding proof names the phone's session; the thief's is another.
func TestJoinRequest_theRequestsBytesResentFromAnotherSession_areRefused(t *testing.T) {
	script(reads{})
	oh.Host.CallerDeviceID = thiefSession.Did

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: the proof not checked against the CALLER's session — the
	// thief's session recorded under the phone's request.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "binding_signature_invalid") || oh.Wrote() {
		t.Fatalf("want AUTH_FORBIDDEN binding_signature_invalid and no write, got %s", out)
	}
	// And a proof made over the thief's own session with the thief's key, the
	// device's signature lifted from the phone's request: the phone's I_dev
	// never signed the thief's session.
	script(reads{})
	oh.Host.CallerDeviceID = thiefSession.Did
	body := strings.Replace(joinBody(newPhone),
		`"session_key_sig":"`+phoneSession.Proof(alice.UserID, "ios-new", newPhone.Key).SessionKeySig,
		`"session_key_sig":"`+thiefSession.SignRaw(oh.DeviceSessionMessage(alice.UserID, "ios-new", thiefSession.Did)), 1)
	if out := oh.RunMain(t, main, body); !strings.Contains(out, "AUTH_FORBIDDEN") || oh.Wrote() {
		t.Fatalf("want AUTH_FORBIDDEN and no write, got %s", out)
	}
}

// The session's own key must sign: the device's I_dev alone signs any did.
func TestJoinRequest_aProofWithoutTheSessionsOwnKeyIsRefused(t *testing.T) {
	script(reads{})
	body := strings.Replace(joinBody(newPhone),
		`"session_key_sig":"`+phoneSession.Proof(alice.UserID, "ios-new", newPhone.Key).SessionKeySig,
		`"session_key_sig":"`+thiefSession.SignRaw(oh.DeviceSessionMessage(alice.UserID, "ios-new", phoneSession.Did)), 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: only binding_sig checked — any key "proves" the session.
	if !strings.Contains(out, "session_key_signature_invalid") || oh.Wrote() {
		t.Fatalf("want session_key_signature_invalid and no write, got %s", out)
	}
}

// A device the gateway already admits (a reinstall over a hardware key it
// kept, a namespace not on the policy yet) has nothing to approve later.
func TestJoinRequest_anAdmittedSessionIsRecordedAsNotPending(t *testing.T) {
	script(reads{})
	oh.Host.CallerDeviceState = oh.SessionDeviceActive

	oh.RunMain(t, main, joinBody(newPhone))

	args := oh.ArgsOf(oh.CommitWith(t, "INTO device_join_requests"), "INTO device_join_requests")
	if !strings.Contains(args, "wallet-1 "+phoneSession.Did+" 0") {
		t.Fatalf("an admitted session must be recorded with pending 0; got %s", args)
	}
}

// A session bound to no device is no device's: it cannot ask to be admitted.
func TestJoinRequest_aSessionBoundToNoDeviceIsRefused(t *testing.T) {
	script(reads{})
	oh.Host.CallerDeviceID = ""

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, "DEVICE_SESSION_REQUIRED") || oh.Wrote() {
		t.Fatalf("want DEVICE_SESSION_REQUIRED and no write, got %s", out)
	}
}

// The signature of a request does not cover the session, so the same request
// from ANOTHER session is not our retry: it cannot move the admission.
func TestJoinRequest_theSameRequestFromAnotherSessionIsNotOurRetry(t *testing.T) {
	expires := time.Now().UnixMilli() + 300000
	script(reads{own: []interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": commit,
		"request_sig": "other", "platform": "ios", "display_name": "iPhone 15",
		"status": "pending", "created_at": created, "expires_at_ms": expires,
		"session_subject": "wallet-1", "session_device_id": "did-someone-else", "session_device_pending": 1,
	}}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, "join_pending") || oh.Wrote() || len(oh.Host.Pushes) > 0 {
		t.Fatalf("want join_pending and no write, got %s", out)
	}
}

// The account's only device was Forgotten (it revoked itself), and the seed was added again on a new phone. The head lists no
// device, so nobody can approve a request: the answer says so, and nothing is
// stored, no quota slot spent, no device told and nobody alerted.
func TestJoinRequest_whenTheHeadListsNoDevice_noApproverAndNothingIsSpent(t *testing.T) {
	forgotten := oh.BuildNext(alice, genesis, oh.NextLink{Remove: []string{oldPhone.DeviceID}, By: &oldPhone})
	script(reads{chain: []oh.RosterLink{genesis, forgotten}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: dropping the check stores a request nobody can answer.
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, "no_approver") ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want NOT_FOUND no_approver, not retryable; got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) > 0 || len(oh.Host.Publishes) > 0 {
		t.Fatal("a request no device can approve is neither stored, logged, announced nor alerted")
	}
}

// The answer is about the account, not about the day's slots or another
// phone's request: those would send the phone to wait for an approval that
// cannot come.
func TestJoinRequest_noApproverComesBeforeTheQuotaAndAnotherPendingRequest(t *testing.T) {
	forgotten := oh.BuildNext(alice, genesis, oh.NextLink{Remove: []string{oldPhone.DeviceID}, By: &oldPhone})
	for name, r := range map[string]reads{
		"the day's quota spent": {recent: 3, chain: []oh.RosterLink{genesis, forgotten}},
		"another request open": {
			others: []interface{}{map[string]interface{}{"device_id": "android-other"}},
			chain:  []oh.RosterLink{genesis, forgotten},
		},
	} {
		script(r)
		out := oh.RunMain(t, main, joinBody(newPhone))
		// MUTATION: the check after the quota and pending answers.
		if !strings.Contains(out, "no_approver") || oh.Wrote() {
			t.Fatalf("%s: want no_approver and no write, got %s", name, out)
		}
	}
}

// A removed id and a denied one keep their final answers: no_approver is not
// a way around either.
func TestJoinRequest_aRevokedOrDeniedDeviceKeepsItsAnswerWhenNoDeviceIsLeft(t *testing.T) {
	forgotten := oh.BuildNext(alice, genesis, oh.NextLink{Remove: []string{oldPhone.DeviceID}, By: &oldPhone})
	script(reads{chain: []oh.RosterLink{genesis, forgotten}, own: []interface{}{map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": commit,
		"status": "denied", "created_at": created, "expires_at_ms": 1,
	}}})
	if out := oh.RunMain(t, main, joinBody(newPhone)); !strings.Contains(out, `"DEVICE_DENIED"`) {
		t.Fatalf("a denied device stays denied; got %s", out)
	}
	script(reads{chain: []oh.RosterLink{genesis, forgotten}, revoked: true})
	// MUTATION: the check before the revoked one answers no_approver to a
	// removed id, which then starts a recovery under an id that can never be listed.
	if out := oh.RunMain(t, main, joinBody(newPhone)); !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("a removed id stays removed; got %s", out)
	}
}

// A device the head lists still counts when its credential has lapsed: it may
// renew and then approve, so the request waits for it as for any other.
func TestJoinRequest_aListedButLapsedDeviceStillCountsAsAnApprover(t *testing.T) {
	lapsed := oh.NewFakeDevice(alice, "ios-old", 0x21)
	lapsed.Credential.ExpiresAt = "2026-01-01T00:00:00.000Z"
	script(reads{chain: []oh.RosterLink{oh.BuildGenesis(alice, lapsed)}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: counting only devices valid now answers no_approver here.
	if !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("want a pending request, got %s", out)
	}
	oh.CommitWith(t, "INTO device_join_requests", "INTO device_join_request_log", "INTO events")
}

func withdrawnRow() map[string]interface{} {
	return map[string]interface{}{
		"device_id": "ios-new", "credential": newPhone.WireCredential(alice), "commit_value": commit,
		"request_sig": "other", "platform": "ios", "display_name": "iPhone 15",
		"status": "withdrawn", "created_at": created, "expires_at_ms": time.Now().UnixMilli() + 300000,
		"session_subject": "wallet-1", "session_device_id": phoneSession.Did, "session_device_pending": 1,
	}
}

// A request withdrawn by a recovery is as closed as an expired one,
// whatever its window says: asked again under the same id it is replaced — the
// write names it, or it would be refused for ever as "state moved".
func TestJoinRequest_aWithdrawnRequestIsReplacedLikeAnExpiredOne(t *testing.T) {
	script(reads{own: []interface{}{withdrawnRow()}})

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: the replace left at 'expired' — the re-ask loses its write
	// and answers join_state_moved on every try.
	if !strings.Contains(out, `"status":"pending"`) || strings.Contains(out, "deduped") {
		t.Fatalf("a re-ask over a withdrawn request is a new request; got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_join_requests", "INTO device_join_request_log", "INTO events")
	if sql := oh.SQLOf(ops, "INTO device_join_requests"); !strings.Contains(sql, "status IN ('expired', 'withdrawn')") {
		t.Fatalf("the write must replace a withdrawn row: %s", sql)
	}
}

// A withdrawn request was a real request: the day's quota still counts it, and
// a withdrawn row is not "another device's open request".
func TestJoinRequest_aWithdrawnRequestStillCountsAgainstTheDay(t *testing.T) {
	script(reads{own: []interface{}{withdrawnRow()}, recent: 3})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, "join_quota") || oh.Wrote() {
		t.Fatalf("want join_quota and no write, got %s", out)
	}
}

// One phone has one way in. While the account holds an open recovery
// for THIS device id, the join request is refused, not retryable, and nothing
// is stored, spent or announced — whatever else the state says.
func TestJoinRequest_whileThisDevicesRecoveryIsOpenItIsRecoveryPendingAndNothingMoves(t *testing.T) {
	script(reads{recovering: true})

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: the guard dropped — the phone's request reopens the second way
	// in the recovery closed.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_pending") ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want a non-retryable CONFLICT recovery_pending, got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatal("a refused request is not stored, logged, announced or alerted")
	}
}

func TestJoinRequest_theRecoveryAnswerComesAfterTheFinalOnesAndBeforeTheRest(t *testing.T) {
	forgotten := oh.BuildNext(alice, genesis, oh.NextLink{Remove: []string{oldPhone.DeviceID}, By: &oldPhone})
	cases := map[string]struct {
		r    reads
		want string
	}{
		"a removed device stays removed":      {reads{recovering: true, revoked: true}, "DEVICE_REVOKED"},
		"a denied device stays denied":        {reads{recovering: true, own: []interface{}{map[string]interface{}{"device_id": "ios-new", "status": "denied", "created_at": created, "expires_at_ms": 1}}}, "DEVICE_DENIED"},
		"before no_approver":                  {reads{recovering: true, chain: []oh.RosterLink{genesis, forgotten}}, "recovery_pending"},
		"before the day's quota":              {reads{recovering: true, recent: 3}, "recovery_pending"},
		"before another device's request":     {reads{recovering: true, others: []interface{}{map[string]interface{}{"device_id": "android-other"}}}, "recovery_pending"},
		"before a withdrawn request's re-ask": {reads{recovering: true, own: []interface{}{withdrawnRow()}}, "recovery_pending"},
	}
	for name, c := range cases {
		script(c.r)
		out := oh.RunMain(t, main, joinBody(newPhone))
		if !strings.Contains(out, c.want) || oh.Wrote() {
			t.Fatalf("%s: want %s and no write, got %s", name, c.want, out)
		}
	}
}

// The write itself holds it: a recovery that began between the read and the
// write refuses the INSERT, and the re-read names it.
func TestJoinRequest_theWriteRefusesWhileThisDevicesRecoveryIsOpen(t *testing.T) {
	script(reads{})
	oh.Host.TxResults = []string{oh.TxAutoLost}
	oh.Host.BatchResults = append(oh.Host.BatchResults, batchFor(reads{recovering: true}))

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, "recovery_pending") || len(oh.Host.Pushes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("want recovery_pending, no alert, no wake; got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_join_requests")
	sql := oh.SQLOf(ops, "INTO device_join_requests")
	// MUTATION: the NOT EXISTS dropped from the write — only the read holds it.
	if !strings.Contains(sql, "NOT EXISTS (SELECT 1 FROM pending_recoveries") ||
		!strings.Contains(sql, "cancelled_at_ms IS NULL AND completed_at_ms IS NULL") {
		t.Fatalf("the write must hold the guard: %s", sql)
	}
	if args := oh.ArgsOf(ops, "INTO device_join_requests"); !strings.Contains(args, " user-1 ios-new ") {
		t.Fatalf("the guard names the caller and THIS device; got %s", args)
	}
}

// A cancelled or completed recovery is no recovery to wait on: the read holds
// only an open one.
func TestJoinRequest_theRecoveryReadHoldsOnlyAnOpenRecoveryOfThisDevice(t *testing.T) {
	script(reads{})
	oh.RunMain(t, main, joinBody(newPhone))
	ops := oh.CommitWith(t, "SELECT account_public_key", "FROM pending_recoveries")
	sql := oh.SQLOf(ops, "FROM pending_recoveries")
	if !strings.Contains(sql, "user_id = ? AND device_id = ?") ||
		!strings.Contains(sql, "cancelled_at_ms IS NULL AND completed_at_ms IS NULL") {
		t.Fatalf("the state load reads this device's OPEN recovery, and only that: %s", sql)
	}
}

// THE DEVICE LIMIT (at most 5): a new phone is told BEFORE it waits.
// When the head already lists oh.WireMaxDevicesPerAccount ACTIVE devices no
// approval could add this one, and a request left open would sit until it
// expired. A revoked device is not in the head's `devices`: it frees its slot.
func fleetReads(active int, freeingOne bool) reads {
	links, devices := oh.FleetChain(alice, active)
	if freeingOne {
		links = append(links, oh.BuildNext(alice, links[len(links)-1],
			oh.NextLink{Remove: []string{devices[active-1].DeviceID}, By: &devices[0]}))
	}
	return reads{chain: links}
}

func TestJoinRequest_theDeviceThatWouldFillTheAccountMayAsk(t *testing.T) {
	script(fleetReads(oh.WireMaxDevicesPerAccount-1, false))

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("the device that would fill the account may ask: %s", out)
	}
}

func TestJoinRequest_oneDevicePastTheLimitIsToldUpFrontAndNothingIsStored(t *testing.T) {
	script(fleetReads(oh.WireMaxDevicesPerAccount, false))

	out := oh.RunMain(t, main, joinBody(newPhone))

	// MUTATION: no check up front — the phone waits for an approval that can
	// only be refused.
	if !strings.Contains(out, `"DEVICE_LIMIT"`) || !strings.Contains(out, fmt.Sprintf(`"limit":%d`, oh.WireMaxDevicesPerAccount)) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want a final DEVICE_LIMIT carrying the limit, got %s", out)
	}
	if oh.Wrote() || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing stored, nobody alerted; wrote %v", oh.Host.TxOps)
	}
}

func TestJoinRequest_aRevokedDeviceFreesASlot(t *testing.T) {
	script(fleetReads(oh.WireMaxDevicesPerAccount, true))

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("a full roster with one revoked takes a new device: %s", out)
	}
}

// THE REQUEST CARRIES ITS DELIVERY KEYS (migration 0204): held to the
// credential's commitment and stored with the request, for device-approve to
// write onto the credential row it registers.
func TestJoinRequest_storesTheDeliveryKeysTheCredentialCommitsTo(t *testing.T) {
	script(reads{})

	out := oh.RunMain(t, main, joinBody(newPhone))

	if !strings.Contains(out, `"status":"pending"`) {
		t.Fatalf("want a pending request, got %s", out)
	}
	ops := oh.CommitWith(t, "INTO device_join_requests")
	got := oh.ArgsOf(ops, "INTO device_join_requests")
	// MUTATION: the keys not stored — the approval has nothing to register, and
	// the approved device is served with no delivery key: no session to it.
	if !strings.Contains(got, oh.B64(newPhone.DeliveryX25519Pub)) || !strings.Contains(got, oh.B64(newPhone.DeliveryMlkemPub)) {
		t.Fatalf("the request stores its delivery keys; got %s", got)
	}
	// MUTATION: a re-ask over an expired row keeps the old row's keys.
	if sql := oh.SQLOf(ops, "INTO device_join_requests"); !strings.Contains(sql, "delivery_x25519_pub = excluded.delivery_x25519_pub") ||
		!strings.Contains(sql, "delivery_mlkem_pub = excluded.delivery_mlkem_pub") {
		t.Fatalf("a replaced row takes the new request's keys: %s", sql)
	}
	// MUTATION: another device's expired request keeps the keys it held.
	if sql := oh.SQLOf(ops, "SET status = 'expired'"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("an expired request lets go of its keys: %s", sql)
	}
}

func TestJoinRequest_withoutDeliveryKeysIsRefusedByNameAndNothingIsStored(t *testing.T) {
	script(reads{})
	body := strings.Replace(joinBody(newPhone), newPhone.DeliveryKeysJSON(), "", 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: the check removed — a request is stored that no approval could
	// register with a delivery key.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMissing) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_missing and no write, got %s", out)
	}
	if len(oh.Host.Pushes) != 0 {
		t.Fatal("a refused request alerts no one")
	}
}

func TestJoinRequest_deliveryKeysTheCredentialDoesNotCommitToAreRefusedByName(t *testing.T) {
	other := oh.NewFakeDevice(alice, "android-other", 0x44)
	script(reads{})
	body := strings.Replace(joinBody(newPhone), newPhone.DeliveryKeysJSON(), other.DeliveryKeysJSON(), 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: keys stored unchecked — the approved device is served keys its
	// credential does not commit to, and every sender refuses its bundle.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMismatch) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_mismatch and no write, got %s", out)
	}
}

// The commit is the executed one: tests/specs/admission-delivery-keys-sql.test.ts
// runs these statements against a real SQLite, then the approval's.
func TestJoinRequest_vectors(t *testing.T) {
	script(reads{})
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.RunMain(t, main, joinBody(newPhone))
	oh.CommitVector(t, filepath.Join("..", "..", "tests", "vectors", "device-join-request-ops.json"),
		"WRITE_DEVICE_JOIN_REQUEST_VECTORS", "join-request", "INTO device_join_requests")
}
