//go:build !wasip1

// group-card.publish stores one member's sealed card key for one public group. The
// server cannot read or forge the sealed bytes, so every rule here is about what a
// server CAN see: whose row it is, from which device, in which conversation, of
// which size, at which epoch, over which stored row. The commit's own SQL — the
// guard, each refusal built from the state it was refused on, the upsert and the
// delete — is executed on real rows in tests/specs/group-card-publish-sql.test.ts.
package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"user-1","is_active":1}]`
	// The standing of the device the request names, bound to the caller's session.
	registeredDev = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
	pendingDev    = `{"results":[{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"status":"pending"}]},{"rows":[]},{"rows":[]}]}`
	revokedDev    = `{"results":[{"rows":[{"device_id":"pixel-b","lapsed":0}]},{"rows":[{"device_id":"pixel-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
)

type body map[string]interface{}

func b64(n int, seed byte) string {
	raw := make([]byte, n)
	for i := range raw {
		raw[i] = byte(i)*7 + seed
	}
	return base64.StdEncoding.EncodeToString(raw)
}

// Two archive key ids and two sealed cards, of the exact sizes.
var (
	keyA, keyB       = b64(keyIDBytes, 1), b64(keyIDBytes, 2)
	sealedA, sealedB = b64(sealedBytes, 3), b64(sealedBytes, 4)
)

func cardOf(key string, epoch int, sealed string) body {
	return body{"archive_key_id": key, "profile_epoch": epoch, "sealed": sealed}
}

func at(key string, epoch int) body { return body{"archive_key_id": key, "profile_epoch": epoch} }

// publishBody: a first card for group g-1 at epoch 1 under key A, over no row.
func publishBody(over body) string {
	m := body{"user_id": "user-1", "nonce": "n-1", "sender_device_id": "pixel-b", "conversation_id": "g-1",
		"expected": nil, "card": cardOf(keyA, 1, sealedA)}
	for k, v := range over {
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return string(raw)
}

// without is publishBody with one field absent (not null).
func without(field string) string {
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(publishBody(nil)), &m)
	delete(m, field)
	raw, _ := json.Marshal(m)
	return string(raw)
}

// stands is the read before the commit: a member of a group, whether its card may
// stand there, the profile at `profileEpoch`, and the stored row (key "" for none).
func stands(member, group, mayStand, profileEpoch int, key string, cardEpoch int) string {
	row := map[string]interface{}{"member": member, "group_only": group, "may_stand": mayStand,
		"profile_epoch": profileEpoch, "archive_key_id": nil, "card_epoch": cardEpoch}
	if key != "" {
		row["archive_key_id"] = key
	}
	raw, _ := json.Marshal([]interface{}{row})
	return string(raw)
}

// script: a finished caller, no record of the write, where things stand, and the
// standing of the device the request names.
func script(device, position string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, position}
	oh.Host.BatchResults = []string{device}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestPublish_aCardIsOneCommitHoldingTheRowAndItsRecordAndTellsNobody(t *testing.T) {
	script(registeredDev, stands(1, 1, 1, 1, "", 0))

	out := oh.RunMain(t, main, publishBody(nil))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"stored":true`) {
		t.Fatalf("stored; got %s", out)
	}
	// MUTATION: a home topic — the answer carries a seq and a card write becomes an event other members can time.
	if strings.Contains(out, "server_seq") {
		t.Fatalf("a card has no topic and so no seq; got %s", out)
	}
	if n := len(oh.WriteTxs(t)); n != 1 {
		t.Fatalf("one commit; got %d", n)
	}
	ops := oh.CommitWith(t, "INSERT INTO group_card_keys", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO group_card_keys"); !strings.HasPrefix(got, "[[g-1 user-1 "+keyA+" 1 "+sealedA+" group-card.publish:") {
		t.Fatalf("the conversation, the account, the key id, the epoch, the sealed bytes, then the record's key; got %.120s", got)
	}
	put := oh.SQLOf(ops, "INSERT INTO group_card_keys")
	// MUTATION: written where the guard refused it.
	if !strings.Contains(put, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the card is written only where the guard held")
	}
	// MUTATION: a plain insert — the second card of a member fails on the key instead of replacing the first.
	if !strings.Contains(put, "ON CONFLICT(conversation_id, user_id) DO UPDATE") {
		t.Fatal("a card replaces the row that stands")
	}
	// No seq of a home topic, no event of its own, nothing owed. (Every commit ends
	// with the statements that append what it owes; this one owes nothing.)
	// MUTATION: an event, an owed copy or a push — every member is told when a member's device was online.
	for _, never := range []string{"next_seq = next_seq + 1", "INSERT INTO fanout_owed", "SELECT ?, (SELECT next_seq FROM event_seq"} {
		if oh.SQLOf(ops, never) != "" {
			t.Fatalf("a card write tells nobody; the commit holds %s", never)
		}
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is published; got %v", oh.Host.Publishes)
	}
	// The record a retry is answered from keeps no sealed bytes.
	if rec := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); strings.Contains(rec, sealedA) {
		t.Fatalf("the write's record holds no card: %.200s", rec)
	}
	for _, line := range oh.Host.Logs {
		if strings.Contains(line, sealedA) || strings.Contains(line, keyA) {
			t.Fatalf("no sealed bytes and no key id in a log line: %s", line)
		}
	}
}

func TestPublish_theGuardJudgesMembershipGroupVisibilityEpochAndTheStoredRowInTheCommit(t *testing.T) {
	script(registeredDev, stands(1, 1, 1, 3, keyA, 2))

	out := oh.RunMain(t, main, publishBody(body{"expected": at(keyA, 2), "card": cardOf(keyB, 3, sealedB)}))

	if !strings.Contains(out, `"stored":true`) {
		t.Fatalf("stored; got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO group_card_keys", "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: a term left out of the guard — the read before the commit is then the only judge, and a member removed, hidden or rotated between the two still writes.
	for name, term := range map[string]string{
		"a current accepted member":   "FROM conversation_participants\n\t                WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL",
		"a group that stands":         "conversation_type = 'GROUP' AND deleted_at IS NULL",
		"no room":                     "NOT EXISTS (SELECT 1 FROM group_rooms WHERE conversation_id = ?)",
		"not hidden, or shown":        oh.CardMayStandSQL("?", "?"),
		"the profile's current epoch": "COALESCE((SELECT epoch FROM profiles WHERE user_id = ?), 0) = ?",
		"the row the writer read":     "archive_key_id || ':' || profile_epoch FROM group_card_keys",
	} {
		if !strings.Contains(record, term) {
			t.Fatalf("the guard holds %s; got %s", name, record)
		}
	}
	// The guard's arguments, as the record's insert first binds them: the member,
	// the group twice, whether the card may stand (hidden, then shown), the profile
	// and its epoch, the stored row and the mark of what the writer read.
	want := "[[group-card.publish:"
	args := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	guard := "g-1 user-1 g-1 g-1 user-1 user-1 g-1 g-1 user-1 g-1 g-1 user-1 g-1 g-1 user-1 3 g-1 user-1 " + keyA + ":2 "
	if !strings.HasPrefix(args, want) || strings.Count(args, guard) != 3 {
		t.Fatalf("the guard is bound three times (applied, seq, answer) with its facts in order; got %s", args)
	}
	// The refusal is built from the state it is refused on: membership first, then
	// each fact under its own name.
	// MUTATION: one refusal for every fact — a hidden member's device and a stale one cannot tell which they are.
	order := []string{"'not_a_participant'", "'group_only'", "'card_hidden'", "'card_epoch'", "'card_changed'"}
	last := -1
	for _, name := range order {
		i := strings.Index(record, name)
		if i < 0 || i < last {
			t.Fatalf("the refusals are named in order %v; %s is missing or out of place in %s", order, name, record)
		}
		last = i
	}
	for _, detail := range []string{"'current_epoch'", "'current'"} {
		if !strings.Contains(record, detail) {
			t.Fatalf("the refusal carries %s; got %s", detail, record)
		}
	}
}

func TestPublish_takingTheCardDownDeletesOnlyTheCallersRowOverWhatItRead(t *testing.T) {
	// Hidden here, and the profile has moved on: neither stops a row coming down.
	script(registeredDev, stands(1, 1, 0, 9, keyA, 2))

	out := oh.RunMain(t, main, publishBody(body{"expected": at(keyA, 2), "card": nil}))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"stored":false`) {
		t.Fatalf("taken down; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM group_card_keys", "INSERT INTO idempotency_log")
	del := oh.SQLOf(ops, "DELETE FROM group_card_keys")
	// MUTATION: the delete scoped to the conversation alone — every member's card goes.
	if !strings.Contains(del, "WHERE conversation_id = ? AND user_id = ? AND EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)") {
		t.Fatalf("the caller's row in that conversation, only where the guard held; got %s", del)
	}
	if got := oh.ArgsOf(ops, "DELETE FROM group_card_keys"); !strings.HasPrefix(got, "[[g-1 user-1 group-card.publish:") {
		t.Fatalf("the conversation and the account; got %s", got)
	}
	if oh.SQLOf(ops, "INSERT INTO group_card_keys") != "" {
		t.Fatal("a take-down stores nothing")
	}
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the put's guard on a take-down — a hidden member can never take its own row down.
	for _, never := range []string{"ghost_trail_enabled", "FROM profiles"} {
		if strings.Contains(record, never) {
			t.Fatalf("a take-down is not judged by visibility or epoch; its guard reads %s", never)
		}
	}
	// MUTATION: no compare-and-set on a take-down — a device that read an old row deletes its sibling's new card.
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); strings.Count(got, "g-1 user-1 g-1 g-1 g-1 user-1 "+keyA+":2 ") != 3 {
		t.Fatalf("the take-down's guard: the member, the group, the stored row it read; got %s", got)
	}
}

func TestPublish_takingDownARowThatIsNotThereIsDone(t *testing.T) {
	script(registeredDev, stands(1, 1, 1, 1, "", 0))

	out := oh.RunMain(t, main, publishBody(body{"card": nil}))

	// MUTATION: a take-down of nothing refused — the device retries a row that is already gone, for ever.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"stored":false`) {
		t.Fatalf("no row and none expected is done; got %s", out)
	}
}

func TestPublish_aStaleWriterIsToldWhereThingsStandAndWritesNothing(t *testing.T) {
	cases := []struct {
		name     string
		position string
		body     string
		wants    []string
	}{
		{"not a member", stands(0, 1, 1, 1, "", 0), publishBody(nil),
			[]string{`"AUTH_FORBIDDEN"`, `"reason":"not_a_participant"`}},
		// MUTATION: the membership asked second — a stranger learns that a conversation is a room.
		{"not a member of a room: the membership is named first", stands(0, 0, 0, 0, "", 0), publishBody(nil),
			[]string{`"AUTH_FORBIDDEN"`, `"reason":"not_a_participant"`}},
		{"a room, or a group that ended", stands(1, 0, 1, 1, "", 0), publishBody(nil),
			[]string{`"VALIDATION_FAILED"`, `"reason":"group_only"`}},
		// MUTATION: the visibility not asked — a member hidden by Ghost Trail is named by its row.
		{"hidden in this group", stands(1, 1, 0, 1, "", 0), publishBody(nil),
			[]string{`"CONFLICT"`, `"reason":"card_hidden"`}},
		// MUTATION: the epoch not compared — a device behind its sibling's rotation puts the old key back.
		{"a key of an epoch the profile left", stands(1, 1, 1, 4, "", 0), publishBody(nil),
			[]string{`"CONFLICT"`, `"reason":"card_epoch"`, `"current_epoch":4`}},
		{"no profile at all", stands(1, 1, 1, 0, "", 0), publishBody(nil),
			[]string{`"CONFLICT"`, `"reason":"card_epoch"`, `"current_epoch":0`}},
		// MUTATION: a conflict without the row — the writer cannot decide again without another read.
		{"a row stands where the writer read none", stands(1, 1, 1, 1, keyB, 1), publishBody(nil),
			[]string{`"CONFLICT"`, `"reason":"card_changed"`, `"current":{"archive_key_id":"` + keyB + `","profile_epoch":1}`}},
		{"the row moved to another key", stands(1, 1, 1, 1, keyB, 1), publishBody(body{"expected": at(keyA, 1)}),
			[]string{`"reason":"card_changed"`, `"archive_key_id":"` + keyB + `"`}},
		{"the row moved to another epoch", stands(1, 1, 1, 2, keyA, 2),
			publishBody(body{"expected": at(keyA, 1), "card": cardOf(keyA, 2, sealedA)}),
			[]string{`"reason":"card_changed"`, `"profile_epoch":2`}},
		{"the row the writer read is gone", stands(1, 1, 1, 1, "", 0), publishBody(body{"expected": at(keyA, 1)}),
			[]string{`"reason":"card_changed"`, `"current":null`}},
		{"a take-down over a row that moved", stands(1, 1, 1, 1, keyB, 1), publishBody(body{"expected": at(keyA, 1), "card": nil}),
			[]string{`"reason":"card_changed"`, `"archive_key_id":"` + keyB + `"`}},
		{"a take-down by someone who is not a member", stands(0, 1, 1, 1, "", 0), publishBody(body{"card": nil}),
			[]string{`"AUTH_FORBIDDEN"`, `"reason":"not_a_participant"`}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(registeredDev, c.position)
			out := oh.RunMain(t, main, c.body)
			for _, want := range c.wants {
				if !strings.Contains(out, want) {
					t.Fatalf("want %s in %s", want, out)
				}
			}
			if strings.Contains(out, `"retryable":true`) || oh.Wrote() {
				t.Fatalf("a final refusal that writes nothing; got %s %v", out, oh.Host.TxOps)
			}
		})
	}
}

func TestPublish_theReadBeforeTheCommitAsksAboutThisAccountInThisConversation(t *testing.T) {
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	oh.RunMain(t, main, publishBody(nil))

	var read oh.SQLCall
	for _, q := range oh.Host.Queries {
		if q.Query == standingSQL {
			read = q
		}
	}
	// MUTATION: an argument out of place — the visibility of the conversation id, read as an account, is "not hidden".
	if read.Args != `["g-1","user-1","g-1","g-1","user-1","user-1","g-1","g-1","user-1","g-1","g-1","user-1","g-1","g-1","user-1","g-1","user-1","g-1","user-1"]` {
		t.Fatalf("the membership, the group, whether the card may stand, the profile, the stored row twice; got %s", read.Args)
	}
}

func TestPublish_aCommitTheGuardRefusedAnswersItsRefusalAndIsFinal(t *testing.T) {
	// The read before the commit saw a member; the commit found otherwise.
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, publishBody(nil))

	// MUTATION: a refused commit answered as stored — the device settles a card that is not there.
	if strings.Contains(out, `"ok":true`) || strings.Contains(out, `"retryable":true`) {
		t.Fatalf("the commit's refusal, final; got %s", out)
	}
}

func TestPublish_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, requestKey{UserID: "user-1", Nonce: "n-1"}, true, 0, `{"result":{"stored":true}}`),
		oh.NothingOwed}

	// The retry sealed again: other bytes, same nonce.
	out := oh.RunMain(t, main, publishBody(body{"card": cardOf(keyA, 1, sealedB)}))

	// MUTATION: the digest over the whole request — the resealed retry is request_key_reused and the write is lost.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"stored":true`) || oh.Wrote() {
		t.Fatalf("answered as it first was, writes nothing; got %s", out)
	}
	// And it is answered before the device or the membership is asked about: a
	// write that landed is done even if its device was removed since.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a made write reads no standing; got %v", oh.Host.TxOps)
	}
}

func TestPublish_whatIsNotACardIsRefusedByName(t *testing.T) {
	short := b64(sealedBytes-1, 3)
	long := b64(sealedBytes+1, 3)
	// 568 characters that decode, but not canonically: the pad's spare bits set.
	loose := sealedA[:sealedChars-2] + string(nextBase64(sealedA[sealedChars-2])) + "="
	cases := []struct {
		name   string
		body   string
		reason string
	}{
		{"no account", publishBody(body{"user_id": ""}), "user_id_required"},
		{"no conversation", publishBody(body{"conversation_id": ""}), "conversation_id_required"},
		{"no device", without("sender_device_id"), "sender_device_id_required"},
		{"no nonce", publishBody(body{"nonce": ""}), "request_key_required"},
		// MUTATION: an absent card read as null — a request that lost a field takes the row down.
		{"card absent", without("card"), "card_required"},
		{"expected absent", without("expected"), "expected_required"},
		{"card not an object", publishBody(body{"card": "x"}), "card_malformed"},
		{"expected not an object", publishBody(body{"expected": 7}), "expected_malformed"},
		// MUTATION: the length not exact — a row's size tells rows apart.
		{"sealed one byte short", publishBody(body{"card": cardOf(keyA, 1, short)}), "card_sealed_malformed"},
		{"sealed one byte long", publishBody(body{"card": cardOf(keyA, 1, long)}), "card_sealed_malformed"},
		{"sealed empty", publishBody(body{"card": cardOf(keyA, 1, "")}), "card_sealed_malformed"},
		{"sealed not base64", publishBody(body{"card": cardOf(keyA, 1, strings.Repeat("!", sealedChars))}), "card_sealed_malformed"},
		{"sealed url-safe base64", publishBody(body{"card": cardOf(keyA, 1, strings.Repeat("-", sealedChars-1)+"=")}), "card_sealed_malformed"},
		{"sealed not canonical", publishBody(body{"card": cardOf(keyA, 1, loose)}), "card_sealed_malformed"},
		{"key id of 31 bytes", publishBody(body{"card": cardOf(b64(31, 1), 1, sealedA)}), "card_key_id_malformed"},
		{"key id of 33 bytes", publishBody(body{"card": cardOf(b64(33, 1), 1, sealedA)}), "card_key_id_malformed"},
		{"key id not base64", publishBody(body{"card": cardOf(strings.Repeat("!", keyIDChars), 1, sealedA)}), "card_key_id_malformed"},
		{"epoch 0", publishBody(body{"card": cardOf(keyA, 0, sealedA)}), oh.ProfileRefusedEpochOutOfRange},
		{"epoch past 32 bits", publishBody(body{"card": cardOf(keyA, maxEpoch+1, sealedA)}), oh.ProfileRefusedEpochOutOfRange},
		{"expected key id malformed", publishBody(body{"expected": at("short", 1)}), "expected_malformed"},
		{"expected epoch 0", publishBody(body{"expected": at(keyA, 0)}), "expected_malformed"},
		{"expected epoch past 32 bits", publishBody(body{"expected": at(keyA, maxEpoch+1)}), "expected_malformed"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(registeredDev, stands(1, 1, 1, 1, "", 0))
			out := oh.RunMain(t, main, c.body)
			if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"`+c.reason+`"`) || oh.Wrote() {
				t.Fatalf("refused as %s and nothing written; got %s", c.reason, out)
			}
		})
	}
	// The sizes themselves: 425 bytes are 568 characters ending in one pad, 32 are 44.
	if len(sealedA) != sealedChars || !strings.HasSuffix(sealedA, "=") || strings.HasSuffix(sealedA, "==") || len(keyA) != keyIDChars {
		t.Fatalf("the fixtures are of the exact sizes; got %d and %d", len(sealedA), len(keyA))
	}
	// The largest epoch is a card like any other.
	script(registeredDev, stands(1, 1, 1, maxEpoch, "", 0))
	if out := oh.RunMain(t, main, publishBody(body{"card": cardOf(keyA, maxEpoch, sealedA)})); !strings.Contains(out, `"stored":true`) {
		t.Fatalf("epoch 2^32-1 is in range; got %s", out)
	}
}

// nextBase64 is another base64 character whose high four bits equal c's and
// whose low two (the bits a two-byte tail does not use) are set: the same bytes,
// spelled a second way.
func nextBase64(c byte) byte {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	i := strings.IndexByte(alphabet, c)
	return alphabet[(i&^3)|((i&3)+1)&3]
}

func TestPublish_onlyTheAccountItselfAFinishedOneFromADeviceThatStands(t *testing.T) {
	// Another account's card.
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	if out := oh.RunMain(t, main, publishBody(body{"user_id": "user-2"})); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || oh.Wrote() {
		t.Fatalf("not the caller's account: %s", out)
	}
	// An unfinished signup.
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || oh.Wrote() {
		t.Fatalf("an unfinished account publishes nothing: %s", out)
	}
	// A device waiting for approval holds no key of the account it has not joined.
	script(pendingDev, stands(1, 1, 1, 1, "", 0))
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"DEVICE_PENDING"`) || oh.Wrote() {
		t.Fatalf("a pending device writes nothing: %s", out)
	}
	// A removed device.
	// MUTATION: the device's standing not asked — a removed phone whose session still works keeps publishing.
	script(revokedDev, stands(1, 1, 1, 1, "", 0))
	if out := oh.RunMain(t, main, publishBody(nil)); !strings.Contains(out, `"DEVICE_REVOKED"`) || oh.Wrote() {
		t.Fatalf("a removed device writes nothing: %s", out)
	}
	// The standing asked is the named device's, for the caller's account.
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	oh.RunMain(t, main, publishBody(nil))
	// (The fake records a read batch beside the commits: the first is the standing's.)
	if len(oh.Host.TxOps) != 2 || !strings.Contains(oh.Host.TxOps[0], `"pixel-b"`) || !strings.Contains(oh.Host.TxOps[0], `"user-1"`) ||
		strings.Contains(oh.Host.TxOps[0], `"kind":"exec"`) {
		t.Fatalf("one standing read, of the device named, for the caller, then the commit; got %v", oh.Host.TxOps)
	}
}

func TestPublish_aStandingThatCouldNotBeReadIsRetryableNeverARefusal(t *testing.T) {
	script(registeredDev, ``)
	out := oh.RunMain(t, main, publishBody(nil))
	// MUTATION: a failed read taken for "not a member" — the device settles and never publishes.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}

func TestPublish_aFailedCommitIsAnErrorNeverAStoredCard(t *testing.T) {
	script(registeredDev, stands(1, 1, 1, 1, "", 0))
	oh.Host.TxResults = []string{`{"error":"database is locked"}`}
	out := oh.RunMain(t, main, publishBody(nil))
	if strings.Contains(out, `"ok":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit stores nothing; got %s", out)
	}
}
