//go:build !wasip1

// A recovery is held, not stored, and adds exactly the recovering device.
package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice    = oh.NewFakeAccount("user-1", 0x11)
	phone    = oh.NewFakeDevice(alice, "ios-phone", 0x21)
	newPhone = oh.NewFakeDevice(alice, "ios-new", 0x23)
	thief    = oh.NewFakeDevice(alice, "android-thief", 0x66)
	g        = oh.BuildGenesis(alice, phone)
	// The recovering phone's hardware key, and a seed holder's on another phone.
	phoneSession = oh.NewFakeSessionKey(0x61)
	thiefSession = oh.NewFakeSessionKey(0x62)
)

func start(link oh.RosterLink) string {
	return `{` + oh.Wire(link).RequestFields() + `,"credential":"` + newPhone.WireCredential(alice) + `"` +
		phoneSession.BindingProofJSON(alice.UserID, newPhone.DeviceID, newPhone.Key) + newPhone.DeliveryKeysJSON() + `}`
}

func script(pending []interface{}) {
	oh.ResetHost()
	// The account's standing devices the security alert goes to.
	oh.ScriptDevices("apns", "ntfy", "fcm")
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	// The recovering phone's session is held pending by the gateway: an account whose devices are all gone counts its next as new.
	oh.Host.CallerDeviceState = oh.SessionDevicePending
	oh.Host.CallerDeviceID = phoneSession.Did
	// The caller, then no other account holding the device id.
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `{"rows":[]}`}
	oh.Host.BatchResults = []string{oh.HeadBatch(alice.AccountPublicKey(), g), oh.BatchOf(pending)}
	oh.Host.ExecuteResults = []string{`{"rows_affected":1}`}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestStart_holdsTheRecoveryForADayAndAlerts(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"execute_after_ms"`) || !strings.Contains(out, `"pending_hash"`) {
		t.Fatalf("start refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO pending_recoveries", "INTO events")
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "INTO device_rosters") {
		t.Fatal("a recovery is held, never stored, at start")
	}
	for _, op := range ops {
		// recovery.started is conditional on THIS recovery being held; the
		// withdrawal's event on the request being withdrawn.
		if strings.Contains(op.SQL, "INTO events") && strings.Contains(fmt.Sprint(op.Args), "recovery.started") &&
			!strings.Contains(op.SQL, "FROM pending_recoveries") {
			t.Fatalf("the event must be conditional on THIS recovery being held: %s", op.SQL)
		}
	}
	if len(oh.Host.Pushes) == 0 {
		t.Fatal("every device is alerted")
	}
	oh.AssertPushesContentFree(t) // the alert is the content-free security_alert wake
}

// With no device listed there is nobody to cancel, so the
// recovery is due the moment it starts; with one listed it is held for the day.
func scriptHead(head oh.RosterLink) {
	script([]interface{}{})
	oh.Host.BatchResults[0] = oh.HeadBatch(alice.AccountPublicKey(), g, head)
}

// The account's only device removed itself: the head lists nobody.
func emptyHead() oh.RosterLink {
	return oh.BuildNext(alice, g, oh.NextLink{Remove: []string{"ios-phone"}, By: &phone})
}

func executeAfterOf(t *testing.T, out string) int64 {
	t.Helper()
	var ack struct {
		Result struct {
			ExecuteAfterMs int64 `json:"execute_after_ms"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &ack); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	return ack.Result.ExecuteAfterMs
}

func TestStart_aHeadThatListsNoDeviceIsDueAtOnce(t *testing.T) {
	empty := emptyHead()
	if len(empty.Devices) != 0 {
		t.Fatalf("the fixture must list no device, lists %d", len(empty.Devices))
	}
	link := oh.BuildNext(alice, empty, oh.NextLink{Add: []oh.FakeDevice{newPhone}})
	scriptHead(empty)

	out := oh.RunMain(t, main, start(link))

	// MUTATION: the condition dropped (always now + 24h), inverted, or tested
	// on the request instead of the stored head.
	if got := executeAfterOf(t, out); got != oh.FakeNowMs() {
		t.Fatalf("a recovery with no device to cancel it is due now (%d), got %d: %s", oh.FakeNowMs(), got, out)
	}
	ops := oh.CommitWith(t, "INTO pending_recoveries", "INTO events")
	// The row and the event carry the same, real deadline.
	// (The host decodes numbers as float64.)
	nowArg := fmt.Sprint(float64(oh.FakeNowMs()))
	if got := oh.ArgsOf(ops, "INTO pending_recoveries"); !strings.Contains(got, nowArg+" "+nowArg+" wallet-1") {
		t.Fatalf("requested_at and execute_after are both now: %s", got)
	}
	if got := oh.ArgsOf(ops, "INTO events"); !strings.Contains(got, fmt.Sprint(oh.FakeNowMs())) && !strings.Contains(got, nowArg) {
		t.Fatalf("the event names the real execute_after_ms: %s", got)
	}
	if len(oh.Host.Pushes) == 0 {
		t.Fatal("the alert still goes out")
	}
	oh.AssertPushesContentFree(t) // the alert is the content-free security_alert wake
}

func TestStart_aHeadThatListsADeviceHoldsTheRecoveryForADay(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if got, want := executeAfterOf(t, out), oh.FakeNowMs()+oh.RecoveryDelayMs; got != want {
		t.Fatalf("a device can still cancel: want now + 24h (%d), got %d", want, got)
	}
}

func TestStart_addingAnyOtherDeviceIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone, thief}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_must_add_exactly_the_new_device") || oh.Wrote() {
		t.Fatalf("want refusal and no write, got %s", out)
	}
}

func TestStart_aDeviceCosignedLinkIsNotARecovery(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, By: &phone})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_must_be_recovery_authorized") || oh.Wrote() {
		t.Fatalf("want refusal, got %s", out)
	}
}

func TestStart_oneOpenRecoveryAtATime(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{map[string]interface{}{"pending_hash": "other", "device_id": "x", "execute_after_ms": 1}})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_pending") || oh.Wrote() {
		t.Fatalf("want recovery_pending, got %s", out)
	}
}

// A recovery recovery.complete closed as stale is
// over, and a new one replaces it.
func TestStart_replacesARecoveryClosedAsStale(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{map[string]interface{}{
		"pending_hash": "old", "device_id": "ios-new", "execute_after_ms": 1,
		"cancelled_at_ms": 5, "cancelled_by": "stale",
	}})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"pending_hash"`) || strings.Contains(out, `"deduped"`) {
		t.Fatalf("a new recovery must be held, got %s", out)
	}
	oh.CommitWith(t, "INTO pending_recoveries")
}

func TestStart_aWriteThatFindsAnotherOpenRecoveryIsRecoveryPendingAndWakesNoOne(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.TxResults = []string{oh.TxAutoLost}
	// The removal names the stored profile version (0): not what refused it.
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"version":0}]`)

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_pending") || len(oh.Host.Publishes) != 0 || len(oh.Host.Pushes) != 0 {
		t.Fatalf("want recovery_pending, no wake and no alert; got %s", out)
	}
}

// A recovery adding a device id another account holds live
// is refused by name — device ids are one namespace across accounts.
func TestStart_aDeviceIDAnotherAccountHoldsIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.QueryResults[1] = `{"rows":[{"device_id":"` + newPhone.DeviceID + `"}]}`

	out := oh.RunMain(t, main, start(link))

	// MUTATION: dropping the check holds the recovery.
	if !strings.Contains(out, oh.ReasonDeviceIDTaken) || oh.Wrote() {
		t.Fatalf("want %s and no write, got %s", oh.ReasonDeviceIDTaken, out)
	}
}

// The recovery names the gateway session it was started through,
// from the gateway's word, so recovery.complete admits that session and no
// other — whoever calls complete after the 24 hours.
func TestStart_recordsTheGatewaySessionTheRecoveryWasStartedThrough(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	oh.RunMain(t, main, start(link))

	ops := oh.CommitWith(t, "INTO pending_recoveries")
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO pending_recoveries") {
			for _, want := range []string{"session_subject = excluded.session_subject",
				"session_device_id = excluded.session_device_id", "session_device_pending = excluded.session_device_pending"} {
				if !strings.Contains(op.SQL, want) {
					t.Fatalf("a replaced recovery records ITS session; missing %q in %s", want, op.SQL)
				}
			}
		}
	}
	// The args print as `subject device pending`: wallet-1 did-test 1.
	if args := oh.ArgsOf(ops, "INTO pending_recoveries"); !strings.Contains(args, "wallet-1 "+phoneSession.Did+" 1") {
		t.Fatalf("the insert carries the gateway's subject, device and pending flag; got %s", args)
	}
	// Held with the proof that the session is D's, for
	// recovery.complete to write as D's binding.
	// MUTATION: the proof not held — D admitted with no binding on file.
	proof := phoneSession.Proof(alice.UserID, newPhone.DeviceID, newPhone.Key)
	if args := oh.ArgsOf(ops, "INTO pending_recoveries"); !strings.Contains(args,
		"1 "+proof.BindingSig+" "+proof.SessionKeySig+" "+proof.SessionKeyJwk) {
		t.Fatalf("the insert carries the session's binding proof; got %s", args)
	}
}

// The recovery's bytes re-sent from a seed holder's own session: the proof
// names the recovering phone's session, which the thief's key cannot sign.
func TestStart_theRecoveryFromAnotherSessionWithoutItsKeyIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.CallerDeviceID = thiefSession.Did

	out := oh.RunMain(t, main, start(link))

	// MUTATION: no proof checked — recovery.complete would admit the thief's
	// session at the gateway as the account's active device.
	if !strings.Contains(out, "AUTH_FORBIDDEN") || oh.Wrote() {
		t.Fatalf("want AUTH_FORBIDDEN and no write, got %s", out)
	}
}

func TestStart_aSessionBoundToNoDeviceIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.CallerDeviceID = ""

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "DEVICE_SESSION_REQUIRED") || oh.Wrote() {
		t.Fatalf("want DEVICE_SESSION_REQUIRED and no write, got %s", out)
	}
}

func heldRow(link oh.RosterLink, sessionDevice string) map[string]interface{} {
	return map[string]interface{}{
		"pending_hash": oh.B64Encode(oh.RosterLinkHash(link)), "device_id": "ios-new", "execute_after_ms": 1,
		"session_subject": "wallet-1", "session_device_id": sessionDevice, "session_device_pending": 1,
	}
}

func TestStart_ourOwnRetryFromTheSameSessionIsDeduped(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{heldRow(link, phoneSession.Did)})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"deduped":true`) || oh.Wrote() {
		t.Fatalf("want a deduped retry and no write, got %s", out)
	}
}

// The recovery link is the device's secret, but the admission on record must
// not depend on that: the same link from another session is no retry.
func TestStart_theSameRecoveryFromAnotherSessionIsNotOurRetry(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{heldRow(link, "did-someone-else")})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_pending") || strings.Contains(out, `"deduped"`) || oh.Wrote() {
		t.Fatalf("want recovery_pending, got %s", out)
	}
}

// The session's own key must sign: the device's I_dev alone signs any did.
func TestStart_aProofWithoutTheSessionsOwnKeyIsRefused(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	body := strings.Replace(start(link),
		`"session_key_sig":"`+phoneSession.Proof(alice.UserID, newPhone.DeviceID, newPhone.Key).SessionKeySig,
		`"session_key_sig":"`+thiefSession.SignRaw(oh.DeviceSessionMessage(alice.UserID, newPhone.DeviceID, phoneSession.Did)), 1)

	out := oh.RunMain(t, main, body)

	// MUTATION: only the device's signature checked — recovery.complete admits
	// a session no key of it ever claimed.
	if !strings.Contains(out, "session_key_signature_invalid") || oh.Wrote() {
		t.Fatalf("want session_key_signature_invalid and no write, got %s", out)
	}
}

// The phone asked to join, then started a recovery. Two ways in for
// one device: the commit that holds the recovery closes the request, so the
// owner who cancels the recovery is not at once asked to review the same phone.
func TestStart_withdrawsThisDevicesPendingJoinRequestInTheCommitThatHoldsTheRecovery(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"execute_after_ms"`) {
		t.Fatalf("start refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO pending_recoveries", "UPDATE device_join_requests SET status = 'withdrawn'")
	var update string
	var updateAt, insertAt int
	for i, op := range ops {
		switch {
		case strings.Contains(op.SQL, "UPDATE device_join_requests"):
			update, updateAt = op.SQL, i
		case strings.Contains(op.SQL, "INTO pending_recoveries"):
			insertAt = i
		}
	}
	if updateAt < insertAt {
		t.Fatal("the request is withdrawn after the recovery is written, never before")
	}
	// MUTATION: no guard on the recovery being held — a recovery the write
	// refused would still close the phone's only way in.
	if !strings.Contains(update, "status = 'pending'") || !strings.Contains(update, "FROM pending_recoveries") ||
		!strings.Contains(update, "cancelled_at_ms IS NULL AND completed_at_ms IS NULL") {
		t.Fatalf("only a pending request, only while THIS recovery is held: %s", update)
	}
	// MUTATION: matched by user alone — every device's request closed, or the
	// request of the device that did not start the recovery.
	if !strings.Contains(update, "user_id = ? AND device_id = ?") {
		t.Fatalf("only the recovering device's own request: %s", update)
	}
	args := oh.ArgsOf(ops, "UPDATE device_join_requests")
	if !strings.Contains(args, " user-1 "+newPhone.DeviceID+" user-1 ") {
		t.Fatalf("the update names the caller and the RECOVERING device (D), then the held recovery; got %s", args)
	}
	if strings.Contains(args, phone.DeviceID) || strings.Contains(args, thief.DeviceID) {
		t.Fatalf("no other device is named; got %s", args)
	}
	// The gateway session is left alone (not even a call): recovery.complete
	// admits it.
	if len(oh.Host.Invokes) != 0 {
		t.Fatalf("no function is invoked here; got %v", oh.Host.Invokes)
	}
}

func TestStart_theWithdrawalIsAnnouncedOnlyIfTheRowSaysSo(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	oh.RunMain(t, main, start(link))

	ops := oh.CommitWith(t, "UPDATE device_join_requests SET status = 'withdrawn'", "INTO events")
	var withdrawnEvent *oh.TxOp
	for i, op := range ops {
		if strings.Contains(op.SQL, "INTO events") && strings.Contains(oh.ArgsOf(ops[i:i+1], "INTO events"), "device.join_answered") {
			withdrawnEvent = &ops[i]
		}
	}
	if withdrawnEvent == nil {
		t.Fatal("no device.join_answered event in the commit")
	}
	// MUTATION: unconditional — an event for a request nothing withdrew.
	if !strings.Contains(withdrawnEvent.SQL, "FROM device_join_requests") ||
		!strings.Contains(withdrawnEvent.SQL, "status = 'withdrawn' AND answered_at = ?") {
		t.Fatalf("the event is written only if this commit left the request withdrawn: %s", withdrawnEvent.SQL)
	}
	got := oh.ArgsOf([]oh.TxOp{*withdrawnEvent}, "INTO events")
	if !strings.Contains(got, `"status":"withdrawn"`) || !strings.Contains(got, `"device_id":"`+newPhone.DeviceID+`"`) {
		t.Fatalf("the event says which device and that it was withdrawn; got %s", got)
	}
	// recovery.started keeps its own guard: the recovery being held.
	for _, op := range ops {
		if strings.Contains(op.SQL, "INTO events") && strings.Contains(fmt.Sprint(op.Args), "recovery.started") &&
			!strings.Contains(op.SQL, "FROM pending_recoveries") {
			t.Fatalf("recovery.started must stay conditional on the recovery being held: %s", op.SQL)
		}
	}
}

// txWithdrawn answers the commit as the host does, one result per statement:
// `withdrew` says whether the request-closing UPDATE changed a row.
func txWithdrawn(withdrew bool) string {
	results := []map[string]interface{}{{"kind": "exec", "rows_affected": 1}}
	affected := 0
	if withdrew {
		affected = 1
	}
	results = append(results, map[string]interface{}{"kind": "exec", "rows_affected": affected})
	for i := 0; i < 2; i++ {
		results = append(results,
			map[string]interface{}{"kind": "exec", "rows_affected": 1},
			map[string]interface{}{"kind": "exec", "rows_affected": 1},
			map[string]interface{}{"kind": "exec", "rows_affected": 1},
			map[string]interface{}{"kind": "query", "rows": []map[string]interface{}{{"next_seq": 9}}},
		)
	}
	out, _ := json.Marshal(map[string]interface{}{"committed": true, "results": results})
	return string(out)
}

// woken renders every wake the run published (a batch of base64 messages),
// decoded, one line each.
func woken() string {
	var out []string
	for _, p := range oh.Host.Publishes {
		var batch []struct {
			Data string `json:"data_base64"`
		}
		if err := json.Unmarshal([]byte(p.Data), &batch); err != nil {
			out = append(out, p.Data)
			continue
		}
		for _, m := range batch {
			raw, err := base64.StdEncoding.DecodeString(m.Data)
			if err != nil {
				out = append(out, m.Data)
				continue
			}
			out = append(out, string(raw))
		}
	}
	return strings.Join(out, "\n")
}

func TestStart_wakesTheWithdrawalWithTheOthersWhenARequestWasWithdrawn(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.TxResults = []string{txWithdrawn(true)}

	oh.RunMain(t, main, start(link))

	got := woken()
	if !strings.Contains(got, "recovery.started") || !strings.Contains(got, "device.join_answered") {
		t.Fatalf("both events are woken; got %s", got)
	}
	// Seqs 8 and 9: the topic stood at 9 after both.
	if !strings.Contains(got, `"seq":8`) || !strings.Contains(got, `"seq":9`) {
		t.Fatalf("the two events are woken at the seqs they landed at; got %s", got)
	}
}

func TestStart_withNoRequestToWithdrawNoWithdrawalIsWoken(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.TxResults = []string{txWithdrawn(false)}

	oh.RunMain(t, main, start(link))

	got := woken()
	// MUTATION: both events always woken — a wake for a seq nothing was written at.
	if !strings.Contains(got, "recovery.started") || strings.Contains(got, "device.join_answered") {
		t.Fatalf("only recovery.started is woken; got %s", got)
	}
	if !strings.Contains(got, `"seq":9`) || strings.Contains(got, `"seq":8`) {
		t.Fatalf("recovery.started is the topic's last event; got %s", got)
	}
}

// A recovery the write lost to another open one withdraws nothing and wakes
// no one: the request stays the phone's way in.
func TestStart_aLostRaceWithdrawsNothingAndWakesNoOne(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.Host.TxResults = []string{oh.TxAutoLost}
	// The removal names the stored profile version (0): not what refused it.
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"version":0}]`)

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, "recovery_pending") || len(oh.Host.Publishes) != 0 || len(oh.Host.Pushes) != 0 {
		t.Fatalf("want recovery_pending, no wake, no alert; got %s", out)
	}
}

// A refusal before the write (here: another recovery is open) leaves the
// request alone: nothing is written at all.
func TestStart_aRefusedStartLeavesTheJoinRequestAlone(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{map[string]interface{}{"pending_hash": "other", "device_id": "x", "execute_after_ms": 1}})

	oh.RunMain(t, main, start(link))

	if oh.Wrote() {
		t.Fatal("a refused start writes nothing, so the request is not withdrawn")
	}
}

// The commit is the executed one: tests/specs/recovery-start-withdraw-sql.test.ts
// runs these statements against a real SQLite.
func TestStart_vectors(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})
	oh.RunMain(t, main, start(link))
	if len(oh.Host.TxOps) == 0 {
		t.Fatal("no commit")
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[len(oh.Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	got, err := json.MarshalIndent([]struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}{{"start", batch.Ops}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "recovery-start-ops.json")
	if os.Getenv("WRITE_RECOVERY_START_VECTORS") == "1" {
		if err := os.WriteFile(path, append(got, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(got)+"\n" {
		t.Fatal("recovery.start's statements changed: run tests/specs/recovery-start-withdraw-sql against the new ones — " +
			"WRITE_RECOVERY_START_VECTORS=1 go test -count=1 -run TestStart_vectors .")
	}
}

// THE DEVICE LIMIT (at most 5): a recovery that would leave the
// account more ACTIVE devices than oh.WireMaxDevicesPerAccount is refused when it
// STARTS — the owner is told before a day's wait, not after it. A recovery that
// REPLACES (it revokes the lost devices in the same link) is judged by what the
// roster lists after it, so a full account recovers by naming what is lost; and
// an account with no device left lists one afterwards.
func scriptFleet(active int, freeingOne bool) (head oh.RosterLink, devices []oh.FakeDevice) {
	stored, devices := oh.FleetChain(alice, active)
	head = stored[len(stored)-1]
	if freeingOne {
		head = oh.BuildNext(alice, head, oh.NextLink{Remove: []string{devices[active-1].DeviceID}, By: &devices[0]})
		stored = append(stored, head)
	}
	script([]interface{}{})
	oh.Host.BatchResults[0] = oh.HeadBatch(alice.AccountPublicKey(), stored...)
	return head, devices
}

func TestStart_theDeviceThatFillsTheAccountIsHeld(t *testing.T) {
	head, _ := scriptFleet(oh.WireMaxDevicesPerAccount-1, false)

	out := oh.RunMain(t, main, start(oh.BuildNext(alice, head, oh.NextLink{Add: []oh.FakeDevice{newPhone}})))

	if !strings.Contains(out, `"execute_after_ms"`) {
		t.Fatalf("the device that fills the account is held for its day: %s", out)
	}
}

func TestStart_oneDevicePastTheLimitIsRefusedUpFrontAsTheDeviceLimit(t *testing.T) {
	head, _ := scriptFleet(oh.WireMaxDevicesPerAccount, false)

	out := oh.RunMain(t, main, start(oh.BuildNext(alice, head, oh.NextLink{Add: []oh.FakeDevice{newPhone}})))

	// MUTATION: no device-limit in the chain rule — a recovery is held for a
	// day that could only end in a roster nothing may extend.
	if !strings.Contains(out, `"DEVICE_LIMIT"`) || !strings.Contains(out, fmt.Sprintf(`"limit":%d`, oh.WireMaxDevicesPerAccount)) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want a final DEVICE_LIMIT carrying the limit, got %s", out)
	}
	if oh.Wrote() {
		t.Fatalf("nothing is held, nobody alerted; wrote %v", oh.Host.TxOps)
	}
}

func TestStart_aFullAccountRecoversByNamingWhatIsLost(t *testing.T) {
	head, devices := scriptFleet(oh.WireMaxDevicesPerAccount, false)
	link := oh.BuildNext(alice, head, oh.NextLink{
		Add: []oh.FakeDevice{newPhone}, Remove: []string{devices[oh.WireMaxDevicesPerAccount-1].DeviceID},
	})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"execute_after_ms"`) {
		t.Fatalf("a recovery that replaces a device keeps the roster at the limit: %s", out)
	}
}

func TestStart_aRevokedDeviceFreesASlot(t *testing.T) {
	head, _ := scriptFleet(oh.WireMaxDevicesPerAccount, true)

	out := oh.RunMain(t, main, start(oh.BuildNext(alice, head, oh.NextLink{Add: []oh.FakeDevice{newPhone}})))

	if !strings.Contains(out, `"execute_after_ms"`) {
		t.Fatalf("a full roster with one revoked takes a new device: %s", out)
	}
}

// THE RECOVERY HOLDS D'S DELIVERY KEYS (migration 0204) until
// recovery.complete registers them with D's credential.
func TestStart_holdsTheDeliveryKeysTheCredentialCommitsTo(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"pending_hash"`) {
		t.Fatalf("start refused: %s", out)
	}
	ops := oh.CommitWith(t, "INTO pending_recoveries")
	got := oh.ArgsOf(ops, "INTO pending_recoveries")
	// MUTATION: the keys not held — the completion registers D with none.
	if !strings.Contains(got, oh.B64(newPhone.DeliveryX25519Pub)) || !strings.Contains(got, oh.B64(newPhone.DeliveryMlkemPub)) {
		t.Fatalf("the recovery holds the delivery keys; got %s", got)
	}
	// MUTATION: a recovery replacing a closed one keeps the old one's keys.
	if sql := oh.SQLOf(ops, "INTO pending_recoveries"); !strings.Contains(sql, "delivery_x25519_pub = excluded.delivery_x25519_pub") ||
		!strings.Contains(sql, "delivery_mlkem_pub = excluded.delivery_mlkem_pub") {
		t.Fatalf("a replaced recovery takes the new keys: %s", sql)
	}
	// MUTATION: the withdrawn join request keeps the keys it held.
	if sql := oh.SQLOf(ops, "SET status = 'withdrawn'"); !strings.Contains(sql, oh.ClearHeldDeliveryKeys) {
		t.Fatalf("the withdrawn request lets go of its keys: %s", sql)
	}
}

func TestStart_withoutDeliveryKeysIsRefusedByNameAndNothingIsHeld(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, strings.Replace(start(link), newPhone.DeliveryKeysJSON(), "", 1))

	// MUTATION: held without them — a day later D is registered with no key.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMissing) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_missing and no write, got %s", out)
	}
}

func TestStart_deliveryKeysTheCredentialDoesNotCommitToAreRefusedByName(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, strings.Replace(start(link), newPhone.DeliveryKeysJSON(), thief.DeliveryKeysJSON(), 1))

	// MUTATION: held unchecked — D registered with keys its credential does
	// not commit to.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, oh.ReasonDeliveryKeysMismatch) || oh.Wrote() {
		t.Fatalf("want VALIDATION_FAILED delivery_keys_mismatch and no write, got %s", out)
	}
}

// A recovery's removals commit to no profile ('unverified'), so the recovery is held
// whatever the stored profile version, and a link that claims a verified profile is refused by the
// chain rule before anything is written.
func TestStart_aRecoveryRemovalCommitsToNoProfile(t *testing.T) {
	link := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"}})
	script([]interface{}{})

	out := oh.RunMain(t, main, start(link))

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the recovery is held; got %s", out)
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "INSERT INTO pending_recoveries") && strings.Contains(tx, "FROM profiles") {
			t.Fatalf("a recovery holds no profile version (it verified none); got %.300s", tx)
		}
	}

	// MUTATION: the chain rule not tying the state to the authorization — R claims a verification
	// the pending device never made, and readers take it as a floor.
	claims := oh.BuildNext(alice, g, oh.NextLink{Add: []oh.FakeDevice{newPhone}, Remove: []string{"ios-phone"},
		Profile: &oh.ProfileAtRemoval{State: oh.ProfileVerified, Epoch: 1, Version: 3, Digest: make([]byte, 32)}})
	script([]interface{}{})
	out = oh.RunMain(t, main, start(claims))
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, "removal-profile-commitment") {
		t.Fatalf("refused by the chain rule; got %s", out)
	}
}
