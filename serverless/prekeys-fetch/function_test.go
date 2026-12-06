//go:build !wasip1

// The atomic one-time-prekey consume.
//
// # WHY THIS FILE EXISTS AT ALL
//
// Every other failure in this subsystem is loud. This one is silent: if two
// senders are handed the SAME one-time prekey, both handshakes complete, both
// messages deliver, nothing is logged, and no user notices. What is gone is
// the forward secrecy that the one-time prekey exists to provide — DH4 is the
// only PQXDH leg that resists a stolen seed, and it resists only because
// its private half was used once and destroyed. Reuse removes the guarantee
// while leaving every observable behaviour intact.
//
// So the invariant has to be asserted by a test rather than by inspection.
//
// RULE FOR THIS FILE: every assertion traces to a line the source states.
// `rows_affected` is the sole authority for "I got it"; a SELECT proposes
// candidates and reserves nothing.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// A candidate list as the SELECT returns it.
func candidates(ids ...string) string {
	out := `[`
	for i, id := range ids {
		if i > 0 {
			out += `,`
		}
		out += `{"opk_id":"` + id + `","x25519_opk_pub":"x-` + id + `","mlkem_opk_pub":"m-` + id + `"}`
	}
	return out + `]`
}

// The db_transaction answer of a claim: the UPDATE's rows_affected, then the
// three statements that owe the device its wake (live frame, push trigger, note).
func claimTx(won int, live, trigger, note int) string {
	row := func(n int) string { return `{"kind":"exec","rows_affected":` + strconv.Itoa(n) + `}` }
	return `{"committed":true,"results":[` + row(won) + `,` + row(live) + `,` + row(trigger) + `,` + row(note) + `]}`
}

// The answer of a wake commit made on its own (an empty pool): no UPDATE in it.
func wakeTx(live, trigger, note int) string {
	row := func(n int) string { return `{"kind":"exec","rows_affected":` + strconv.Itoa(n) + `}` }
	return `{"committed":true,"results":[` + row(live) + `,` + row(trigger) + `,` + row(note) + `]}`
}

// What the owed rows of a wake read back as, for the drain that sends them.
func owedWakeRows(userID, deviceID string) string {
	live := string(oh.WrapEvent(oh.PrekeyLowAccountTopic(userID), map[string]interface{}{
		"type": oh.PrekeysLowEvent, "device_id": deviceID,
	}))
	trigger := string(oh.WrapEvent(oh.PrekeysLowTopic, map[string]interface{}{
		"topic": oh.PrekeysLowTopic, "seq": 0, "type": oh.PrekeysLowEvent,
		"ids": map[string]string{"user_id": userID, "device_id": deviceID},
	}))
	row := func(topic, data string) map[string]interface{} {
		return map[string]interface{}{"part": "", "topic": topic, "kind": "publish",
			"event_type": oh.PrekeysLowEvent, "data": data, "ids": "{}"}
	}
	out, _ := json.Marshal(map[string]interface{}{"rows": []map[string]interface{}{
		row(oh.PrekeyLowAccountTopic(userID), live), row(oh.PrekeysLowTopic, trigger)}})
	return string(out)
}

// The UPDATE of a claim, as the first statement of the commit that sent it.
func claimUpdate(t *testing.T, i int) oh.TxOp {
	t.Helper()
	var ops []oh.TxOp
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		if len(batch.Ops) > 0 && strings.Contains(batch.Ops[0].SQL, "SET used = 1") {
			ops = append(ops, batch.Ops[0])
		}
	}
	if i >= len(ops) {
		t.Fatalf("no claim number %d among %d", i, len(ops))
	}
	return ops[i]
}

func TestClaim_takesTheFirstCandidateItWins(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1", "opk-2")}
	oh.Host.TxResults = []string{claimTx(1, 0, 0, 0)}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err != nil {
		t.Fatalf("a successful claim must not error: %v", err)
	}
	if got == nil {
		t.Fatal("rows_affected=1 means this fetch took the key; reporting exhaustion would waste it")
	}
	if got.OpkID != "opk-1" {
		t.Fatalf("claimed the wrong candidate: got %q want opk-1", got.OpkID)
	}
	if got.X25519OpkPub != "x-opk-1" || got.MlkemOpkPub != "m-opk-1" {
		t.Fatalf("the returned key material must belong to the claimed id, got %+v", got)
	}
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("a won claim must stop; further UPDATEs would burn keys nobody asked for (ran %d)", len(oh.Host.TxOps))
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a pool that is not low wakes nobody; published %v", oh.Host.Publishes)
	}
}

func TestClaim_losesARaceAndTakesTheNextCandidate(t *testing.T) {
	// The ordinary concurrent case: two fetches read the same candidate list,
	// the other one won opk-1. rows_affected=0 is not an error and not
	// exhaustion — it means "that one is gone, try the next".
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1", "opk-2")}
	oh.Host.TxResults = []string{claimTx(0, 0, 0, 0), claimTx(1, 0, 0, 0)}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err != nil {
		t.Fatalf("losing a race is ordinary, not an error: %v", err)
	}
	if got == nil || got.OpkID != "opk-2" {
		t.Fatalf("must move to the next candidate after a lost race, got %+v", got)
	}
}

func TestClaim_neverReportsAKeyItDidNotWin(t *testing.T) {
	// THE LOST-RACE CASE. One key left, and the other fetch took it. Exactly one of
	// the two racers may see a non-zero rows-affected; this is the one that saw
	// zero. It must come back empty-handed. Handing out opk-1 here — the id the
	// SELECT proposed — is the silent forward-secrecy failure this whole file
	// exists for.
	oh.ResetHost()
	oh.Host.QueryResults = []string{
		candidates("opk-1"), // One candidate, already taken
		`[]`,                // The winner's UPDATE is now visible
		`[]`,                // the note of a wake: none
	}
	oh.Host.TxResults = []string{claimTx(0, 0, 0, 0), wakeTx(0, 0, 0)}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err != nil {
		t.Fatalf("a fully contended pool is not an error: %v", err)
	}
	if got != nil {
		t.Fatalf("claimed %q on rows_affected=0 — that key belongs to another sender", got.OpkID)
	}
}

func TestClaim_reportsExhaustionOnAnEmptyPool(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[{"woken":1}]`}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err != nil {
		t.Fatalf("an empty pool is a state, not a failure: %v", err)
	}
	if got != nil {
		t.Fatal("no candidates means no claim")
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Executes) != 0 {
		t.Fatalf("nothing to claim, and a device already woken: nothing is written (%d commits)", len(oh.Host.TxOps))
	}
	if len(oh.Host.Queries) != 2 {
		t.Fatalf("an empty result must not be re-read (a second round reads the same nothing); only the note is asked — ran %d", len(oh.Host.Queries))
	}
}

func TestClaim_isBoundedUnderSustainedContention(t *testing.T) {
	// Every candidate in every round lost. The loop must end rather than spin:
	// this runs inside a single-threaded reactor, and a fetch that does not
	// return head-of-line blocks every other RPC on the connection.
	oh.ResetHost()
	oh.Host.QueryResults = []string{
		candidates("a", "b", "c", "d", "e"),
		candidates("f", "g", "h", "i", "j"),
		candidates("k", "l", "m", "n", "o"), // must never be read
	}
	for i := 0; i < 15; i++ {
		oh.Host.TxResults = append(oh.Host.TxResults, claimTx(0, 0, 0, 0))
	}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err != nil {
		t.Fatalf("contention is not an error: %v", err)
	}
	if got != nil {
		t.Fatal("no UPDATE affected a row, so no key was taken")
	}
	if len(oh.Host.Queries) != oh.PrekeyClaimRounds {
		t.Fatalf("must stop after %d rounds, ran %d", oh.PrekeyClaimRounds, len(oh.Host.Queries))
	}
	if len(oh.Host.TxOps) != oh.PrekeyClaimRounds*oh.PrekeyCandidatesPerRound {
		t.Fatalf(
			"must try every candidate in each round, tried %d want %d",
			len(oh.Host.TxOps), oh.PrekeyClaimRounds*oh.PrekeyCandidatesPerRound,
		)
	}
}

func TestClaim_surfacesAWriteFailureInsteadOfCallingItExhaustion(t *testing.T) {
	// A database error is not "the pool is empty". Collapsing the two would
	// send a caller a bundle with no OPK and no reason, and the low-water alarm
	// would read a storage outage as drainage.
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1")}
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[` +
		`{"kind":"exec","error":"database is locked"}]}`}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err == nil {
		t.Fatal("a failed write must surface; silence here looks identical to an empty pool")
	}
	if got != nil {
		t.Fatal("a failed write claims nothing")
	}
}

func TestClaim_surfacesAReadFailure(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`not json`}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	if err == nil {
		t.Fatal("a candidate lookup that failed is not an empty pool")
	}
	if got != nil {
		t.Fatal("a failed read claims nothing")
	}
}

func TestClaim_conditionalUpdateKeepsItsUsedGuard(t *testing.T) {
	// The guard in the WHERE clause is the entire exclusion mechanism. An
	// UPDATE without `used = 0` would succeed against a key another sender
	// already took, and rows_affected would report 1 for a key not won.
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1")}
	oh.Host.TxResults = []string{claimTx(1, 0, 0, 0)}

	if _, err := oh.ClaimOneTimePrekey("u1", "d1", "msg"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	sql := claimUpdate(t, 0).SQL
	for _, needed := range []string{"SET used = 1", "used = 0"} {
		if !strings.Contains(sql, needed) {
			t.Fatalf("the claim lost %q, which is what makes it exclusive:\n%s", needed, sql)
		}
	}
}

// The claim and the wake it may owe are ONE commit, the claim first —
// the wake statements judge the pool as the claim left it.
func TestClaim_theWakeIsOwedInTheClaimsOwnCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1"), owedWakeRows("u1", "d1")}
	oh.Host.TxResults = []string{claimTx(1, 1, 1, 1), oh.TxAuto} // the claim, then the drain's claim of the rows

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")
	if err != nil || got == nil {
		t.Fatalf("the key is won whatever the wake does: %v %v", got, err)
	}

	// MUTATION: the wake in a commit of its own — a fetch that died between the
	// two spent a key and owed nothing, and the wake judged a pool the claim had
	// not left yet.
	ops := oh.CommitWith(t, "SET used = 1", "INSERT INTO fanout_owed", "INSERT INTO prekey_low_wake")
	if !strings.Contains(ops[0].SQL, "SET used = 1") {
		t.Fatalf("the claim comes first, so the wake reads the pool it left:\n%s", ops[0].SQL)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO prekey_low_wake"); got != "[[u1 d1 u1 d1 msg 20 u1 d1]]" {
		t.Fatalf("the note is judged on the pool this fetch took from, against ITS mark; got %s", got)
	}
	// Sent after the commit: the live frame to the account topic, the push
	// trigger to its own — both read back from what the commit owed.
	var topics []string
	all := ""
	for _, p := range oh.Host.Publishes {
		topics = append(topics, p.Topic)
		all += p.Data
	}
	if len(topics) != 2 || topics[0] != oh.PrekeysLowTopic && topics[1] != oh.PrekeysLowTopic ||
		topics[0] != "user/u1/account" && topics[1] != "user/u1/account" {
		t.Fatalf("the live frame and the trigger are sent after the commit; published %v", topics)
	}
	if !strings.Contains(all, `"device_id":"d1"`) {
		t.Fatalf("the wake names the device; sent %s", all)
	}
}

// A fetch that did not leave the pool low writes no wake and sends none.
func TestClaim_aPoolStillHighOwesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1")}
	oh.Host.TxResults = []string{claimTx(1, 0, 0, 0)}

	if _, err := oh.ClaimOneTimePrekey("u1", "d1", "msg"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: draining after every claim — a read of fanout_owed and a commit
	// to delete nothing, on every fetch there is.
	if len(oh.Host.Publishes) != 0 || len(oh.Host.Queries) != 1 || len(oh.Host.TxOps) != 1 {
		t.Fatalf("nothing owed, nothing sent: queries %d commits %d publishes %v",
			len(oh.Host.Queries), len(oh.Host.TxOps), oh.Host.Publishes)
	}
}

// The wake is judged on the pool the fetch took from.
func TestClaim_theCallPoolIsJudgedAgainstItsOwnMark(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{candidates("opk-1")}
	oh.Host.TxResults = []string{claimTx(1, 0, 0, 0)}

	if _, err := oh.ClaimOneTimePrekey("u1", "d1", "call"); err != nil {
		t.Fatal(err)
	}
	ops := oh.CommitWith(t, "INSERT INTO prekey_low_wake")
	// MUTATION: the msg mark for a call fetch — a call pool at 15 would be woken
	// for, and the device (which refills a call pool below 10) would do nothing.
	if got := oh.ArgsOf(ops, "INSERT INTO prekey_low_wake"); got != "[[u1 d1 u1 d1 call 10 u1 d1]]" {
		t.Fatalf("the call pool's mark is the call pool's; got %s", got)
	}
}

// A drained pool owes the wake too, once; repeated fetches write nothing.
func TestClaim_anEmptyPoolOwesItsWakeOnce(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, owedWakeRows("u1", "d1")} // candidates, the note, the owed rows
	oh.Host.TxResults = []string{wakeTx(1, 1, 1), oh.TxAuto}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")
	if err != nil || got != nil {
		t.Fatalf("an empty pool is exhaustion, not an error: %v %v", got, err)
	}
	if len(oh.Host.Publishes) == 0 {
		t.Fatal("the device whose pool ran dry is woken, even when no key was claimed")
	}

	// Already woken: the same fetch writes nothing at all.
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[{"woken":1}]`}
	if _, err := oh.ClaimOneTimePrekey("u1", "d1", "msg"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: no read of the note first — a commit per fetch for whoever is
	// draining the pool, each one changing nothing.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a device already woken is not woken again; commits %d publishes %v",
			len(oh.Host.TxOps), oh.Host.Publishes)
	}
}

// A wake that cannot be sent never fails the fetch: the key is spent.
func TestClaim_aWakeNotSentIsSaidAndTheKeyIsStillServed(t *testing.T) {
	oh.ResetHost()
	// The owed rows cannot be read back: the drain fails.
	oh.Host.QueryResults = []string{candidates("opk-1"), `not json`}
	oh.Host.TxResults = []string{claimTx(1, 1, 1, 1)}

	got, err := oh.ClaimOneTimePrekey("u1", "d1", "msg")

	// MUTATION: returning the drain's error — the caller fetches again and
	// spends a second key for the same handshake.
	if err != nil || got == nil || got.OpkID != "opk-1" {
		t.Fatalf("the key was spent and is served; got %+v %v", got, err)
	}
}

// A lapsed device is handed to nobody — no bundle, no one-time
// prekey spent — and the refusal is named, so a sender can say "inactive".
func TestFetch_aLapsedDevicesBundleIsNotServed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`, // KeyAccess: user-2 shares a conversation with user-1
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-07-01T10:00:00.000Z","expires_at":"2026-09-29T10:00:00.000Z","lapsed":1}]`,
	}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`)
	if !strings.Contains(out, `"PEER_DEVICE_EXPIRED"`) {
		t.Fatalf("want PEER_DEVICE_EXPIRED, got %s", out)
	}
	if len(oh.Host.Queries) != 3 || oh.Wrote() {
		t.Fatalf("nothing past the credential may be read or written; queries %d", len(oh.Host.Queries))
	}
}

// A device its account admitted a moment ago may not have published yet: the
// refusal names which, so a sender skips that device alone (a group send failed for every member over one new phone).
func TestFetch_aDeviceNotPublishedYetIsNamed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`, `[{"c":1}]`, `[]`}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`)
	// MUTATION: a bare NOT_FOUND — the sender cannot tell it from any other
	// failure, and fails the whole send.
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, `"reason":"no_credential"`) {
		t.Fatalf("want a named no_credential, got %s", out)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`,
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-10-01T10:00:00.000Z","expires_at":"2026-12-29T10:00:00.000Z","lapsed":0}]`,
		`[]`,
	}
	out = oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`)
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, `"reason":"no_signed_prekey"`) {
		t.Fatalf("want a named no_signed_prekey, got %s", out)
	}
}

// A caller sharing no conversation gets no bundle and
// spends no one-time prekey — the gate comes before the credential read.
func TestFetch_refusesACallerSharingNoConversationBeforeAnythingIsRead(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`, `[]`}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`)
	// MUTATION: without the gate, a stranger drains the pool and watches it refill.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"no_shared_conversation"`) {
		t.Fatalf("want a named refusal, got %s", out)
	}
	if len(oh.Host.Queries) != 2 || oh.Wrote() {
		t.Fatalf("nothing past the gate may be read or written; queries %d", len(oh.Host.Queries))
	}
}

// An initiator asks which signed prekey a device is served with now,
// to tell whether its unanswered handshake rests on one the device moved on
// from — and must not spend a one-time prekey asking.
func TestFetch_withoutAClaimServesTheSignedPrekeyAndSpendsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`,
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-07-01T10:00:00.000Z","expires_at":"2099-09-29T10:00:00.000Z","lapsed":0}]`,
		`[{"spk_id":"spk-9","spk_seq":4,"accepted_at":"2026-10-30T09:15:42.123Z","suite":1,"session_suites":3,"x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s","created_at":"2026-10-20"}]`,
		candidates("opk-1"),
	}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg","claim_one_time":false}`)
	// The read that spends nothing is the one the daily comparison
	// makes: it answers the advertised set. MUTATION: dropping the field from
	// ServedKeyBundle (or the column from signedPrekeySQL) fails here.
	if !strings.Contains(out, `"session_suites":3`) {
		t.Fatalf("the no-claim read serves the advertised session suites; got %s", out)
	}
	if !strings.Contains(out, `"spk_id":"spk-9"`) {
		t.Fatalf("the signed prekey is served; got %s", out)
	}
	// The number is inside the bytes the device signed, so a verifier needs it.
	if !strings.Contains(out, `"spk_seq":4`) {
		t.Fatalf("the rotation number is served with the pair; got %s", out)
	}
	// MUTATION: the flag ignored — a one-time prekey claimed for a question.
	if oh.Wrote() || strings.Contains(out, `"opk"`) || strings.Contains(out, `opk_exhausted`) {
		t.Fatalf("nothing claimed, nothing said about the pool; got %s", out)
	}
	if len(oh.Host.Queries) != 4 {
		t.Fatalf("no candidates read; queries %d", len(oh.Host.Queries))
	}
}

// The exact moment the server accepted a pair is told to the account
// itself, never to a contact — to the millisecond it would say when the device
// last ran, which the signed day is rounded to hide.
func TestFetch_theAcceptanceMomentIsToldOnlyToTheAccountItself(t *testing.T) {
	row := `[{"spk_id":"spk-9","spk_seq":4,"accepted_at":"2026-10-30T09:15:42.123Z",` +
		`"x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s","created_at":"2026-10-30"}]`
	cred := `[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
		`"created_at":"2026-10-01T10:00:00.000Z","expires_at":"2099-09-29T10:00:00.000Z","lapsed":0}]`

	// A contact: user-1's device asked by user-2 (the caller's account).
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`, `[{"c":1}]`, cred, row}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg","claim_one_time":false}`)
	// MUTATION: serving it to everyone hands out the device's last run to the ms.
	if strings.Contains(out, "spk_accepted_at") || strings.Contains(out, "09:15:42") {
		t.Fatalf("a contact must not be told when the device last ran; got %s", out)
	}

	// The account itself.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// No key-access read: an account is always allowed its own keys.
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, cred, row}
	out = oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg","claim_one_time":false}`)
	if !strings.Contains(out, `"spk_accepted_at":"2026-10-30T09:15:42.123Z"`) {
		t.Fatalf("the account is told its own acceptance moment; got %s", out)
	}
}

// The pair served is the one the device's mark names (a join), and a
// pair with no mark is not served at all.
func TestFetch_servesOnlyThePairTheMarkNames(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`,
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-10-01T10:00:00.000Z","expires_at":"2099-09-29T10:00:00.000Z","lapsed":0}]`,
		`[]`,
	}
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg","claim_one_time":false}`)
	if !strings.Contains(out, `"reason":"no_signed_prekey"`) {
		t.Fatalf("no mark, nothing served; got %s", out)
	}
	var join string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM signed_prekey_marks m") {
			join = q.Query
		}
	}
	// MUTATION: reading user_signed_prekeys alone, or joining without the pair's id,
	// serves a pair the mark never accepted.
	if !strings.Contains(join, "JOIN user_signed_prekeys s") ||
		!strings.Contains(join, "s.spk_id = m.spk_id") ||
		strings.Contains(join, "retired_at") {
		t.Fatalf("the served pair is the mark's, joined to its public halves; got %q", join)
	}
}

// End to end through the handler: the fetch that takes the key which
// leaves the pool low answers with the key AND has sent the device its wake.
func TestFetch_theFetchThatLeavesThePoolLowServesTheKeyAndWakesTheDevice(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`,
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-07-01T10:00:00.000Z","expires_at":"2099-09-29T10:00:00.000Z","lapsed":0}]`,
		`[{"spk_id":"spk-9","spk_seq":4,"accepted_at":"2026-10-30T09:15:42.123Z","x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s","created_at":"2026-10-20"}]`,
		candidates("opk-1"),
		owedWakeRows("user-1", "ios-a"),
	}
	oh.Host.TxResults = []string{claimTx(1, 1, 1, 1), oh.TxAuto}
	oh.Host.ExecuteResults = []string{spent}

	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`)

	if !strings.Contains(out, `"opk_id":"opk-1"`) || strings.Contains(out, `opk_exhausted":true`) {
		t.Fatalf("the key is served; got %s", out)
	}
	if len(oh.Host.Publishes) != 2 {
		t.Fatalf("and the device is woken, live and by the push trigger; published %v", oh.Host.Publishes)
	}
}

// The bundle is served with the suites its two signatures cover (migration 0172): a verifier rebuilds `anchat-device-cred-v3` and
// `anchat-prekey-v5` from what it is served, and neither can be rebuilt
// without its suite. A row that names none is served as none (0) — never
// defaulted to the current one — and the client refuses it by name.
func TestServedBundle_carriesTheSuitesBothSignaturesCover(t *testing.T) {
	cred := oh.KeyCredentialRow{Suite: 1, Ed25519Pub: "ed", X25519Pub: "x", MlkemPub: "m", AccountSig: "a", CreatedAt: "c", ExpiresAt: "e"}
	spk := oh.SignedPrekeyRow{Suite: 1, SpkID: "spk-1", SpkSeq: 3, X25519SpkPub: "sx", MlkemSpkPub: "sm", DeviceSig: "ds", CreatedAt: "sc"}
	got := oh.ServedKeyBundle("u", "d", "msg", cred, spk)
	if got["cred_suite"] != int64(1) || got["spk_suite"] != int64(1) {
		t.Fatalf("both suites are served, got %v and %v", got["cred_suite"], got["spk_suite"])
	}
	// Each from its own row, not one for the other.
	cred.Suite, spk.Suite = 0, 7
	got = oh.ServedKeyBundle("u", "d", "msg", cred, spk)
	if got["cred_suite"] != int64(0) || got["spk_suite"] != int64(7) {
		t.Fatalf("a row that names no suite is served as none, each from its own row; got %v and %v",
			got["cred_suite"], got["spk_suite"])
	}
}

// The bundle is served with the session suites the signed prekey advertises
// (anchat-prekey-v5, migration 0290): signed after the
// suite, so a verifier cannot rebuild the prekey's bytes without it, and the
// initiator selects its session's suite from it. Served as stored — a row that
// names no set is served as 0, which the client refuses by name — and never
// confused with the prekey's own suite.
func TestServedBundle_carriesTheAdvertisedSessionSuites(t *testing.T) {
	cred := oh.KeyCredentialRow{Suite: 1}
	spk := oh.SignedPrekeyRow{Suite: 1, SessionSuites: 3, SpkID: "spk-1", SpkSeq: 3}
	got := oh.ServedKeyBundle("u", "d", "msg", cred, spk)
	if got["session_suites"] != int64(3) {
		t.Fatalf("the advertised set is served, got %v", got["session_suites"])
	}
	spk.SessionSuites = 0
	got = oh.ServedKeyBundle("u", "d", "msg", cred, spk)
	if got["session_suites"] != int64(0) || got["spk_suite"] != int64(1) {
		t.Fatalf("a row with no set is served as none, apart from the suite; got %v and %v",
			got["session_suites"], got["spk_suite"])
	}
}

// ─── The claim is charged before it is made ──────────────────────────────────

const (
	spent    = `{"rows_affected":1}`
	refused  = `{"rows_affected":0}`
	fetchReq = `{"user_id":"user-1","device_id":"ios-a","pool":"msg"}`
)

// served scripts a fetch by user-2 of user-1's device up to the claim: the
// caller, key access, the credential, the signed prekey — then one candidate.
func served(budget string, stamps ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-2","is_active":1}]`,
		`[{"c":1}]`,
		`[{"ed25519_pub":"a","x25519_pub":"b","mlkem_pub":"c","account_sig":"d",` +
			`"created_at":"2026-07-01T10:00:00.000Z","expires_at":"2099-09-29T10:00:00.000Z","lapsed":0}]`,
		`[{"spk_id":"spk-9","spk_seq":4,"accepted_at":"2026-10-30T09:15:42.123Z","x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s","created_at":"2026-10-20"}]`,
		candidates("opk-1"),
	}
	oh.Host.TxResults = []string{claimTx(1, 0, 0, 0)}
	oh.Host.ExecuteResults = []string{budget}
	oh.Host.BatchResults = stamps
}

// stampRows is `n` spends at `at`, as a window's read returns them.
func stampRows(n int, at int64) []map[string]interface{} {
	rows := make([]map[string]interface{}, n)
	for i := range rows {
		rows[i] = map[string]interface{}{"spent_at": at}
	}
	return rows
}

func claimed() bool {
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "UPDATE user_one_time_prekeys SET used = 1") {
			return true
		}
	}
	return false
}

func TestFetch_K1_aClaimIsChargedToThePairAndThePoolBeforeItIsMade(t *testing.T) {
	served(spent)
	out := oh.RunMain(t, main, fetchReq)
	if !strings.Contains(out, `"opk_id":"opk-1"`) {
		t.Fatalf("within budget the key is served; got %s", out)
	}
	if len(oh.Host.Executes) != 1 || !strings.Contains(oh.Host.Executes[0].Query, "INSERT INTO pair_budgets") {
		t.Fatalf("one charge, before the claim; got %v", oh.Host.Executes)
	}
	var args []interface{}
	if err := json.Unmarshal([]byte(oh.Host.Executes[0].Args), &args); err != nil {
		t.Fatal(err)
	}
	// The spend: kind, the caller, the account, the device's pool.
	if args[0] != "prekey" || args[1] != "user-2" || args[2] != "user-1" || args[3] != "ios-a/msg" {
		t.Fatalf("charged to the caller on the account's device pool; got %v", args[:4])
	}
	// MUTATION: no window per target pool — accounts in turn empty one device.
	if !strings.Contains(oh.Host.Executes[0].Query, "target_part = ?") {
		t.Fatalf("the device pool is a window of its own:\n%s", oh.Host.Executes[0].Query)
	}
}

func TestFetch_K1_aCallerOverItsBudgetIsRefusedByNameAndClaimsNothing(t *testing.T) {
	now := oh.FakeNowMs()
	full := oh.BatchOf(stampRows(oh.PrekeyClaimsPerPairHour, now-1000), stampRows(oh.PrekeyClaimsPerPairHour, now-1000), stampRows(1, now))
	served(refused, full)
	oh.Host.ClockMs = now
	out := oh.RunMain(t, main, fetchReq)
	// MUTATION: no budget — a stranger with a DM request drains the pool in a few hundred calls.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"prekey_budget"`) ||
		!strings.Contains(out, `"retry_after":3599`) {
		t.Fatalf("refused by name with the wait; got %s", out)
	}
	// MUTATION: served without a key instead — the very downgrade, unnamed.
	if claimed() || strings.Contains(out, "opk") {
		t.Fatalf("nothing claimed, no bundle; got %s", out)
	}
}

func TestFetch_K1_aPoolOverItsHourIsRefusedForEveryCallerByItsOwnName(t *testing.T) {
	now := oh.FakeNowMs()
	full := oh.BatchOf(stampRows(1, now), stampRows(1, now), stampRows(oh.PrekeyClaimsPerMsgPoolHour, now-60_000))
	served(refused, full)
	oh.Host.ClockMs = now
	out := oh.RunMain(t, main, fetchReq)
	// MUTATION: named as the caller's own budget — the client cannot tell its own pace from the device's.
	if !strings.Contains(out, `"reason":"prekey_target_budget"`) || claimed() {
		t.Fatalf("refused for the device's pool, nothing claimed; got %s", out)
	}
}

func TestFetch_K1_aReadOfTheSignedPrekeyAloneIsNotCharged(t *testing.T) {
	served(spent)
	out := oh.RunMain(t, main, `{"user_id":"user-1","device_id":"ios-a","pool":"msg","claim_one_time":false}`)
	if !strings.Contains(out, `"spk_id":"spk-9"`) || len(oh.Host.Executes) != 0 {
		t.Fatalf("no key spent, nothing charged; got %s, %v", out, oh.Host.Executes)
	}
}

func TestFetch_K1_aFailedClaimDoesNotPutTheDatabasesTextOnTheWire(t *testing.T) {
	served(spent)
	oh.Host.TxResults = []string{`{"error":"no such table: user_one_time_prekeys","code":"STATEMENT_FAILED"}`}
	out := oh.RunMain(t, main, fetchReq)
	// MUTATION: err.Error() in the answer — table and statement names to any caller.
	if !strings.Contains(out, `"prekey claim failed"`) || strings.Contains(out, "no such table") {
		t.Fatalf("a named failure without the database's text; got %s", out)
	}
}

// The bundle serves the delivery key stored beside the credential, and the
// commitment the account signed, recomputed from it (never stored twice); a
// row with no delivery key serves no commitment, which no reader verifies.
func TestServedBundle_carriesTheDeliveryKeyAndItsCommitment(t *testing.T) {
	alice := oh.NewFakeAccount("user-1", 0x11)
	phone := oh.NewFakeDevice(alice, "ios-a", 0x21)
	cred := oh.KeyCredentialRow{
		Suite:             1,
		DeliveryX25519Pub: oh.B64(phone.DeliveryX25519Pub),
		DeliveryMlkemPub:  oh.B64(phone.DeliveryMlkemPub),
	}
	got := oh.ServedKeyBundle("user-1", "ios-a", "msg", cred, oh.SignedPrekeyRow{})
	// MUTATION: the commitment or the keys left out of servedBundle.
	if got["delivery_keys_hash"] != oh.B64(phone.Credential.DeliveryKeysHash) ||
		got["delivery_x25519_pub"] != cred.DeliveryX25519Pub ||
		got["delivery_mlkem_pub"] != cred.DeliveryMlkemPub {
		t.Fatalf("the bundle serves the delivery key and its commitment; got %v", got)
	}
	if none := oh.ServedKeyBundle("user-1", "ios-a", "msg", oh.KeyCredentialRow{Suite: 1}, oh.SignedPrekeyRow{}); none["delivery_keys_hash"] != "" {
		t.Fatalf("no delivery key, no commitment; got %v", none["delivery_keys_hash"])
	}
}
