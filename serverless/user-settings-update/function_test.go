//go:build !wasip1

// user-settings.update makes the account's settings row if it has none, then
// writes the settings a request names and keeps the others; a key outside its
// columns writes nothing. The UPDATE is one statement over every column
// (oh.SparseSet), which the server SQL lint reads from the source; this test holds what its arguments do.
package main

import (
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type op struct {
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args"`
}

func TestSettingsUpdate_writesTheNamedSettingsAndKeepsTheRest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1","is_active":1}]`,
		oh.NoRecord, // its record: never made
	}
	oh.Host.TxResults = []string{oh.TxAuto}
	// Off, so the premium-toggle tier gate is not consulted.
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": "user-1", "nonce": "n-1",
		"changes":    map[string]interface{}{"theme": "DARK", "voice_mask_enabled": 0, "is_admin": 1},
		"updated_at": "2026-10-16T10:00:00.000Z", "base_seq": 3,
	})

	oh.RunMain(t, main, string(raw))

	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("want one commit, got %v", oh.Host.TxOps)
	}
	var batch struct {
		Ops []op `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatalf("transaction payload: %v", err)
	}
	// The row, then the update, in the same commit (which also holds the seq,
	// the event and the record).
	row, upd := -1, -1
	for i, o := range batch.Ops {
		if row < 0 && strings.HasPrefix(o.SQL, "INSERT INTO user_settings (user_id)") {
			row = i
		}
		if upd < 0 && strings.HasPrefix(o.SQL, "UPDATE user_settings SET") {
			upd = i
		}
	}
	if row < 0 || upd < 0 || row > upd {
		t.Fatalf("want the row then the update, got %v", batch.Ops)
	}
	update := batch.Ops[upd]
	if strings.Contains(update.SQL, "is_admin") {
		t.Fatalf("a field outside the columns reached the UPDATE: %s", update.SQL)
	}
	var want []interface{}
	for _, c := range columns {
		switch c {
		case "theme":
			want = append(want, float64(1), "DARK")
		case "voice_mask_enabled":
			want = append(want, float64(1), float64(0))
		default:
			want = append(want, float64(0), nil)
		}
	}
	// The last: the update applies only where its guard held.
	want = append(want, "2026-10-16T10:00:00.000Z", "user-1", oh.RecordKey("user-settings.update", "user-1", "n-1"))
	if !reflect.DeepEqual(update.Args, want) {
		t.Fatalf("args %v, want %v", update.Args, want)
	}
	// The change names two settings, so it is judged on and
	// recorded for each of them, in the columns' order.
	// MUTATION: the decision guard dropped, or its fields not the named ones.
	var ops []oh.TxOp
	for _, o := range batch.Ops {
		ops = append(ops, oh.TxOp{SQL: o.SQL, Args: o.Args})
	}
	if bad := oh.DecidedBy(ops, "user-1", "user/user-1/settings", "settings", "",
		[]string{"voice_mask_enabled", "theme"}, 3); bad != "" {
		t.Fatal(bad)
	}
}

// A commit that fails is answered as one, never as a setting saved.
func TestSettingsUpdate_aFailedCommitIsAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{`{"error":"database is locked"}`}

	ack := oh.RunMain(t, main, toggle("theme", "DARK"))

	if strings.Contains(ack, `"ok":true`) || len(oh.Host.Executes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit answered %s, executes %v, publishes %v", ack, oh.Host.Executes, oh.Host.Publishes)
	}
}

// user-settings.update runs once, however often the outbox sends it: one commit holds the change, its event
// built from the row as it leaves it, and its record; a request found recorded
// — right after auth — is answered as it was without writing again.

const finished = `[{"user_id":"user-1","is_active":1}]`

func toggle(field string, v interface{}) string {
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": "user-1", "nonce": "n-1",
		"changes":    map[string]interface{}{field: v},
		"updated_at": "2026-10-16T10:00:00.000Z", "base_seq": 7,
	})
	return string(raw)
}

// A change that cannot say what its device knew is refused,
// and writes nothing.
func TestSettingsUpdate_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(toggle("theme", "DARK"), `"base_seq":7,`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a change without base_seq is refused and writes nothing, got %s", ack)
	}
}

// Every statement of the change waits on its guard: a stale change writes
// neither the row nor the update.
func TestSettingsUpdate_everyStatementOfTheChangeWaitsOnItsGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, toggle("theme", "DARK"))

	ops := oh.CommitWith(t, "INSERT INTO user_settings", "UPDATE user_settings SET", "INSERT INTO state_decisions")
	for _, f := range []string{"INSERT INTO user_settings", "UPDATE user_settings SET", "INSERT INTO state_decisions"} {
		// MUTATION: the Applied() of one of them removed.
		if !strings.Contains(oh.SQLOf(ops, f), "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%q is written only where the guard held", f)
		}
	}
	if bad := oh.DecidedBy(ops, "user-1", "user/user-1/settings", "settings", "", []string{"theme"}, 7); bad != "" {
		t.Fatal(bad)
	}
}

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestSettingsUpdate_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, toggle("typing_indicators_enabled", 0))

	// MUTATION: the update written apart, before the commit — a failure in
	// between leaves it without its record, and a retry of this toggle writes
	// it again over a later one.
	ops := oh.CommitWith(t, "UPDATE user_settings SET", "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("user-settings.update", "user-1", "n-1")) {
		t.Fatalf("the record is the caller's own key for this change, got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the change is answered with the seq its record holds, got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/settings") {
		t.Fatalf("the commit owes the settings topic its wake; ops were %v", ops)
	}
}

func TestSettingsUpdate_theEventIsTheRowAsTheCommitLeavesIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, toggle("typing_indicators_enabled", 0))

	// MUTATION: the event built from BuildUserSettingsWake after the commit —
	// it carries another commit's row at this one's seq.
	ops := oh.CommitWith(t, "INSERT INTO events")
	sql := oh.SQLOf(ops, "INSERT INTO events")
	if !strings.Contains(sql, settingsJSON("s")) || !strings.Contains(sql, "FROM user_settings s WHERE s.user_id = ?") {
		t.Fatalf("the event's payload is the settings row, built in the commit; got %s", sql)
	}
	// MUTATION: the stamp dropped — a device stores the settings at no seq.
	if !strings.Contains(sql, "'$.server_seq'") {
		t.Fatalf("the event carries the change's own seq as server_seq; got %s", sql)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM user_settings") {
			t.Fatalf("the settings row is never read outside the commit; queries %v", oh.Host.Queries)
		}
	}
}

func TestSettingsUpdate_aRequestMadeAlreadyIsAnsweredAsItWasEvenAfterTheTierLapsed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// Voice mask was turned on while the account was paid; it has lapsed since.
	// No tier read is scripted: one would find nothing and answer TIER_GATE.
	body := toggle("voice_mask_enabled", 1)
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"server_seq":4}}`), oh.NothingOwed}

	ack := oh.RunMain(t, main, body)

	// MUTATION: BeginWrite moved below the tier gate — the lapsed account's
	// retry of a change that was made is refused TIER_GATE.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was, got %s", ack)
	}
}

func TestSettingsUpdate_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, toggle("theme", "LIGHT")), true, 4, `{"result":{"server_seq":4}}`)}

	ack := oh.RunMain(t, main, toggle("theme", "DARK"))

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded) — DARK under LIGHT's nonce is answered as
	// done, and never written.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestSettingsUpdate_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, toggle("typing_indicators_enabled", 0))

	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestSettingsUpdate_withoutANonceIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(toggle("theme", "DARK"), `"nonce":"n-1",`, "", 1))

	// MUTATION: an empty nonce defaulted (to the user id) — every change sent
	// without one shares a record, and the second is answered as the first's
	// success, never written.
	if !strings.Contains(ack, "request_key_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused before anything is written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

// Every gate the change had still refuses, and writes nothing.
func TestSettingsUpdate_gatesStillRefuse(t *testing.T) {
	cases := []struct {
		name, body, code string
		queries          []string
	}{
		// MUTATION: the user_id == caller check removed.
		{"another's settings", strings.Replace(toggle("theme", "DARK"), `"user_id":"user-1"`, `"user_id":"user-2"`, 1),
			"AUTH_FORBIDDEN", []string{finished}},
		// MUTATION: the no-allowed-field check removed — a request naming only
		// unknown keys commits an event for a change that changed nothing.
		{"no allowed field", toggle("is_admin", 1), "VALIDATION_FAILED", []string{finished, oh.NoRecord}},
		// MUTATION: the tier gate removed — a FREE account turns voice mask on.
		{"premium on FREE", toggle("voice_mask_enabled", 1), "TIER_GATE", []string{finished, oh.NoRecord, freeUser, `{"rows":[]}`}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			oh.ResetHost()
			oh.Host.CallerJWT = "wallet-1"
			oh.Host.QueryResults = c.queries
			oh.Host.TxResults = []string{oh.TxAuto}

			ack := oh.RunMain(t, main, c.body)

			if !strings.Contains(ack, `"`+c.code+`"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("refused %s and nothing written; got %s tx=%v", c.code, ack, oh.Host.TxOps)
			}
		})
	}
}

// The event carries every field the client's settings apply reads: those
// oramahost's BuildUserSettingsWake carried when this commit replaced it (it
// was this event's one other emitter), frozen here. A field dropped is stored
// on the device as "not said".
func TestSettingsUpdate_theEventCarriesTheFieldsTheClientReads(t *testing.T) {
	// The pair code is in no event (the server keeps its tag and the
	// owner's devices keep the code), only whether one is held (`invite_code_set`, so a clear reaches the siblings), and the flags the server enforces are:
	// the owner's devices learn them from this topic.
	want := []string{"allow_group_invites", "dm_background_id", "ghost_trail_enabled",
		"invite_code_set", "invite_only_enabled", "message_preview", "notifications_enabled", "privacy_level",
		"read_receipts_enabled", "screenshot_block_enabled", "server_seq", "server_timestamp", "theme",
		"touch_reveal_enabled", "typing_indicators_enabled", "updated_at", "user_id", "voice_mask_enabled",
		"wallet_cloak_enabled"}

	// The payload's own keys, and server_seq, which the commit stamps.
	event := []string{"server_seq"}
	for _, m := range regexp.MustCompile(`'([a-z_]+)', `).FindAllStringSubmatch(settingsJSON("s"), -1) {
		event = append(event, m[1])
	}

	sort.Strings(event)
	// MUTATION: a column dropped from the event, or one added to it alone.
	if !reflect.DeepEqual(want, event) {
		t.Fatalf("the event's fields %v, the client reads %v", event, want)
	}
}

// The pair code is accepted from the owner's device and stored as its
// keyed tag; the request record digests the tag, so a dump of the records holds
// no code to test candidates against; the event carries neither.
func TestSettingsUpdate_bug880_aPairCodeIsStoredAsItsTagAndNeverDigestedOrAnnounced(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto} // the pair-code budget, the commit
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": "user-1", "nonce": "n-1", "changes": map[string]interface{}{"invite_code": " bcde23 "},
		"updated_at": "2026-10-16T10:00:00.000Z", "base_seq": 3,
	})
	oh.RunMain(t, main, string(raw))

	ops := oh.CommitWith(t, "UPDATE user_settings SET")
	args := oh.ArgsOf(ops, "UPDATE user_settings SET")
	want, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormCode, "BCDE23")
	// MUTATION: the code stored as typed — a dump reads it.
	if !strings.Contains(args, want) || strings.Contains(strings.ToUpper(args), "BCDE23") {
		t.Fatalf("the tag of the normalised code is written, never the code; got %s", args)
	}
	// MUTATION: the record digests the request as it came — the SHA-256 of a
	// 30-bit code, testable offline.
	rec := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	digestOfTyped, _ := oh.RequestDigest(request{UserID: "user-1", Nonce: "n-1", UpdatedAt: "2026-10-16T10:00:00.000Z",
		Changes: map[string]interface{}{"invite_code": " bcde23 "}, BaseSeq: func() *uint64 { v := uint64(3); return &v }()})
	if strings.Contains(rec, digestOfTyped) {
		t.Fatalf("the record must not digest the plaintext code: %s", rec)
	}
	// And the decision keeps the name it has always had.
	var batch struct {
		Ops []op `json:"ops"`
	}
	_ = json.Unmarshal([]byte(settingsWrites()[0]), &batch)
	var decided []oh.TxOp
	for _, o := range batch.Ops {
		decided = append(decided, oh.TxOp{SQL: o.SQL, Args: o.Args})
	}
	if bad := oh.DecidedBy(decided, "user-1", "user/user-1/settings", "settings", "", []string{"invite_code"}, 3); bad != "" {
		t.Fatal(bad)
	}
	// The event is the row without the tag: whether a code is held,
	// never the tag's value.
	sql := oh.SQLOf(ops, "INSERT INTO events")
	if strings.Contains(sql, "'invite_code'") || strings.Contains(sql, "'invite_code_tag'") ||
		!strings.Contains(sql, "'invite_code_set', CASE WHEN s.invite_code_tag IS NULL THEN 0 ELSE 1 END") {
		t.Fatalf("the event carries no pair code and no tag, only whether one is held: %s", sql)
	}
}

// A code another account holds: the unique index on the tag fails the settings
// UPDATE, nothing is written, and the answer is a named final CONFLICT.
func TestSettingsUpdate_bug880_aPairCodeAnotherAccountHoldsIsAFinalNamedConflict(t *testing.T) {
	run := func(failAt int) string {
		oh.ResetHost()
		oh.SetTestPepper()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		if failAt < 0 {
			oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
			oh.RunMain(t, main, toggle("invite_code", "BCDE23"))
			var b struct {
				Ops []oh.TxOp `json:"ops"`
			}
			_ = json.Unmarshal([]byte(settingsWrites()[0]), &b)
			for j, o := range b.Ops {
				if strings.Contains(o.SQL, "UPDATE user_settings SET") {
					return fmt.Sprint(j)
				}
			}
			t.Fatal("setup: no settings update")
		}
		results := make([]map[string]interface{}, failAt+1)
		for i := range results {
			results[i] = map[string]interface{}{"kind": "exec"}
		}
		results[failAt] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed: user_settings.invite_code_tag", "code": "CONSTRAINT_VIOLATION"}
		failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": failAt, "results": results})
		oh.Host.TxResults = []string{oh.TxAuto, string(failed)}
		return oh.RunMain(t, main, toggle("invite_code", "BCDE23"))
	}
	var at int
	_, _ = fmt.Sscan(run(-1), &at)
	ack := run(at)
	// MUTATION: the generic CONFLICT `taken` (no name), or a retryable answer that loops the device.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "invite_code_taken") ||
		!strings.Contains(ack, `"retryable":false`) || strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a taken pair code is a named, final conflict; got %s", ack)
	}
}

func TestSettingsUpdate_bug880_aCodeThatIsNotACodeIsRefusedAndNullClearsIt(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished}
	ack := oh.RunMain(t, main, toggle("invite_code", "abc"))
	if !strings.Contains(ack, "invite_code_invalid") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a malformed code is refused, nothing written; got %s", ack)
	}

	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, toggle("invite_code", nil))
	ops := oh.CommitWith(t, "UPDATE user_settings SET")
	if args := oh.ArgsOf(ops, "UPDATE user_settings SET"); !strings.Contains(args, "1 <nil>") {
		t.Fatalf("null clears the tag; got %s", args)
	}
}

// Ghost Trail and the screenshot block are Premium/VIP to turn on, always
// allowed to turn off — the gates that guarded them on user-profile.update.
// Calls off left this op (next test).
func TestSettingsUpdate_bug880_theServersFlagsKeepTheirTierGates(t *testing.T) {
	for _, field := range []string{"ghost_trail_enabled", "screenshot_block_enabled"} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord, freeUser, `{"rows":[]}`}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, toggle(field, 1))
		// MUTATION: a gate dropped from premiumToggleFields lets a FREE account turn the flag on.
		if !strings.Contains(ack, `"TIER_GATE"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: a FREE account may not turn it on; got %s", field, ack)
		}
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack = oh.RunMain(t, main, toggle(field, 0))
		if strings.Contains(ack, `"TIER_GATE"`) || len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: turning it off is always allowed; got %s", field, ack)
		}
	}
}

// Calls off is the account record `calls-off` and
// `mailbox.rings-off`, never this op. A request naming the old column is
// refused by name and writes nothing.
func TestSettingsUpdate_W4a_callsOffIsNotASettingHere(t *testing.T) {
	for _, v := range []int{1, 0} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, toggle("calls_disabled_global", v))
		// MUTATION: the column kept in columnKinds — a second, unread place the
		// setting lives, and the event tells every own device a value nobody keeps.
		if !strings.Contains(ack, `"reason":"field_not_writable"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("calls_disabled_global=%d: refused by name; got %s", v, ack)
		}
	}
	for _, c := range columns {
		if c == "calls_disabled_global" {
			t.Fatal("calls_disabled_global is no column of this op")
		}
	}
}

// freeUser is the strict tier read's users row of an account with no NFT.
const freeUser = `{"rows":[{"preferences":""}]}`

// Every value is parsed against its column before the tier gate
// judges it, and the parsed value is what the row keeps.
func TestSettingsUpdate_U2_aFlagIsOnOrOffAndNothingElse(t *testing.T) {
	for _, v := range []interface{}{"01", "1.0", "1", "true", "yes", 2, -1, 0.5, nil, map[string]interface{}{}} {
		for _, field := range []string{"wallet_cloak_enabled", "invite_only_enabled", "ghost_trail_enabled", "notifications_enabled"} {
			oh.ResetHost()
			oh.Host.CallerJWT = "wallet-1"
			oh.Host.QueryResults = []string{finished, oh.NoRecord, freeUser, `{"rows":[]}`}
			oh.Host.TxResults = []string{oh.TxAuto}
			ack := oh.RunMain(t, main, toggle(field, v))
			// MUTATION: isTruthy back — "01" passes the gate as off and is stored as 1:
			// a FREE account has Wallet Cloak on.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"field":"`+field+`"`) ||
				len(oh.Host.TxOps) != 0 {
				t.Fatalf("%s=%v: refused by name, nothing written; got %s", field, v, ack)
			}
		}
	}
}

func TestSettingsUpdate_U2_trueIsOnForTheGateAndForTheRow(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, freeUser, `{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	ack := oh.RunMain(t, main, toggle("wallet_cloak_enabled", true))
	if !strings.Contains(ack, `"TIER_GATE"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("JSON true is on: a FREE account is refused; got %s", ack)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, toggle("wallet_cloak_enabled", false))
	ops := oh.CommitWith(t, "UPDATE user_settings SET")
	// The row keeps the parsed value, 0 — never the JSON false SQLite would bind as text.
	if args := oh.ArgsOf(ops, "UPDATE user_settings SET"); !strings.Contains(args, "1 0") {
		t.Fatalf("stored as 0; got %s", args)
	}
}

func TestSettingsUpdate_U2_aChoiceIsOneOfItsValuesAndAColumnNobodyWritesIsRefused(t *testing.T) {
	for body, reason := range map[string]string{
		toggle("theme", "NEON"):                             "invalid_value",
		toggle("theme", 1):                                  "invalid_value",
		toggle("dm_background_id", "x'); DROP --"):          "invalid_value",
		toggle("dm_background_id", 7):                       "invalid_value",
		toggle("privacy_level", "EVERYONE"):                 "field_not_writable",
		toggle("dm_background_id", strings.Repeat("a", 65)): "invalid_value",
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, body)
		if !strings.Contains(ack, `"reason":"`+reason+`"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s; got %s", body, reason, ack)
		}
	}
	for _, ok := range []string{toggle("dm_background_id", "aurora"), toggle("dm_background_id", nil), toggle("theme", "SYSTEM")} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto}
		if ack := oh.RunMain(t, main, ok); len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: taken; got %s", ok, ack)
		}
	}
}

// A tier read that failed is not FREE.
func TestSettingsUpdate_U9_aFailedTierReadIsRetryableNeverAFinalTierGate(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `{"error":"leader lost"}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	ack := oh.RunMain(t, main, toggle("voice_mask_enabled", 1))
	// MUTATION: ResolveTier — a paying account is told, for good, that it is FREE.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("retryable, nothing written; got %s", ack)
	}
}

// Invite Only touches no directory record, on or off. The records are
// written only by the account's devices; directory-find skips the username
// record while the flag is on (directory-find's test and directory-sql.test.ts).
// A delete here, of a toggle made on another device or while the primary was
// away, left the primary's "published" mark standing over nothing, and the name
// unfindable after the flag went off.
func TestSettingsUpdate_inviteOnlyTouchesNoDirectoryRecord(t *testing.T) {
	for _, v := range []interface{}{1, 0, "theme"} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		body := toggle("invite_only_enabled", v)
		switch v {
		case 1:
			oh.Host.QueryResults = []string{finished, oh.NoRecord, `{"rows":[{"preferences":""}]}`,
				`{"rows":[{"tier":"PREMIUM"}]}`}
		case "theme":
			body = toggle("theme", "DARK")
			fallthrough
		default:
			oh.Host.QueryResults = []string{finished, oh.NoRecord}
		}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, body)
		if strings.Contains(ack, "TIER_GATE") {
			t.Fatalf("%v: a PREMIUM account turns Invite Only on: %s", v, ack)
		}
		oh.CommitWith(t, "UPDATE user_settings SET")
		// MUTATION: the username record dropped on "on" again.
		if strings.Contains(strings.Join(oh.Host.TxOps, ""), "directory_records") {
			t.Fatalf("%v: no directory record is touched", v)
		}
	}
}

// The background id check is the catalogue's shape, `^[a-z0-9][a-z0-9_-]{0,63}$`,
// written as a loop (a package-level regexp broke every
// invocation under TinyGo). Held against the regexp here, where Go runs it.
func TestSettingsUpdate_backgroundIDShape(t *testing.T) {
	shape := regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	cases := []string{"", "a", "0", "_a", "-a", "a_", "a-", "aurora-2", "Aurora", "a b", "a.b",
		"é", strings.Repeat("a", 64), strings.Repeat("a", 65), "a" + strings.Repeat("-", 63)}
	for _, c := range cases {
		// MUTATION: allow `_` first → "_a" passes the loop and not the shape.
		if got, want := isBackgroundID(c), shape.MatchString(c); got != want {
			t.Fatalf("%q: isBackgroundID %v, the catalogue's shape %v", c, got, want)
		}
	}
}

// settingsWrites are the transactions that touch the settings row: every one
// but the pair-code budget's.
func settingsWrites() []string {
	var out []string
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "UPDATE user_settings SET") {
			out = append(out, tx)
		}
	}
	return out
}

// Setting a pair code here answers `invite_code_taken` as a
// rotation does, so it is charged to the same budget; over it nothing is tried.
// Clearing the code (null) reveals nothing and costs nothing.
func TestSettingsUpdate_m13_aCodeOverThePairCodeBudgetIsRetryableAndTriesNothing(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"hour_limit":10}]}]}`}

	ack := oh.RunMain(t, main, toggle("invite_code", "BCDE23"))

	// MUTATION: the oh.AckPairCodeBudgetSpent call removed — the code is tried,
	// and a taken one answered for free.
	if !strings.Contains(ack, `"RATE_LIMITED"`) || !strings.Contains(ack, oh.ReasonPairCodeBudget) ||
		!strings.Contains(ack, `"retryable":true`) || len(settingsWrites()) != 0 {
		t.Fatalf("over budget is RATE_LIMITED by name and tries no code; got %s tx=%v", ack, oh.Host.TxOps)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, ""), oh.PairCodeBudgetRowKey("user-1")) {
		t.Fatalf("charged to the caller's own pair-code budget: %v", oh.Host.TxOps)
	}

	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, toggle("invite_code", nil))
	// MUTATION: the `sets` condition dropped — a clear is charged too.
	if strings.Contains(strings.Join(oh.Host.TxOps, ""), "pair-code:") || len(settingsWrites()) != 1 {
		t.Fatalf("a clear is not charged and commits; tx=%v", oh.Host.TxOps)
	}
}

// READ RECEIPTS ARE GHOST TRAIL: the retired switch an older build still sends
// beside Ghost Trail is judged as a flag and dropped, never written.
func TestSettingsUpdate_theRetiredReceiptsSwitchAloneIsDoneAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, toggle("read_receipts_enabled", 0))

	// MUTATION: the column accepted again — an older build's second write
	// reopens the split between the two flags.
	if !strings.Contains(ack, `"ok":true`) || len(oh.Host.TxOps) != 0 || oh.Wrote() {
		t.Fatalf("answered done, nothing committed; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestSettingsUpdate_theRetiredReceiptsSwitchBesideAnotherIsDroppedFromIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	raw, _ := json.Marshal(map[string]interface{}{
		"user_id": "user-1", "nonce": "n-1",
		"changes":    map[string]interface{}{"read_receipts_enabled": 0, "theme": "DARK"},
		"updated_at": "2026-10-16T10:00:00.000Z", "base_seq": 7,
	})

	oh.RunMain(t, main, string(raw))

	ops := oh.CommitWith(t, "UPDATE user_settings SET")
	if upd := oh.SQLOf(ops, "UPDATE user_settings SET"); strings.Contains(upd, "read_receipts_enabled") {
		t.Fatalf("the retired column is never written: %s", upd)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO state_decisions"); strings.Contains(got, "read_receipts_enabled") {
		t.Fatalf("no decision is recorded for it: %s", got)
	}
}

func TestSettingsUpdate_theRetiredReceiptsSwitchIsStillJudgedAsAFlag(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}

	ack := oh.RunMain(t, main, toggle("read_receipts_enabled", "maybe"))

	if !strings.Contains(ack, `"invalid_value"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a value no flag takes is refused; got %s", ack)
	}
}

// The event serves the retired key as Ghost Trail decides it, never the stored
// column, so an older build's local receipts gate follows the one flag.
func TestSettingsUpdate_theEventDerivesTheRetiredKeyFromGhostTrail(t *testing.T) {
	sql := settingsJSON("s")
	// MUTATION: the stored column served — an account left with the two flags
	// disagreeing stays split on every older device.
	if !strings.Contains(sql, "'read_receipts_enabled', CASE WHEN s.ghost_trail_enabled = 1 THEN 0 ELSE 1 END") ||
		strings.Contains(sql, "s.read_receipts_enabled") {
		t.Fatalf("the retired key is the inverse of Ghost Trail: %s", sql)
	}
}
