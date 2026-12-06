//go:build !wasip1

// archivekey.link stores a member's own links between archive keys of one
// conversation. The server cannot open or forge the sealed bytes, so every rule
// here is about what a server CAN see: whose row it is, from which device, in
// which conversation, of which size. The commit's own SQL — the guard and the
// upsert — is executed on real rows in tests/specs/archivekey-link-sql.test.ts.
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
	isMember = `[{"c":1}]`
	noMember = `[]`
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

// Three archive key ids, newest first, and three sealed links, of the exact sizes.
var (
	keyC, keyB, keyA          = b64(keyIDBytes, 3), b64(keyIDBytes, 2), b64(keyIDBytes, 1)
	sealedX, sealedY, sealedZ = b64(sealedBytes, 4), b64(sealedBytes, 5), b64(sealedBytes, 6)
)

func linkOf(key, prev, sealed string) body {
	return body{"key_id": key, "prev_key_id": prev, "sealed": sealed}
}

// linkBody: one link of conversation g-1, key B sealed under key C.
func linkBody(over body) string {
	m := body{"nonce": "n-1", "sender_device_id": "pixel-b", "conversation_id": "g-1",
		"links": []body{linkOf(keyC, keyB, sealedX)}}
	for k, v := range over {
		m[k] = v
	}
	raw, _ := json.Marshal(m)
	return string(raw)
}

// script: a finished caller, no record of the write, its membership of the
// conversation, and the standing of the device the request names.
func script(device, membership string) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, membership}
	oh.Host.BatchResults = []string{device}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestLink_linksAreOneCommitHoldingTheCallersRowsAndTheRecordAndTellNobody(t *testing.T) {
	script(registeredDev, isMember)

	out := oh.RunMain(t, main, linkBody(body{"links": []body{linkOf(keyC, keyB, sealedX), linkOf(keyB, keyA, sealedY)}}))

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(oh.Host.TxOps[len(oh.Host.TxOps)-1], `json_object('stored'`) {
		t.Fatalf("two stored; got %s", out)
	}
	// MUTATION: a home topic — the answer carries a seq and a link becomes an event other members can time.
	if strings.Contains(out, "server_seq") {
		t.Fatalf("a link has no topic and so no seq; got %s", out)
	}
	if n := len(oh.WriteTxs(t)); n != 1 {
		t.Fatalf("one commit; got %d", n)
	}
	ops := oh.CommitWith(t, "INSERT INTO archive_key_links", "INSERT INTO idempotency_log")
	// MUTATION: the account taken from the request — a member files rows under another member's name.
	got := oh.ArgsOf(ops, "INSERT INTO archive_key_links")
	if !strings.HasPrefix(got, "[[g-1 "+keyC+" "+keyB+" user-1 "+sealedX+" archivekey.link:") ||
		!strings.Contains(got, "[g-1 "+keyB+" "+keyA+" user-1 "+sealedY+" archivekey.link:") {
		t.Fatalf("each link: the conversation, the newer key, the older, the caller, the sealed bytes, then the record's key; got %.200s", got)
	}
	put := oh.SQLOf(ops, "INSERT INTO archive_key_links")
	// MUTATION: written where the guard refused it.
	if !strings.Contains(put, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("a link is written only where the guard held")
	}
	// MUTATION: a plain insert — a link sealed again fails on the key and the whole commit with it.
	// MUTATION: the conflict target without the account — a member's link replaces another member's.
	if !strings.Contains(put, "ON CONFLICT(conversation_id, key_id, prev_key_id, user_id) DO UPDATE SET sealed = excluded.sealed") {
		t.Fatal("a link replaces the caller's own row for the pair, and no other")
	}
	// MUTATION: an event, an owed copy or a push — every member is told when a member's device was online.
	for _, never := range []string{"next_seq = next_seq + 1", "INSERT INTO fanout_owed", "SELECT ?, (SELECT next_seq FROM event_seq"} {
		if oh.SQLOf(ops, never) != "" {
			t.Fatalf("a link tells nobody; the commit holds %s", never)
		}
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is published; got %v", oh.Host.Publishes)
	}
	// The record a retry is answered from keeps no sealed bytes.
	if rec := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); strings.Contains(rec, sealedX) || strings.Contains(rec, sealedY) {
		t.Fatalf("the write's record holds no link: %.200s", rec)
	}
	for _, line := range oh.Host.Logs {
		if strings.Contains(line, sealedX) || strings.Contains(line, keyC) || strings.Contains(line, keyB) {
			t.Fatalf("no sealed bytes and no key id in a log line: %s", line)
		}
	}
}

func TestLink_theGuardJudgesTheMembershipTheConversationAndTheBudgetInTheCommit(t *testing.T) {
	script(registeredDev, isMember)
	oh.RunMain(t, main, linkBody(nil))

	ops := oh.CommitWith(t, "INSERT INTO archive_key_links", "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// The guard itself is what the record's `applied` is computed from: the text
	// before the first CASE, which is where the seq and the answer begin. (The
	// refusal further on repeats two of its terms; they prove nothing about it.)
	guardSQL := record[:strings.Index(record, "CASE WHEN")]
	// MUTATION: a term left out of the guard — the read before the commit is then the only judge, and a member removed between the two still writes.
	for name, term := range map[string]string{
		"a current member":           "WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL",
		"an accepted one":            oh.AcceptedMemberSQL,
		"a conversation that stands": "FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL",
		"the caller's rows there":    "(SELECT COUNT(*) FROM archive_key_links WHERE conversation_id = ? AND user_id = ?)",
		"plus the pairs not held":    "FROM json_each(?) AS asked\n\t      WHERE NOT EXISTS (SELECT 1 FROM archive_key_links held",
		"inside the bound":           "<= ?",
	} {
		if !strings.Contains(guardSQL, term) {
			t.Fatalf("the guard holds %s; got %s", name, guardSQL)
		}
	}
	args := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	// The guard's arguments, bound three times (applied, seq, answer): the member in
	// the conversation, the conversation, then the budget — the caller's rows there,
	// the request's pairs, the caller's rows again, the bound.
	// MUTATION: the budget counted for another account or conversation — one member's rows close the group to the rest.
	guard := "g-1 user-1 g-1 g-1 user-1 [[\"" + keyC + "\",\"" + keyB + "\"]] g-1 user-1 2048 "
	if strings.Count(args, guard) != 3 {
		t.Fatalf("the guard is bound to the caller in the conversation named, with the request's pairs and the bound; got %s", args)
	}
	// The refusal is built from the state it is refused on: the membership first,
	// a conversation that ended told the same way, then the budget with its bound.
	// MUTATION: the budget named first — someone who is not a member learns how full a group's table is.
	// MUTATION: one refusal for every fact — a device over its budget takes itself for removed and drops the group.
	rest := record
	for _, name := range []string{"'not_a_participant'", "CASE WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND deleted_at IS NULL)",
		"'not_a_participant'", "'RATE_LIMITED'", "'link_budget'", "'max', 2048"} {
		i := strings.Index(rest, name)
		if i < 0 {
			t.Fatalf("the refusals are named in order; %s is missing or out of place in %s", name, record)
		}
		rest = rest[i+len(name):]
	}
	if strings.Count(record, "'AUTH_FORBIDDEN'") != 2 || !strings.Contains(record, "'retryable', json('false')") {
		t.Fatalf("not a participant twice (no membership, no conversation), each final; got %s", record)
	}
	if maxRowsPerMember != 2048 {
		t.Fatalf("the bound the refusal spells is the bound the guard binds; got %d", maxRowsPerMember)
	}
}

func TestLink_someoneWhoIsNotAMemberIsRefusedByNameAndWritesNothing(t *testing.T) {
	script(registeredDev, noMember)

	out := oh.RunMain(t, main, linkBody(nil))

	// MUTATION: the membership not asked — anyone with an account files rows into any group.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+oh.ReasonNotAParticipant+`"`) ||
		strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("not a participant, by name, final, nothing written; got %s %v", out, oh.Host.TxOps)
	}
	// The membership asked is the caller's own, in the conversation named.
	asked := false
	for _, q := range oh.Host.Queries {
		asked = asked || (q.Query == oh.ParticipationSQL && q.Args == `["g-1","user-1"]`)
	}
	if !asked {
		t.Fatalf("the caller's membership of g-1; got %v", oh.Host.Queries)
	}
}

func TestLink_aMembershipThatCouldNotBeReadIsRetryableNeverARefusal(t *testing.T) {
	script(registeredDev, ``)
	out := oh.RunMain(t, main, linkBody(nil))
	// MUTATION: a failed read taken for "not a member" — the device settles and never files the link.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}

func TestLink_aCommitTheGuardRefusedAnswersItsRefusalAndIsFinal(t *testing.T) {
	// The read before the commit saw a member; the commit found otherwise.
	script(registeredDev, isMember)
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, linkBody(nil))

	// MUTATION: a refused commit answered as stored — the device settles a link that is not there.
	if strings.Contains(out, `"ok":true`) || strings.Contains(out, `"retryable":true`) || !strings.Contains(out, `"ok":false`) {
		t.Fatalf("the commit's refusal, final; got %s", out)
	}
}

func TestLink_aRequestMadeAlreadyIsAnsweredAsItWasThoughItsBytesWereSealedAgain(t *testing.T) {
	recorded := func(over body) string {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished,
			oh.RecordedRow(t, requestKey{"user-1", "n-1", "g-1", []pair{{keyB, keyA}, {keyC, keyB}}}, true, 0, `{"result":{"stored":2}}`),
			oh.NothingOwed}
		return oh.RunMain(t, main, linkBody(over))
	}

	// The retry sealed again and lists its links in another order: same request.
	out := recorded(body{"links": []body{linkOf(keyC, keyB, sealedZ), linkOf(keyB, keyA, sealedZ)}})
	// MUTATION: the digest over the sealed bytes — the resealed retry is another request and the write is lost.
	// MUTATION: the pairs not sorted — the same links in another order are another request.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"stored":2`) || oh.Wrote() {
		t.Fatalf("answered as it first was, writes nothing; got %s", out)
	}
	// Answered before the device or the membership is asked about.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a made write reads no standing; got %v", oh.Host.TxOps)
	}

	// MUTATION: the digest over the account and the nonce alone — one nonce stands for links it never stored.
	for name, over := range map[string]body{
		"other pairs":          {"links": []body{linkOf(keyC, keyA, sealedX), linkOf(keyB, keyA, sealedY)}},
		"another conversation": {"conversation_id": "g-2", "links": []body{linkOf(keyC, keyB, sealedX), linkOf(keyB, keyA, sealedY)}},
	} {
		if out := recorded(over); strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"CONFLICT"`) || oh.Wrote() {
			t.Fatalf("%s under the same nonce is another request; got %s", name, out)
		}
	}
}

func TestLink_whatIsNotALinkIsRefusedByNameBeforeAnythingIsRead(t *testing.T) {
	// 44 characters that decode, but not canonically: the pad's spare bits set.
	loose := keyA[:keyIDChars-2] + string(nextBase64(keyA[keyIDChars-2])) + "="
	nine := make([]body, 9)
	for i := range nine {
		nine[i] = linkOf(b64(keyIDBytes, byte(10+i)), keyA, sealedX)
	}
	one := func(l body) string { return linkBody(body{"links": []body{l}}) }
	cases := []struct {
		name   string
		body   string
		reason string
	}{
		{"no conversation", linkBody(body{"conversation_id": ""}), "conversation_id_required"},
		{"no device", linkBody(body{"sender_device_id": nil}), "sender_device_id_required"},
		{"an empty device", linkBody(body{"sender_device_id": ""}), "sender_device_id_required"},
		{"no links", linkBody(body{"links": []body{}}), "links_required"},
		{"links absent", linkBody(body{"links": nil}), "links_required"},
		// MUTATION: no bound — one call writes any number of rows, past what a commit holds.
		{"nine links", linkBody(body{"links": nine}), "links_required"},
		{"a newer key id of 31 bytes", one(linkOf(b64(31, 1), keyB, sealedX)), "link_key_id_malformed"},
		{"an older key id of 33 bytes", one(linkOf(keyC, b64(33, 1), sealedX)), "link_key_id_malformed"},
		{"a key id not base64", one(linkOf(strings.Repeat("!", keyIDChars), keyB, sealedX)), "link_key_id_malformed"},
		{"a key id not canonical", one(linkOf(keyC, loose, sealedX)), "link_key_id_malformed"},
		{"an empty key id", one(linkOf(keyC, "", sealedX)), "link_key_id_malformed"},
		// MUTATION: a key linked to itself let through — the table's CHECK fails the commit, and the device retries it for ever.
		{"a key linked to itself", one(linkOf(keyC, keyC, sealedX)), "link_same_key"},
		// MUTATION: the length not exact — a row's size tells rows apart.
		{"sealed one byte short", one(linkOf(keyC, keyB, b64(sealedBytes-1, 4))), "link_sealed_malformed"},
		{"sealed one byte long", one(linkOf(keyC, keyB, b64(sealedBytes+1, 4))), "link_sealed_malformed"},
		{"sealed empty", one(linkOf(keyC, keyB, "")), "link_sealed_malformed"},
		{"sealed not base64", one(linkOf(keyC, keyB, strings.Repeat("!", sealedChars))), "link_sealed_malformed"},
		{"sealed url-safe base64", one(linkOf(keyC, keyB, strings.Repeat("-", sealedChars))), "link_sealed_malformed"},
		{"sealed with a line break", one(linkOf(keyC, keyB, sealedX[:sealedChars-4]+"\n"+sealedX[sealedChars-3:])), "link_sealed_malformed"},
		// MUTATION: a pair named twice let through — the second statement overwrites the first in one commit and `stored` counts both.
		{"one pair twice", linkBody(body{"links": []body{linkOf(keyC, keyB, sealedX), linkOf(keyC, keyB, sealedY)}}), "link_repeated"},
		{"the second link at fault", linkBody(body{"links": []body{linkOf(keyC, keyB, sealedX), linkOf(keyB, keyA, "x")}}), "link_sealed_malformed"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(registeredDev, isMember)
			out := oh.RunMain(t, main, c.body)
			if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"`+c.reason+`"`) ||
				len(oh.Host.Queries) != 0 || oh.Wrote() {
				t.Fatalf("refused as %s before anything is read; got %s after %v", c.reason, out, oh.Host.Queries)
			}
			if c.reason == "links_required" && !strings.Contains(out, `"max":8`) {
				t.Fatalf("the bound is told; got %s", out)
			}
		})
	}
	// No nonce: the write has no key.
	script(registeredDev, isMember)
	if out := oh.RunMain(t, main, linkBody(body{"nonce": ""})); !strings.Contains(out, `"reason":"request_key_required"`) || oh.Wrote() {
		t.Fatalf("a write needs its key; got %s", out)
	}
	// The sizes themselves: 489 bytes are 652 characters with no pad, 32 are 44.
	if len(sealedX) != sealedChars || strings.HasSuffix(sealedX, "=") || len(keyA) != keyIDChars {
		t.Fatalf("the fixtures are of the exact sizes; got %d and %d", len(sealedX), len(keyA))
	}
	// Eight links are a request like any other, one statement each.
	script(registeredDev, isMember)
	if out := oh.RunMain(t, main, linkBody(body{"links": nine[:8]})); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("eight links are stored; got %s", out)
	}
	if n := strings.Count(oh.WriteTxs(t)[0], "INSERT INTO archive_key_links"); n != 8 {
		t.Fatalf("one statement per link; got %d", n)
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

func TestLink_onlyAFinishedAccountFromADeviceThatStands(t *testing.T) {
	// An unfinished signup.
	script(registeredDev, isMember)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := oh.RunMain(t, main, linkBody(nil)); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || oh.Wrote() {
		t.Fatalf("an unfinished account files nothing: %s", out)
	}
	// A device waiting for approval holds no key of the account it has not joined.
	script(pendingDev, isMember)
	if out := oh.RunMain(t, main, linkBody(nil)); !strings.Contains(out, `"DEVICE_PENDING"`) || oh.Wrote() {
		t.Fatalf("a pending device writes nothing: %s", out)
	}
	// A removed device.
	// MUTATION: the device's standing not asked — a removed phone whose session still works keeps filing links.
	script(revokedDev, isMember)
	if out := oh.RunMain(t, main, linkBody(nil)); !strings.Contains(out, `"DEVICE_REVOKED"`) || oh.Wrote() {
		t.Fatalf("a removed device writes nothing: %s", out)
	}
	// The standing asked is the named device's, for the caller's account.
	script(registeredDev, isMember)
	oh.RunMain(t, main, linkBody(nil))
	// (The fake records a read batch beside the commits: the first is the standing's.)
	if len(oh.Host.TxOps) != 2 || !strings.Contains(oh.Host.TxOps[0], `"pixel-b"`) || !strings.Contains(oh.Host.TxOps[0], `"user-1"`) ||
		strings.Contains(oh.Host.TxOps[0], `"kind":"exec"`) {
		t.Fatalf("one standing read, of the device named, for the caller, then the commit; got %v", oh.Host.TxOps)
	}
}

func TestLink_aFailedCommitIsAnErrorNeverAStoredLink(t *testing.T) {
	script(registeredDev, isMember)
	oh.Host.TxResults = []string{`{"error":"database is locked"}`}
	out := oh.RunMain(t, main, linkBody(nil))
	if strings.Contains(out, `"ok":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit stores nothing; got %s", out)
	}
}

// The per-key bound is each link's own condition, inside its insert — never a
// refusal of the write. Executed on rows in tests/specs/archivekey-link-sql.test.ts.
func TestLink_eachLinkIsHeldToThePerKeyBoundInItsOwnInsert(t *testing.T) {
	script(registeredDev, isMember)
	out := oh.RunMain(t, main, linkBody(nil))

	ops := oh.CommitWith(t, "INSERT INTO archive_key_links")
	put, args := oh.SQLOf(ops, "INSERT INTO archive_key_links"), oh.ArgsOf(ops, "INSERT INTO archive_key_links")
	// MUTATION: the bound moved into the guard — one over-bound pair refuses the
	// seven good ones beside it, and the device stops filing for good.
	if !strings.Contains(out, `"ok":true`) || strings.Contains(oh.GuardOf(ops), "h.key_id = ?") {
		t.Fatalf("the bound is no refusal of the write; got %s", out)
	}
	// MUTATION: the count not keyed on the newer key and the caller, or the held
	// pair not exempt.
	if !strings.Contains(put, "h.prev_key_id = ? AND h.user_id = ?") ||
		!strings.Contains(put, "h.key_id = ? AND h.user_id = ?) < ?") ||
		!strings.Contains(args, "g-1 "+keyC+" "+keyB+" user-1 g-1 "+keyC+" user-1 8]") {
		t.Fatalf("each link counts the caller's rows under its newer key, against 8; got %s %.400s", put, args)
	}
}
