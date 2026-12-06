//go:build !wasip1

// The signed prekey is ordered by its `spk_seq`, not by arrival.
//
// The server accepts a pair only above the device's high-water mark, keeps only
// the accepted pair, never lets a late older publish touch a newer one, and
// stamps the acceptance with the DATABASE clock — the moment the device starts
// the grace of the pair it replaced from. Before this, a publish retired every
// other pair by arrival, so a redelivered older rotation retired the newer one.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	callerRows   = `[{"user_id":"user-1","is_active":1}]`
	credentialed = `[{"device_id":"ios-a"}]`
	noMark       = `[]`
	acceptedAt   = "2026-10-30T09:15:42.123Z"
)

func signedBody(id string, seq int) string {
	return `{"device_id":"ios-a","created_at":"2026-10-30T00:00:00.000Z",` +
		`"signed_prekey":{"suite":1,"session_suites":3,"spk_id":"` + id + `","spk_seq":` + itoa(seq) +
		`,"x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s"}}`
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	digits := ""
	for ; n > 0; n /= 10 {
		digits = string(rune('0'+n%10)) + digits
	}
	return digits
}

// A commit as the host answers it: four exec results (the first one is the
// compare-and-set) and the mark read back inside the commit.
func commit(firstAffected int, markID string, markSeq int) string {
	return `{"committed":true,"results":[` +
		`{"kind":"exec","rows_affected":` + itoa(firstAffected) + `},` +
		`{"kind":"exec","rows_affected":1},` +
		`{"kind":"exec","rows_affected":1},` +
		`{"kind":"exec","rows_affected":0},` +
		`{"kind":"query","rows":[{"spk_id":"` + markID + `","spk_seq":` + itoa(markSeq) +
		`,"accepted_at":"` + acceptedAt + `"}]}]}`
}

func markRows(id string, seq int) string {
	return `[{"spk_id":"` + id + `","spk_seq":` + itoa(seq) + `,"accepted_at":"` + acceptedAt + `"}]`
}

func publish(t *testing.T, body string, premark string, tx string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{callerRows, credentialed, premark}
	oh.Host.TxResults = []string{tx}
	return oh.RunMain(t, main, body)
}

func TestPublish_acceptsAPairAboveTheMarkAndAnswersWithTheDatabaseMoment(t *testing.T) {
	out := publish(t, signedBody("spk-2", 2), markRows("spk-1", 1), commit(1, "spk-2", 2))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"spk_published":true`) {
		t.Fatalf("want an accepted pair, got %s", out)
	}
	// MUTATION: answering with the client's created_at starts the grace on the signed day.
	if !strings.Contains(out, `"spk_accepted_at":"`+acceptedAt+`"`) {
		t.Fatalf("the answer must carry the database's acceptance moment, got %s", out)
	}
	batch := strings.Join(oh.Host.TxOps, " ")
	if !strings.Contains(batch, `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`) {
		t.Fatalf("accepted_at must be the database's clock; batch %s", batch)
	}
	if strings.Count(batch, "2026-10-30T00:00:00.000Z") != 1 {
		t.Fatalf("the signed day goes into created_at only; batch %s", batch)
	}
}

// statementsOf decodes the transaction the function sent, so a test can speak of
// one statement rather than of the batch as a string.
func statementsOf(t *testing.T) []string {
	t.Helper()
	var batch struct {
		Ops []struct {
			SQL string `json:"sql"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatalf("undecodable transaction: %v", err)
	}
	out := make([]string, 0, len(batch.Ops))
	for _, op := range batch.Ops {
		out = append(out, op.SQL)
	}
	return out
}

func TestPublish_theCompareAndSetIsInTheCommitAndEveryOtherWriteIsHeldToTheMark(t *testing.T) {
	publish(t, signedBody("spk-2", 2), markRows("spk-1", 1), commit(1, "spk-2", 2))
	stmts := statementsOf(t)

	find := func(prefix string) string {
		for _, s := range stmts {
			if strings.HasPrefix(strings.TrimSpace(s), prefix) {
				return s
			}
		}
		t.Fatalf("no statement starting %q in %v", prefix, stmts)
		return ""
	}
	// MUTATION: dropping the WHERE lets a late older publish overwrite the mark.
	if cas := find("INSERT INTO signed_prekey_marks"); !strings.Contains(cas, "COALESCE((SELECT MAX(spk_seq) FROM signed_prekey_marks") {
		t.Fatalf("the mark insert must be conditional on the number being above the highest: %s", cas)
	}
	// The pair is written, and every other pair deleted, only while the mark
	// names this pair — a refused publish deletes nothing.
	// MUTATION: an unguarded delete lets a refused publish wipe the current pair.
	for _, prefix := range []string{"INSERT OR IGNORE INTO user_signed_prekeys", "DELETE FROM user_signed_prekeys"} {
		if got := find(prefix); !strings.Contains(got, "EXISTS (SELECT 1 FROM signed_prekey_marks") {
			t.Fatalf("%s must be held to the mark naming this pair: %s", prefix, got)
		}
	}
	// Only OLDER marks go: never one numbered at or above this pair.
	if del := find("DELETE FROM signed_prekey_marks"); !strings.Contains(del, "spk_seq < ?") {
		t.Fatalf("only older marks may be deleted: %s", del)
	}
	// MUTATION: UPDATE ... SET retired_at is the old arrival-ordered retire.
	if strings.Contains(strings.Join(stmts, " "), "SET retired_at") {
		t.Fatalf("a pair is deleted, not retired by arrival: %v", stmts)
	}
}

func TestPublish_aLateOlderRotationIsRefusedAndWritesNothing(t *testing.T) {
	// The mark stands at 5; a redelivery of rotation 3 arrives.
	out := publish(t, signedBody("spk-3", 3), markRows("spk-5", 5), "")

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, "spk_seq_stale") {
		t.Fatalf("want the stale refusal, got %s", out)
	}
	if !strings.Contains(out, `"high_water":5`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("the refusal is final and names the mark it lost to, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a refused rotation commits nothing, ran %v", oh.Host.TxOps)
	}
}

func TestPublish_aRaceLostInsideTheCommitIsTheSameRefusal(t *testing.T) {
	// The pre-check saw no mark; between it and the commit another publish took
	// the number. The commit's own read-back says so.
	out := publish(t, signedBody("spk-2", 2), noMark, commit(0, "spk-9", 2))

	if !strings.Contains(out, "spk_seq_stale") || !strings.Contains(out, `"high_water_id":"spk-9"`) {
		t.Fatalf("want the stale refusal naming the winner, got %s", out)
	}
}

func TestPublish_aRetryOfAnAcceptedPairRepeatsTheOriginalAnswer(t *testing.T) {
	// The ack was lost; the outbox sends the same pair again. Nothing changes
	// (the compare-and-set inserts nothing) and the original moment is repeated.
	out := publish(t, signedBody("spk-2", 2), markRows("spk-2", 2), commit(0, "spk-2", 2))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"spk_published":false`) {
		t.Fatalf("a retry is deduped, not refused, got %s", out)
	}
	if !strings.Contains(out, `"spk_accepted_at":"`+acceptedAt+`"`) {
		t.Fatalf("a retry repeats the first acceptance moment, got %s", out)
	}
}

func TestPublish_aNumberBelowOneIsRefusedAsMalformed(t *testing.T) {
	out := publish(t, signedBody("spk-0", 0), noMark, "")
	if !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("spk_seq 0 is not a rotation number, got %s", out)
	}
}

func TestPublish_aOneTimePrekeyOnlyPublishTouchesNoMark(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{callerRows, credentialed, `[{"n":0}]`}
	oh.Host.TxResults = []string{oh.TxAuto}

	out := oh.RunMain(t, main, `{"device_id":"ios-a","created_at":"2026-10-30T00:00:00.000Z",`+
		`"one_time_prekeys":[{"opk_id":"opk-1","x25519_opk_pub":"x","mlkem_opk_pub":"m","pool":"msg"}]}`)

	if !strings.Contains(out, `"ok":true`) || strings.Contains(out, "spk_") {
		t.Fatalf("a replenishment says nothing of the signed prekey, got %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, " "), "signed_prekey_marks") {
		t.Fatalf("a replenishment must not touch the mark")
	}
}

// The publish that fills a device's pools forgets that it was woken for
// a low one, in the same commit — so a later fall wakes it again. After the keys
// (the statement reads the pools they leave), outside their count.
func TestPublish_aReplenishmentClearsTheWakeNoteInItsOwnCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{callerRows, credentialed, `[{"n":0}]`}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, `{"device_id":"ios-a","created_at":"2026-10-30T00:00:00.000Z",`+
		`"one_time_prekeys":[{"opk_id":"opk-1","x25519_opk_pub":"x","mlkem_opk_pub":"m","pool":"msg"},`+
		`{"opk_id":"opk-2","x25519_opk_pub":"x","mlkem_opk_pub":"m","pool":"msg"}]}`)

	// MUTATION: the note left standing — the device is never woken for a pool
	// again, after its first.
	ops := oh.CommitWith(t, "INSERT OR IGNORE INTO user_one_time_prekeys", "DELETE FROM prekey_low_wake")
	last := ops[len(ops)-1]
	if !strings.Contains(last.SQL, "DELETE FROM prekey_low_wake") {
		t.Fatalf("the note goes after the keys it reads, got %s", last.SQL)
	}
	// Each pool against its own mark, the client's.
	if got := oh.ArgsOf(ops, "DELETE FROM prekey_low_wake"); got != "[[user-1 ios-a user-1 ios-a 20 user-1 ios-a 10]]" {
		t.Fatalf("both pools are judged against their marks; got %s", got)
	}
}

// A publish of a signed prekey alone adds no key: the note has nothing to be
// judged on, and stays.
func TestPublish_aSignedPrekeyOnlyPublishLeavesTheWakeNote(t *testing.T) {
	out := publish(t, signedBody("spk-2", 2), markRows("spk-1", 1), commit(1, "spk-2", 2))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want an accepted pair, got %s", out)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, " "), "prekey_low_wake") {
		t.Fatal("a rotation fills no pool and must not forget a wake")
	}
}

// The largest publish the function accepts — a signed prekey and 90 one-time
// keys — is 96 statements with the note's removal: under the host's 100, which
// refuses a longer commit for good (TOO_MANY_STATEMENTS).
func TestPublish_theLargestPublishStaysUnderTheHostsStatementCap(t *testing.T) {
	keys := make([]string, 0, 90)
	for i := 0; i < 90; i++ {
		keys = append(keys, `{"opk_id":"opk-`+itoa(i)+`","x25519_opk_pub":"x","mlkem_opk_pub":"m","pool":"msg"}`)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{callerRows, credentialed, markRows("spk-1", 1), `[{"n":0}]`}
	oh.Host.TxResults = []string{oh.TxAuto}

	// What the host answers does not matter here (the scripted mark read-back is
	// absent): the commit was SENT, which a longer one would not have been.
	oh.RunMain(t, main, `{"device_id":"ios-a","created_at":"2026-10-30T00:00:00.000Z",`+
		`"signed_prekey":{"suite":1,"session_suites":2,"spk_id":"spk-2","spk_seq":2,"x25519_spk_pub":"x","mlkem_spk_pub":"m","device_sig":"s"},`+
		`"one_time_prekeys":[`+strings.Join(keys, ",")+`]}`)

	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("the commit is sent; DBTransaction refuses one over the cap before sending it: %v", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	if len(batch.Ops) != 96 {
		t.Fatalf("5 for the pair, 90 keys and the note's removal; got %d", len(batch.Ops))
	}
}

// A signed prekey carries the suite its device signed it under (migration 0172). One that names none, or one this build cannot read, is
// refused by that name — final, with nothing written — and never worded as a
// malformed request or stored for a peer to trip over.
func TestPublish_aSuiteThatIsNotKnownIsRefusedByName(t *testing.T) {
	for suiteJSON, reason := range map[string]string{`"suite":0,`: "no_suite", ``: "no_suite", `"suite":9,`: "unsupported_suite"} {
		body := strings.Replace(signedBody("spk-2", 2), `"suite":1,`, suiteJSON, 1)
		out := publish(t, body, noMark, "")
		if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%q: want a refusal named %s, got %s", suiteJSON, reason, out)
		}
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: nothing may be written, got %v", suiteJSON, oh.Host.TxOps)
		}
	}
}

func TestPublish_theSuiteIsStoredBesideThePair(t *testing.T) {
	publish(t, signedBody("spk-2", 2), markRows("spk-1", 1), commit(1, "spk-2", 2))
	var stored string
	for _, s := range statementsOf(t) {
		if strings.HasPrefix(s, "INSERT OR IGNORE INTO user_signed_prekeys") {
			stored = s
		}
	}
	if !strings.Contains(stored, "created_at, suite, session_suites)") {
		t.Fatalf("the pair is stored with its suite and its session suites, got %q", stored)
	}
}

// The set a signed prekey advertises (anchat-prekey-v5,
// migration 0290). A set that names nothing — 0, or the key absent — and a set
// naming no suite this build knows are refused by name, final, with nothing
// written: a peer would refuse the pair, and the device would be unreachable
// behind a prekey the server took. MUTATION: removing the RequireSessionSuites
// call in main makes every case here publish.
func TestPublish_anAdvertisedSetThatIsZeroOrUnknownIsRefusedByName(t *testing.T) {
	for setJSON, reason := range map[string]string{
		`"session_suites":0,`:     "no_session_suites",
		``:                        "no_session_suites",
		`"session_suites":4,`:     "unsupported_session_suites",
		`"session_suites":32768,`: "unsupported_session_suites",
		`"session_suites":65536,`: "unsupported_session_suites",
		`"session_suites":-2,`:    "unsupported_session_suites",
	} {
		body := strings.Replace(signedBody("spk-2", 2), `"session_suites":3,`, setJSON, 1)
		out := publish(t, body, noMark, "")
		if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%q: want a refusal named %s, got %s", setJSON, reason, out)
		}
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: nothing may be written, got %v", setJSON, oh.Host.TxOps)
		}
	}
}

// The set is stored exactly as the device signed it, beside the suite: the
// server picks nothing out of it and verifies nothing. MUTATION:
// storing spk.Suite (or a constant) in its place fails here.
func TestPublish_theAdvertisedSetIsStoredAsSent(t *testing.T) {
	for _, set := range []int{1, 2, 3} {
		body := strings.Replace(signedBody("spk-2", 2), `"session_suites":3,`, `"session_suites":`+itoa(set)+`,`, 1)
		out := publish(t, body, markRows("spk-1", 1), commit(1, "spk-2", 2))
		if !strings.Contains(out, `"ok":true`) {
			t.Fatalf("set %d names known suites, got %s", set, out)
		}
		args := storedPairArgs(t)
		// (user_id, device_id, spk_id, x25519_spk_pub, mlkem_spk_pub, device_sig, created_at, suite, session_suites, …)
		if got, _ := args[8].(float64); int(got) != set {
			t.Fatalf("set %d: stored %v", set, args[8])
		}
	}
}

// storedPairArgs is the arguments of the signed prekey's insert in the commit.
func storedPairArgs(t *testing.T) []interface{} {
	t.Helper()
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.DBOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatal(err)
		}
		for _, op := range batch.Ops {
			if strings.HasPrefix(op.SQL, "INSERT OR IGNORE INTO user_signed_prekeys") {
				return op.Args
			}
		}
	}
	t.Fatal("the pair was not stored")
	return nil
}
