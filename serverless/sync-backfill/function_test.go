//go:build !wasip1

// The first read a new device makes serves forward-secret history only from
// that device's registration — and a public group's history in
// full, on every device.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// rows answers one read of the snapshot. EVERY read carries the tips of the
// topics whose state it holds first, in its own batch, so
// every answer leads with them: none here.
func rows(v string) string { return tippedAt(`[]`, v) }

// plain answers a read made by a shared helper that carries no tips.
func plain(v string) string { return `{"results":[{"rows":` + v + `,"error":""}]}` }

// tipped is `rows`, named where the tips are the point.
func tipped(v string) string { return rows(v) }

// tippedAt is `tipped` with the tips the read saw.
func tippedAt(tips, v string) string {
	return `{"results":[{"rows":` + tips + `,"error":""},{"rows":` + v + `,"error":""}]}`
}

// rows2 answers a batch of two reads (after its tips).
func rows2(a, b string) string {
	return `{"results":[{"rows":[],"error":""},{"rows":` + a + `,"error":""},{"rows":` + b + `,"error":""}]}`
}

// exceptionsBatch is the place of the privacy exceptions' batch among page 0's
// batches: subscriptions, settings, notices, the suspension, then it.
const exceptionsBatch = 4

// exceptionsAnswer answers that batch: its tips, the caller's exceptions, and
// the conversations where the caller's own row still stands.
func exceptionsAnswer(tips, exceptions, list string) string {
	return `{"results":[{"rows":` + tips + `,"error":""},{"rows":` + exceptions + `,"error":""},{"rows":` + list + `,"error":""}]}`
}

// fillPage0 answers page 0's batches with nothing, up to `n` in all.
func fillPage0(n int) {
	for i := len(oh.Host.BatchResults); i < n; i++ {
		r := rows(`[]`)
		if i == exceptionsBatch {
			r = exceptionsAnswer(`[]`, `[]`, `[]`)
		}
		oh.Host.BatchResults = append(oh.Host.BatchResults, r)
	}
}

// script: a second page (no page-0 state gathers) holding two
// public groups, for a device its account has not removed.
func script() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"g-private"},{"conversation_id":"g-public"}]`),
		tipped(`[]`), // participants
		tipped(`[{"conversation_id":"g-private"},` +
			`{"conversation_id":"g-public"}]`),
	}
}

// messageQueryArgs returns the args of the recent-messages read for one conversation.
func messageQueryArgs(t *testing.T, conversationID string) []interface{} {
	t.Helper()
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []struct {
				SQL  string        `json:"sql"`
				Args []interface{} `json:"args"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if strings.Contains(op.SQL, "SELECT "+oh.MessageColumns+" FROM messages") &&
				len(op.Args) > 0 && op.Args[0] == conversationID {
				return op.Args
			}
		}
	}
	t.Fatalf("no recent-messages read for %s", conversationID)
	return nil
}

// An archive conversation is served whole, to every device: nothing floors the
// recent-messages read, which is the conversation and the limit and nothing else
// (the join and device floors left the server with the private groups).
func TestBackfill_aPublicGroupKeepsItsWholeHistory(t *testing.T) {
	script()
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	args := messageQueryArgs(t, "g-public")
	// MUTATION: a floor argument back - a private group's rule on a server that holds none.
	if len(args) != 2 {
		t.Fatalf("the read takes the conversation and the limit only; got %v", args)
	}
	for _, raw := range oh.Host.TxOps {
		// The members' rows name their join floor; it floors nothing there.
		if strings.Contains(raw, "AS last_seen_mention_at") {
			continue
		}
		for _, gone := range []string{"join_seq", "crypto_model", "server_timestamp >="} {
			if strings.Contains(raw, gone) {
				t.Fatalf("%s is read no more: %s", gone, raw)
			}
		}
	}
}

func TestBackfill_aClientThatDoesNotSayWhichDeviceIsRefused(t *testing.T) {
	script()
	ack := oh.RunMain(t, main, `{"cursor":1}`)
	if !strings.Contains(ack, "VALIDATION_FAILED") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want a refusal before any history is read; got %s", ack)
	}
}

// messagesReadFor reports whether the recent-messages read ran for one
// conversation.
func messagesReadFor(conversationID string) bool {
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []struct {
				SQL  string        `json:"sql"`
				Args []interface{} `json:"args"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if strings.Contains(op.SQL, "FROM messages") && len(op.Args) > 0 && op.Args[0] == conversationID {
				return true
			}
		}
	}
	return false
}

// An invitee or a join requester still PENDING in a group is listed
// but handed none of its messages; a conversation whose floor was not read is
// served nothing.
func TestBackfill_servesMessagesOnlyToMembersWhoseRowWasRead(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"g-invited"},` +
			`{"conversation_id":"g-member"},{"conversation_id":"g-unread"}]`),
		tipped(`[]`), // participants
		tipped(`[` +
			`{"conversation_id":"g-invited","acceptance_status":"PENDING"},` +
			`{"conversation_id":"g-member","acceptance_status":"ACCEPTED"}]`),
	}
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	// MUTATION: no acceptance check — the invitee holds the group's messages
	// before it ever accepted.
	if messagesReadFor("g-invited") {
		t.Fatal("a pending group invitee is handed no messages")
	}
	if !messagesReadFor("g-member") {
		t.Fatal("a member is served")
	}
	// MUTATION: a missing floor read as 0 — the whole history served.
	if messagesReadFor("g-unread") {
		t.Fatal("a conversation whose floor was not read is served nothing")
	}
}

// The shared profile topic is gone: page 0's
// tips name the account's own topics and nothing every account shares — and
// the profile, whose state the snapshot does not carry, at its pruned mark
// alone, never at its newest event,
// and the page carries no `users` set — a profile is pulled, as a ciphertext,
// for the accounts the device is related to.
func TestBackfill_page0HasNoSharedProfileTopicAndNoUsersSet(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	fillPage0(12)
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)

	watermarkSeen := false
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []struct {
				SQL  string        `json:"sql"`
				Args []interface{} `json:"args"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if strings.Contains(op.SQL, "MAX(seq) AS max_seq FROM events") {
				watermarkSeen = true
				// The args of the mark-only half, the last, are the topics read at
				// their mark alone.
				markOnly := 0
				if strings.Contains(op.SQL, "pruned_through > 0") {
					markOnly = strings.Count(op.SQL[strings.LastIndex(op.SQL, "UNION ALL"):], "?")
				}
				for i, a := range op.Args {
					s, _ := a.(string)
					// MUTATION: the shared topic seeded again.
					if !strings.HasPrefix(s, "user/user-1/") {
						t.Fatalf("a tip names a topic that is not the account's own: %v", a)
					}
					// MUTATION: the profile read at its newest event.
					if i < len(op.Args)-markOnly && strings.HasSuffix(s, "/profile") {
						t.Fatalf("a tip names the profile's newest event, whose state the snapshot does not carry: %v", op.Args)
					}
				}
			}
			// MUTATION: the page reads profile columns again.
			if strings.Contains(op.SQL, "FROM users u WHERE u.user_id IN") {
				t.Fatalf("the page reads co-participants' users rows: %s", op.SQL)
			}
		}
	}
	if !watermarkSeen {
		t.Fatalf("page 0 reads no tips; batches: %v", oh.Host.TxOps)
	}
	if strings.Contains(out, `"users"`) {
		t.Fatalf("the page carries a users set: %s", out)
	}
}

// Call history is the device's own. No page reads a call row,
// and page 0 carries none of the old call-history keys.
func TestBackfill_page0CarriesNoCallHistory(t *testing.T) {
	got := page0Calls(t)
	for _, raw := range oh.Host.TxOps {
		// MUTATION: the call-history read restored — a table 0247 dropped.
		if strings.Contains(raw, "call_history") {
			t.Fatalf("no read of a call-history table: %s", raw)
		}
	}
	for _, k := range []string{"call_history", "call_history_cleared_before", "call_history_hidden"} {
		if _, present := got[k]; present {
			t.Fatalf("page 0 carries no %s; got %v", k, got)
		}
	}
}

// page0Calls runs page 0 with every batch empty and returns the page's result.
func page0Calls(t *testing.T) map[string]interface{} {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	fillPage0(12)
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	var ack struct {
		Result map[string]interface{} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &ack); err != nil {
		t.Fatalf("decode %s: %v", out, err)
	}
	return ack.Result
}

// pageZeroWith runs page 0 with every batch empty except the one that reads the
// caller's privacy exceptions, which answers `answer`. It returns the
// raw ack and the index of that batch among the batches sent, with the index of
// the feed's watermark.
func pageZeroWith(t *testing.T, answer string) (ack string, exceptionsAt, watermarkAt int) {
	t.Helper()
	prepare := func() {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{
			`[{"user_id":"user-1"}]`,
			`[{"revoked":0}]`,
		}
	}
	prepare()
	fillPage0(12)
	oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	exceptionsAt, watermarkAt = -1, -1
	for i, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM conversation_privacy_exceptions WHERE user_id = ?") {
			exceptionsAt = i
			watermarkAt = feedTipFirst(raw, "FROM conversation_privacy_exceptions", i)
			// Weak consistency (the leader) is the absence of the key: the
			// watermark it is read against is a leader read too.
			if strings.Contains(raw, `"consistency"`) {
				t.Fatalf("the exceptions are read at the leader, got %s", raw)
			}
		}
	}
	if exceptionsAt < 0 {
		t.Fatalf("page 0 reads the caller's privacy exceptions; batches %v", oh.Host.TxOps)
	}
	prepare()
	fillPage0(12)
	oh.Host.BatchResults[exceptionsAt] = answer
	return oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`), exceptionsAt, watermarkAt
}

// A device whose feed cursor fell behind the retention window
// (or a new one) learns the exceptions from the snapshot.
func TestBackfill_page0CarriesTheCallersPrivacyExceptions(t *testing.T) {
	row := `{"conversation_id":"conv-1","user_id":"user-1","ghost_trail_exempt":1,"voice_mask_exempt":0,"wallet_cloak_exempt":0,` +
		`"updated_at":"2026-10-01T10:00:00.000Z","member_seq":5}`

	ack, exceptionsAt, watermarkAt := pageZeroWith(t, exceptionsAnswer(`[]`, `[`+row+`]`, `[]`))

	// MUTATION: the key left out of the page.
	var out struct {
		Result struct {
			Exceptions []map[string]interface{} `json:"privacy_exceptions"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &out); err != nil {
		t.Fatalf("decode %s: %v", ack, err)
	}
	if len(out.Result.Exceptions) != 1 || out.Result.Exceptions[0]["conversation_id"] != "conv-1" ||
		out.Result.Exceptions[0]["member_seq"] != float64(5) {
		t.Fatalf("page 0 carries the caller's exception rows whole; got %s", ack)
	}
	// MUTATION: read without the feed's tip first in its batch - the cursor
	// could pass a change this read did not see, never replayed.
	if exceptionsAt < watermarkAt {
		t.Fatalf("the exceptions are read with the feed's tip first (exceptions at %d)", exceptionsAt)
	}
}

func TestBackfill_noExceptionsIsAnEmptyListNotAnAbsentKey(t *testing.T) {
	ack, _, _ := pageZeroWith(t, exceptionsAnswer(`[]`, `[]`, `[]`))

	// "None" and "not read" are two answers: the client reconciles on the key.
	if !strings.Contains(ack, `"privacy_exceptions":[]`) {
		t.Fatalf("an account with no exceptions says so; got %s", ack)
	}
}

func TestBackfill_aStoreThatAnswersNoRowsAsNullStillSaysNone(t *testing.T) {
	// rqlite answers a read that found nothing with `"rows": null` as readily
	// as `[]`; decoded, that is a nil slice, which marshals as null - and null
	// is what the client reads as "not carried".
	ack, _, _ := pageZeroWith(t, `{"results":[{"rows":[],"error":""},{"rows":null,"error":""},{"rows":null,"error":""}]}`)

	// MUTATION: the nil not turned into an empty list.
	if !strings.Contains(ack, `"privacy_exceptions":[]`) {
		t.Fatalf("no rows is an empty list, never null; got %s", ack)
	}
}

func TestBackfill_aFailedExceptionsReadFailsThePage(t *testing.T) {
	ack, _, _ := pageZeroWith(t, `{"results":[{"rows":[],"error":""},{"rows":[],"error":"no such table"},{"rows":[],"error":""}]}`)

	// MUTATION: the error swallowed - the page settles on an empty list that is
	// not the server's, and the one-shot done marker is set on it.
	// (How retryable it is is AckDBError's classification of the failure.)
	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"STORAGE_ERROR"`) || strings.Contains(ack, "privacy_exceptions") {
		t.Fatalf("a failed read fails the page; got %s", ack)
	}
}

func TestBackfill_laterPagesCarryNoExceptions(t *testing.T) {
	script()
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "conversation_privacy_exceptions") {
			t.Fatalf("the user-global set is read on page 0 only; got %s", raw)
		}
	}
}

// THE CONVERSATIONS WHERE THE CALLER'S OWN ROW STILL STANDS. Page 0 states
// them whole, so a device closes its own request or invitation the list leaves
// out: ids the pages already serve the same caller, and nothing else.

// ownOpenOf decodes the page's list, and whether the key is there at all.
func ownOpenOf(t *testing.T, ack string) ([]string, bool) {
	t.Helper()
	var out struct {
		Result map[string]json.RawMessage `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &out); err != nil {
		t.Fatalf("decode %s: %v", ack, err)
	}
	raw, ok := out.Result["own_open_conversations"]
	if !ok {
		return nil, false
	}
	var list []string
	if string(raw) == "null" {
		t.Fatalf("the list is never null; got %s", ack)
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("decode the list %s: %v", raw, err)
	}
	return list, true
}

func TestBackfill_page0StatesTheConversationsTheCallersRowStandsIn_withTheFeedTipFirst(t *testing.T) {
	ack, at, watermarkAt := pageZeroWith(t,
		exceptionsAnswer(`[]`, `[]`, `[{"conversation_id":"g-asked"},{"conversation_id":"g-member"}]`))
	list, ok := ownOpenOf(t, ack)
	// MUTATION: the key left out of the page.
	if !ok || len(list) != 2 || list[0] != "g-asked" || list[1] != "g-member" {
		t.Fatalf("page 0 states the conversations the caller's row stands in; got %s", ack)
	}
	// MUTATION: read in a batch of its own — at the leader or not, apart from
	// the feed's tip.
	raw := oh.Host.TxOps[at]
	if !strings.Contains(raw, "SELECT cp.conversation_id") || at < watermarkAt {
		t.Fatalf("the list is read in the exceptions' batch, the feed's tip first; got %s", raw)
	}
	// MUTATION: consistency "none" — a follower that has not applied a close
	// would name a row the device then keeps; one that has not applied an
	// approval would leave one out. pageZeroWith holds the batch to the leader.
	var batch struct {
		Ops []struct {
			SQL  string        `json:"sql"`
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(raw), &batch); err != nil {
		t.Fatal(err)
	}
	op := batch.Ops[len(batch.Ops)-1]
	// One column, for the caller only, over the rows the pages serve: whole,
	// with no order or bound of a page. (What it selects: the vectors, executed.)
	// MUTATION: the GROUP term dropped — every room too, toward the row cap.
	if !strings.HasPrefix(op.SQL, "SELECT cp.conversation_id\n") || strings.Contains(op.SQL, "LIMIT") ||
		!strings.HasSuffix(op.SQL, "AND c.conversation_type = 'GROUP'") ||
		len(op.Args) != 1 || op.Args[0] != "user-1" {
		t.Fatalf("one column, the caller's, unbounded; got %s %v", op.SQL, op.Args)
	}
}

func TestBackfill_noStandingRowIsAnEmptyListNotAnAbsentKey(t *testing.T) {
	// An account with no conversation: the empty page says so.
	ack, _, _ := pageZeroWith(t, exceptionsAnswer(`[]`, `[]`, `[]`))
	// MUTATION: nil served — "none" and "not said" the same answer.
	if list, ok := ownOpenOf(t, ack); !ok || len(list) != 0 {
		t.Fatalf("no standing row is an empty list on the empty page; got %s", ack)
	}
	// A store that answers no rows as null.
	ack, _, _ = pageZeroWith(t, `{"results":[{"rows":[],"error":""},{"rows":[],"error":""},{"rows":null,"error":""}]}`)
	if list, ok := ownOpenOf(t, ack); !ok || len(list) != 0 {
		t.Fatalf("null rows are an empty list; got %s", ack)
	}
	// And a page that holds conversations carries it too.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	fillPage0(5)
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		rows(`[{"conversation_id":"c1","backfill_caller_requests":0}]`),
		tipped(`[]`), // participants
		tipped(`[{"conversation_id":"c1","acceptance_status":"ACCEPTED"}]`),
	)
	ack = oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the page is served; got %s", ack)
	}
	if list, ok := ownOpenOf(t, ack); !ok || len(list) != 0 {
		t.Fatalf("a full page carries the list too; got %s", ack)
	}
}

func TestBackfill_aFailedReadOfTheListFailsThePage(t *testing.T) {
	ack, _, _ := pageZeroWith(t, `{"results":[{"rows":[],"error":""},{"rows":[],"error":""},{"rows":[],"error":"no such table"}]}`)
	// MUTATION: the failure swallowed — a page without the list, or with an
	// empty one the device would close every pending row on.
	if !strings.Contains(ack, `"ok":false`) || strings.Contains(ack, "own_open_conversations") {
		t.Fatalf("a failed read of the list fails the page; got %s", ack)
	}
}

func TestBackfill_laterPagesCarryNoList(t *testing.T) {
	script()
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: read on every page — a page that names only its own groups
	// would close the requests the other pages carry.
	if strings.Contains(out, "own_open_conversations") {
		t.Fatalf("the list is page 0's alone; got %s", out)
	}
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "SELECT cp.conversation_id") {
			t.Fatalf("a later page reads no list; got %s", raw)
		}
	}
}

// scriptWithOneMessage: a second page with one served conversation holding one
// message, the released-attachments read answering `released`. The batch reads,
// in the order the function makes them: conversations (each with its topic's
// tip), participants, floors, the conversation's messages, receipts, reactions,
// message pins, pinned bodies, THEN the released attachments.
func scriptWithOneMessage(released string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"c1"}]`),
		tipped(`[]`), // participants
		tipped(`[{"conversation_id":"c1","acceptance_status":"ACCEPTED"}]`),
		// the conversation's tip, then its messages (one batch)
		`{"results":[{"rows":[],"error":""},{"rows":[{"next_seq":12}],"error":""},` +
			`{"rows":[{"message_id":"m-1","conversation_id":"c1","sender_id":"user-2","created_seq":9}],"error":""}]}`,
		tipped(`[]`), // receipts
		tipped(`[]`), // reactions
		tipped(`[]`), // message pins
		tipped(`[]`), // pinned bodies
		released,
		tipped(`[]`), // group rooms
		plain(`[]`),  // the groups this caller administers: none
	}
}

// A device offline past the 7-day events log never sees
// `attachment.freed`; the snapshot carries what the network released on each
// message it serves, and an empty list where nothing was.
func TestBackfill_carriesWhatTheNetworkReleasedOnEachMessage(t *testing.T) {
	scriptWithOneMessage(rows(`[{"message_id":"m-1","attachment_id":"att-1","unpinned_at":1760000000000}]`))
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: the attach dropped — the device reads the attachment as pinned.
	if !strings.Contains(out, `"unpinned_attachments":[{"attachment_id":"att-1","unpinned_at":1760000000000}]`) {
		t.Fatalf("m-1 carries its released attachment; got %s", out)
	}
}

func TestBackfill_aFailedReleasedReadFailsThePageInsteadOfSayingNoneWereReleased(t *testing.T) {
	scriptWithOneMessage(``)
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: the error swallowed — the client sets its one-shot done marker
	// on a snapshot that says nothing was released.
	if !strings.Contains(out, `"ok":false`) || strings.Contains(out, `"m-1"`) {
		t.Fatalf("a snapshot without the released state is not served; got %s", out)
	}
}

// feedTipFirst is `at` when the batch `raw` reads the feed's tip before
// `marker` (the feed cursor is seeded at no more than what that read saw), and past it otherwise — so `at < watermarkAt` says "read
// without the feed's tip first".
func feedTipFirst(raw, marker string, at int) int {
	tip := strings.Index(raw, "MAX(seq) AS max_seq FROM events")
	if tip >= 0 && tip < strings.Index(raw, marker) && strings.Contains(raw, `"user/user-1/feed"`) {
		return at
	}
	return at + 1
}

// pageZeroReading runs page 0 with every batch empty except the one whose SQL
// holds `marker`, which answers `answer`. It returns the raw ack and the index
// of that batch among the batches sent, with the index of the feed's watermark.
func pageZeroReading(t *testing.T, marker, answer string) (ack string, at, watermarkAt int) {
	t.Helper()
	prepare := func() {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{
			`[{"user_id":"user-1"}]`,
			`[{"revoked":0}]`,
		}
	}
	prepare()
	fillPage0(12)
	oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	at, watermarkAt = -1, -1
	for i, raw := range oh.Host.TxOps {
		if strings.Contains(raw, marker) && at < 0 {
			at = i
			// Weak consistency (the leader) is the absence of the key.
			if strings.Contains(raw, `"consistency"`) {
				t.Fatalf("%s is read at the leader, got %s", marker, raw)
			}
			if !strings.Contains(raw, `"user-1"`) {
				t.Fatalf("%s is read for the caller only, got %s", marker, raw)
			}
			watermarkAt = feedTipFirst(raw, marker, i)
		}
	}
	if at < 0 {
		t.Fatalf("page 0 reads %q; batches %v", marker, oh.Host.TxOps)
	}
	prepare()
	fillPage0(12)
	oh.Host.BatchResults[at] = answer
	return oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`), at, watermarkAt
}

// Mutes, conversation pins, folders and backgrounds are the
// account's own sealed records, for every conversation, so no page reads or
// carries them; nor a DM, nor a person's block.
func TestBackfill_noPageReadsWhatLeftTheServerInW1(t *testing.T) {
	for _, cursor := range []string{"0", "1"} {
		scriptWithOneMessage(rows(`[]`))
		out := oh.RunMain(t, main, `{"cursor":`+cursor+`,"device_id":"ios-new"}`)
		// MUTATION: one of the reads restored — a table the server no longer has.
		for _, raw := range oh.Host.TxOps {
			// The one read that names a type names the groups, never a DM.
			raw = strings.ReplaceAll(raw, "c.conversation_type = 'GROUP'", "")
			for _, gone := range []string{"conversation_mutes", "conversation_pins", "conversation_folders",
				"conversation_folder_items", "conversation_backgrounds", "user_blocks", "conversation_type"} {
				if strings.Contains(raw, gone) {
					t.Fatalf("page %s reads %s: %s", cursor, gone, raw)
				}
			}
		}
		for _, key := range []string{`"mutes"`, `"pins"`, `"conversation_folders"`,
			`"conversation_folder_items"`, `"conversation_backgrounds"`} {
			if strings.Contains(out, key) {
				t.Fatalf("page %s carries %s: %s", cursor, key, out)
			}
		}
	}
}

// The Ghost Trail exceptions: a participant row carries its flag —
// the only place the flag can come from; a row without it hides an excepted
// member for good.
func TestBackfill_aPageCarriesEachMembersGhostTrailException(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"c1"}]`),
		tipped(`[{"participant_id":"p-1","conversation_id":"c1","user_id":"user-1","role":"MEMBER","ghost_trail_exempt":0,"server_seq":3},` +
			`{"participant_id":"p-2","conversation_id":"c1","user_id":"ann","role":"MEMBER","ghost_trail_exempt":1,"server_seq":5}]`),
		tipped(`[]`), // floors
		tipped(`[]`), // group rooms
		plain(`[]`),  // the groups this caller administers: none
	}

	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	var res struct {
		Result struct {
			Participants []map[string]interface{} `json:"participants"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode %s: %v", out, err)
	}
	flags := map[string]interface{}{}
	for _, p := range res.Result.Participants {
		flags[p["user_id"].(string)] = p["ghost_trail_exempt"]
	}
	// MUTATION: the page built from a column list without the flag, or the flag
	// dropped on the way out - every member reads as not excepted.
	if flags["ann"] != float64(1) || flags["user-1"] != float64(0) {
		t.Fatalf("each member is listed with its own flag, on and off told apart; got %s", out)
	}
}

// The snapshot states, per conversation, the interval of positions its
// messages cover; the device records it as held and opens the chat on it.
func TestBackfill_statesTheIntervalItsMessagesCover_fromTheStartWhenNotFull(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: no range — the device would hold m-1 contiguous with nothing.
	// MUTATION: to_seq the newest served (9) — 10..12 claimed missing.
	if !strings.Contains(out, `"message_ranges":{"c1":{"from_seq":0,"to_seq":12}}`) {
		t.Fatalf("c1 is covered from the start to its tip; got %s", out)
	}
}

func TestBackfill_aFullConversationStartsAtItsLowestServedPosition(t *testing.T) {
	// One message per conversation asked for; two are read (the probe).
	scriptWithOneMessage(rows(`[]`))
	oh.Host.BatchResults[3] = `{"results":[{"rows":[],"error":""},{"rows":[{"next_seq":30}],"error":""},` +
		`{"rows":[{"message_id":"m-2","conversation_id":"c1","sender_id":"user-2","created_seq":28},` +
		`{"message_id":"m-1","conversation_id":"c1","sender_id":"user-2","created_seq":9}],"error":""}]}`
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new","messages_per_conversation":1}`)
	// MUTATION: from 0 — "Start of conversation" over a history that goes on.
	if !strings.Contains(out, `"message_ranges":{"c1":{"from_seq":28,"to_seq":30}}`) {
		t.Fatalf("a full conversation is covered from its lowest served position; got %s", out)
	}
	if strings.Contains(out, `"m-1"`) {
		t.Fatalf("the probe row is not served; got %s", out)
	}
}

func TestBackfill_theNewestByPositionWithTheTipReadFirst(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	for _, raw := range oh.Host.TxOps {
		if !strings.Contains(raw, "FROM messages") || !strings.Contains(raw, "next_seq") {
			continue
		}
		// MUTATION: ORDER BY sent_at — the sender's clock, not the axis.
		if !strings.Contains(raw, "ORDER BY created_seq DESC") {
			t.Fatalf("the newest by position; got %s", raw)
		}
		// MUTATION: the tip read after the rows.
		if strings.Index(raw, "FROM event_seq") > strings.Index(raw, "FROM messages") {
			t.Fatalf("the tip first; got %s", raw)
		}
		return
	}
	t.Fatal("no messages batch was read")
}

// The cursor a snapshot seeds is never ahead of the rows it
// served. The tip used to be one leader read made before the state, which a
// lagging follower then served from an older moment: the device's cursor
// passed events the snapshot did not hold, and they were never pulled.
func cursorOf(t *testing.T, out, topic string) (uint64, bool) {
	t.Helper()
	var res struct {
		Result struct {
			TopicSeqs map[string]uint64 `json:"topic_tips"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode %s: %v", out, err)
	}
	v, ok := res.Result.TopicSeqs[topic]
	return v, ok
}

func TestBackfill_aLaggingFollowerLowersTheCursorToWhatItServed(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	// The conversation row and the membership reads saw the topic at 20; the
	// messages were read on a follower that had applied it only up to 9.
	oh.Host.BatchResults[0] = rows(`[{"conversation_id":"c1","backfill_topic_tip":20}]`)
	oh.Host.BatchResults[1] = tippedAt(`[{"topic":"conversation/c1","max_seq":20}]`, `[]`)
	oh.Host.BatchResults[2] = tippedAt(`[{"topic":"conversation/c1","max_seq":20}]`,
		`[{"conversation_id":"c1","acceptance_status":"ACCEPTED"}]`)
	oh.Host.BatchResults[3] = `{"results":[{"rows":[{"topic":"conversation/c1","max_seq":9}],"error":""},` +
		`{"rows":[{"next_seq":9}],"error":""},` +
		`{"rows":[{"message_id":"m-1","conversation_id":"c1","sender_id":"user-2","created_seq":9}],"error":""}]}`
	// Every later read (receipts, reactions, message pins, pinned bodies, rooms)
	// back at 20.
	for _, i := range []int{4, 5, 6, 7, 8, 9} {
		oh.Host.BatchResults[i] = tippedAt(`[{"topic":"conversation/c1","max_seq":20}]`, `[]`)
	}
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	cursor, ok := cursorOf(t, out, "conversation/c1")
	// MUTATION: the highest tip seeded (or a leader watermark read apart from
	// the rows) — the cursor at 20, events 10..20 never pulled.
	if !ok || cursor != 9 {
		t.Fatalf("the cursor stops at what the lagging read served (9); got %d (present %v): %s", cursor, ok, out)
	}
	// And the range the snapshot states stays within what that read saw.
	if !strings.Contains(out, `"message_ranges":{"c1":{"from_seq":0,"to_seq":9}}`) {
		t.Fatalf("the range ends at the messages read's own tip; got %s", out)
	}
	// The tip a conversation row was read with is not served as a column.
	if strings.Contains(out, "backfill_topic_tip") {
		t.Fatalf("the tip column is the function's, not the client's; got %s", out)
	}
}

func TestBackfill_everyConversationStateReadCarriesItsTipFirst(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	tables := []string{
		"AS last_seen_mention_at",
		"FROM conversation_participants p",
		"FROM event_seq WHERE topic",
		"FROM message_receipts",
		"FROM group_rooms",
	}
	for _, table := range tables {
		found := false
		for _, raw := range oh.Host.TxOps {
			at := strings.Index(raw, table)
			if at < 0 {
				continue
			}
			found = true
			tip := strings.Index(raw, "MAX(seq) AS max_seq FROM events")
			// MUTATION: a state read without its tip, or with the tip after it.
			if tip < 0 || tip > at {
				t.Fatalf("the read of %q carries its tip first; got %s", table, raw)
			}
			if !strings.Contains(raw, `"consistency":"none"`) {
				t.Fatalf("the tip and the rows at one consistency; got %s", raw)
			}
		}
		if !found {
			t.Fatalf("no read of %q", table)
		}
	}
	// MUTATION: the old leader watermark kept beside them — a tip from another node.
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "conversation/c1") && strings.Contains(raw, "MAX(seq)") &&
			!strings.Contains(raw, `"consistency":"none"`) {
			t.Fatalf("a conversation tip read apart from the state; got %s", raw)
		}
	}
}

func TestBackfill_aStateReadThatFailedSeedsNoConversationCursor(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	// The receipts read fails (swallowed, as before): what it would have carried
	// cannot be stepped over.
	oh.Host.BatchResults[4] = `{"results":[{"rows":[],"error":"boom"},{"rows":[],"error":""}]}`
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: the failure ignored — a cursor seeded past receipts never read.
	if _, ok := cursorOf(t, out, "conversation/c1"); ok {
		t.Fatalf("no cursor for a page whose state read failed; got %s", out)
	}
	// And said: the topics it covered are reported unread, so the client seeds
	// them nowhere even if another page read them whole.
	if !strings.Contains(out, `"topic_tips_unread":["conversation/c1","user/user-1/feed","user/user-1/requests"]`) {
		t.Fatalf("the failed read's topics are reported unread; got %s", out)
	}
}

// Page 0: each account topic is reported at the tip its OWN
// read saw — the feed at the lowest of the reads that carry it — and a topic
// the snapshot holds no state of is not reported at all.
func TestBackfill_page0ReportsEachAccountTopicAtItsOwnRead_aLaggingFollowerLowersIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	tip := func(topic string, seq int) string {
		return `[{"topic":"user/user-1/` + topic + `","max_seq":` + itoa(seq) + `}]`
	}
	oh.Host.BatchResults = []string{
		// subscriptions, then the test tier
		`{"results":[{"rows":` + tip("account", 9) + `,"error":""},{"rows":[],"error":""},{"rows":[],"error":""}]}`,
		tippedAt(tip("settings", 4), `[]`), // settings
		tippedAt(tip("account", 9), `[]`),  // system notices (leader)
		tippedAt(tip("account", 9), `[]`),  // the suspension (leader)
		// privacy exceptions and the list (leader): the feed's and the requests' tips
		exceptionsAnswer(`[{"topic":"user/user-1/feed","max_seq":30},{"topic":"user/user-1/requests","max_seq":6}]`, `[]`, `[]`),
		// The conversations read answered by a follower behind the leader.
		tippedAt(tip("feed", 12), `[]`),
	}
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	want := map[string]uint64{
		"user/user-1/account": 9, "user/user-1/settings": 4, "user/user-1/requests": 6,
		// MUTATION: the highest tip kept, or a leader watermark — 30.
		"user/user-1/feed": 12,
	}
	for topic, seq := range want {
		if got, ok := cursorOf(t, out, topic); !ok || got != seq {
			t.Fatalf("%s is reported at %d; got %d (present %v): %s", topic, seq, got, ok, out)
		}
	}
	// MUTATION: the old watermark's topics — profile, blocks — seeded
	// though no read of the snapshot holds their state.
	// Nor the calls topic: no group call is held.
	for _, topic := range []string{"profile", "blocks", "calls"} {
		if _, ok := cursorOf(t, out, "user/user-1/"+topic); ok {
			t.Fatalf("%s is not reported: the snapshot holds none of its state; got %s", topic, out)
		}
	}
	// And no read of any topic apart from the state it seeds for.
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "MAX(seq) AS max_seq FROM events") &&
			strings.Count(raw, `"kind":"query"`) < 2 {
			t.Fatalf("a tip read on its own, apart from any state: %s", raw)
		}
	}
}

// A later page with no conversations still reports the feed at what its
// conversations read saw, and nothing of page 0's account topics.
func TestBackfill_anEmptyLaterPageReportsTheFeedAtItsOwnRead(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{tippedAt(`[{"topic":"user/user-1/feed","max_seq":3}]`, `[]`)}
	out := oh.RunMain(t, main, `{"cursor":50,"device_id":"ios-new"}`)
	if got, ok := cursorOf(t, out, "user/user-1/feed"); !ok || got != 3 {
		t.Fatalf("the feed at 3; got %d (present %v): %s", got, ok, out)
	}
	if _, ok := cursorOf(t, out, "user/user-1/calls"); ok {
		t.Fatalf("a later page reads no calls, so reports none; got %s", out)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	out := ""
	for n > 0 {
		out = string(rune('0'+n%10)) + out
		n /= 10
	}
	return out
}

// The ban list is secret at the data level.
// The snapshot serves a group's bans only to its owner or admin, with the tip of
// the group's ADMINS topic read first in the same batch; a member's page carries
// no row, and says it states no list.
func administers(bans string) func() { return administersWith(bans, `[]`) }

// administersWith: the caller administers c1, whose bans are `bans` and whose
// open join requests are `requests` (one batch, after the admins
// topic's tip).
func administersWith(bans, requests string) func() {
	return func() {
		scriptWithOneMessage(rows(`[]`))
		n := len(oh.Host.BatchResults)
		oh.Host.BatchResults[n-1] = plain(`[{"conversation_id":"c1"}]`)
		oh.Host.BatchResults = append(oh.Host.BatchResults, rows2(bans, requests))
	}
}

func TestBackfill_feat1190_anAdminsPageCarriesTheBanListsOfItsGroups(t *testing.T) {
	administers(`[{"conversation_id":"c1","user_id":"user-9","banned_by":"admin-1","banned_at":1760000000000,"server_seq":5}]`)()

	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	// MUTATION: the key left out — a new admin device shows an empty list while
	// the server refuses the banned.
	if !strings.Contains(out, `"group_bans":[{"banned_at":1760000000000,"banned_by":"admin-1","conversation_id":"c1","server_seq":5,"user_id":"user-9"}]`) ||
		!strings.Contains(out, `"group_ban_lists":["c1"]`) {
		t.Fatalf("the page carries the ban list of c1 and says it states it; got %s", out)
	}
	// The list is read with the tip of the group's ADMINS topic first, on the
	// caller's own admin row (never the conversation's topic: a ban is not on it).
	found := false
	for _, raw := range oh.Host.TxOps {
		at := strings.Index(raw, "FROM group_bans")
		if at < 0 {
			continue
		}
		found = true
		tip := strings.Index(raw, "MAX(seq) AS max_seq FROM events")
		// MUTATION: the bans read without its tip, or the tip after it.
		if tip < 0 || tip > at || !strings.Contains(raw, "group/c1/admins") ||
			!strings.Contains(raw, "me.role IN ('OWNER', 'ADMIN')") {
			t.Fatalf("the ban read carries the admins topic's tip first and the caller's admin row; got %s", raw)
		}
	}
	if !found {
		t.Fatal("an admin's page reads the bans")
	}
	if !strings.Contains(out, `"group/c1/admins":`) {
		t.Fatalf("the admins topic's cursor is reported for the device to seed; got %s", out)
	}
}

func TestBackfill_feat1190_aMembersPageCarriesNoBanRow(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	// MUTATION: bans served to a caller who administers nothing — a member's
	// device holds the list.
	if !strings.Contains(out, `"group_bans":[]`) || !strings.Contains(out, `"group_ban_lists":[]`) {
		t.Fatalf("a member is served no row and no list; got %s", out)
	}
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM group_bans") {
			t.Fatalf("a member's page never reads the bans; got %s", raw)
		}
	}
}

func TestBackfill_feat1190_anUnreadListIsNoKey(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.Host.BatchResults = oh.Host.BatchResults[:len(oh.Host.BatchResults)-1]
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: [] for a read that failed — the device replaces its list with
	// nothing and forgets every ban.
	if strings.Contains(out, `"group_bans"`) || strings.Contains(out, `"group_ban_lists"`) ||
		!strings.Contains(out, `"ok":true`) {
		t.Fatalf("a read that failed leaves both keys out and the page whole; got %s", out)
	}
}

// A pending join request is admins-only data, as a ban is. The
// participants read leaves other people's requests out for every caller; an
// owner's or admin's page carries the open ones of its groups in their own list,
// read in the bans' batch after the admins' topic's tip.
func TestBackfill_bug1218_theParticipantsReadLeavesOutOtherPeoplesRequests(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	found := false
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if !strings.Contains(op.SQL, oh.ParticipantColumnsFor("p")) {
				continue
			}
			found = true
			// MUTATION: the filter dropped — every member's device stores other
			// people's requests; or the caller not bound — their own goes too.
			if !strings.Contains(op.SQL, oh.NotOthersJoinRequestSQL("p")) ||
				op.Args[len(op.Args)-1] != "user-1" {
				t.Fatalf("the participants read leaves out other people's requests, the caller's kept: %s %v", op.SQL, op.Args)
			}
		}
	}
	if !found {
		t.Fatal("no participants read")
	}
}

func TestBackfill_bug1218_anAdminsPageStatesTheOpenRequestsOfItsGroups(t *testing.T) {
	administersWith(`[]`, `[{"participant_id":"p-9","conversation_id":"c1","user_id":"user-9","role":"MEMBER",`+
		`"acceptance_status":"PENDING","joined_at":"t","left_at":null,"invited_by":null,"requested_by":"user-9","server_seq":7}]`)()

	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	// MUTATION: the key left out — a new or recovered admin device, or one
	// promoted while it was away, never learns a request older than the week the
	// admins' topic keeps.
	if !strings.Contains(out, `"group_join_requests":[{"acceptance_status":"PENDING","conversation_id":"c1"`) ||
		!strings.Contains(out, `"join_request_lists":["c1"]`) {
		t.Fatalf("the page carries c1's open requests and says it states them; got %s", out)
	}
	found := false
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		at := -1
		for i, op := range batch.Ops {
			if strings.Contains(op.SQL, "p.participant_id, p.conversation_id, p.user_id") {
				at = i
			}
		}
		if at < 0 {
			continue
		}
		found = true
		read := batch.Ops[at]
		// MUTATION: the requests read without the admins' topic's tip first, out
		// of the bans' batch, without the caller's own admin row, or serving any
		// row of the group (a member's, a declined request).
		if !strings.Contains(batch.Ops[0].SQL, "MAX(seq) AS max_seq FROM events") ||
			batch.Ops[0].Args[0] != "group/c1/admins" || oh.SQLOf(batch.Ops, "FROM group_bans") == "" ||
			!strings.Contains(read.SQL, "me.role IN ('OWNER', 'ADMIN')") ||
			!strings.Contains(read.SQL, oh.JoinRequestRowSQL("p")) || !strings.Contains(read.SQL, "p.left_at IS NULL") ||
			!strings.Contains(read.SQL, "p.user_id != me.user_id") {
			t.Fatalf("the requests read rides the bans' batch, after the admins' topic's tip, on the caller's admin row: %v", batch.Ops)
		}
	}
	if !found {
		t.Fatal("an admin's page reads the open requests")
	}
}

func TestBackfill_bug1218_aMembersPageStatesNoRequestList(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	// MUTATION: requests served to a caller who administers nothing.
	if !strings.Contains(out, `"group_join_requests":[]`) || !strings.Contains(out, `"join_request_lists":[]`) {
		t.Fatalf("a member is served no request and no list; got %s", out)
	}
}

func TestBackfill_bug1218_anUnreadRequestListIsNoKey(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.Host.BatchResults = oh.Host.BatchResults[:len(oh.Host.BatchResults)-1]
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: [] for a read that failed — the device closes every request it holds.
	if strings.Contains(out, `"group_join_requests"`) || strings.Contains(out, `"join_request_lists"`) ||
		!strings.Contains(out, `"ok":true`) {
		t.Fatalf("a read that failed leaves both keys out and the page whole; got %s", out)
	}
}

// A group call's seats name nobody, so page 0 reads no group
// call and carries none, and no tip of the calls topic.
func TestBackfill_page0CarriesNoGroupCall(t *testing.T) {
	got := page0Calls(t)
	for _, raw := range oh.Host.TxOps {
		// MUTATION: the 0195 read kept — a table 0249 dropped, and a party named.
		if strings.Contains(raw, "group_call") || strings.Contains(raw, "user/user-1/calls") {
			t.Fatalf("no read of a group call: %s", raw)
		}
	}
	if _, present := got["group_calls"]; present {
		t.Fatalf("page 0 carries no group_calls; got %v", got)
	}
}

// The caller's settings row is an explicit list, the retired receipts switch
// served as Ghost Trail decides it: an older build binds it and gates its
// direct and private-group receipts on it.
func TestBackfill_theSettingsRowDerivesTheRetiredReceiptsSwitchFromGhostTrail(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	var read string
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM user_settings") {
			read = raw
		}
	}
	if read == "" {
		t.Fatal("page 0 reads the caller's settings")
	}
	// MUTATION: the stored column served (or SELECT * back) — an account left
	// with the two flags disagreeing stays split on every older device.
	if strings.Contains(read, "SELECT *") ||
		!strings.Contains(read, "CASE WHEN ghost_trail_enabled = 1 THEN 0 ELSE 1 END AS read_receipts_enabled") ||
		strings.Count(read, "read_receipts_enabled") != 1 {
		t.Fatalf("the retired switch is the inverse of Ghost Trail, never the stored column: %s", read)
	}
	// The pair code's tag is the server's: only whether one is held.
	if strings.Count(read, "invite_code_tag") != 1 {
		t.Fatalf("the tag is never served: %s", read)
	}
}

// The snapshot's subscriptions are the lines that GRANT, each with
// the fields every line's event carries and nothing else — never the store's own
// id (originalTransactionId, purchaseToken) or the server's bookkeeping.
func TestBackfill_subscriptionsAreTheGrantingLines_withTheClientFieldsOnly(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	var read string
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM subscriptions") {
			read = raw
		}
	}
	if read == "" {
		t.Fatal("page 0 reads the account's subscriptions")
	}
	// MUTATION: SELECT * — store_id and last_verified_at in every device's snapshot.
	if strings.Contains(read, "SELECT *") || strings.Contains(read, "store_id") || strings.Contains(read, "last_verified_at") {
		t.Fatalf("only the client's fields: %s", read)
	}
	// MUTATION: the old predicate — a store line in billing grace dropped from the snapshot.
	if !strings.Contains(read, `access_until IS NULL OR access_until `+"\\u003e"+` datetime('now')`) {
		t.Fatalf("the granting predicate: %s", read)
	}
}

// The account's test tier (devnet only) rides the subscriptions' read,
// the row as its event carries it, a cleared one included.
func TestBackfill_page0CarriesTheTestTier_readWithTheSubscriptions(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"topic":"user/user-1/account","max_seq":9}],"error":""},{"rows":[],"error":""},` +
			`{"rows":[{"user_id":"user-1","tier":"FREE","until":null,"updated_at":"2026-11-23T10:00:00.000Z","server_seq":9}],"error":""}]}`,
	}
	fillPage0(13)
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	var read string
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM subscriptions") {
			read = raw
		}
	}
	// MUTATION: the test tier read apart from the account's tip, or not at all —
	// a new device of the account decides its tier from the lines alone.
	if !strings.Contains(read, "FROM tier_overrides WHERE user_id = ?") {
		t.Fatalf("the test tier is read in the subscriptions' batch: %s", read)
	}
	if !strings.Contains(out, `"tier_overrides":[{"server_seq":9,"tier":"FREE","until":null,"updated_at":"2026-11-23T10:00:00.000Z","user_id":"user-1"}]`) {
		t.Fatalf("the page carries the test tier: %s", out)
	}
}

// A group the caller only asked to join used to be served whole —
// its avatar's key, settings and every member. Its row is cut to what discovery
// shows anyone; a member's row is served as it was. The flag is never served.
func TestBackfill_m1_aRequestersGroupIsCutToWhatDiscoveryShows(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"g-asked","name":"Asked","avatar_encryption_key":"K1","settings":"{}",` +
			`"member_list_hidden":1,"last_seq":40,"backfill_topic_tip":null,"backfill_caller_requests":1},` +
			`{"conversation_id":"g-member","name":"Mine","avatar_encryption_key":"K2",` +
			`"backfill_topic_tip":7,"backfill_caller_requests":0}]`),
		tipped(`[]`), // participants
		tipped(`[{"conversation_id":"g-member","acceptance_status":"ACCEPTED"}]`),
	}

	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)

	var ack struct {
		Result struct {
			Conversations []map[string]interface{} `json:"conversations"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &ack); err != nil || len(ack.Result.Conversations) != 2 {
		t.Fatalf("two conversations served; got %s", out)
	}
	asked, mine := ack.Result.Conversations[0], ack.Result.Conversations[1]
	// MUTATION: the servedToRequester call removed — the requester holds the
	// avatar's key and the group's settings.
	for _, secret := range []string{"avatar_encryption_key", "settings", "member_list_hidden", "last_seq"} {
		if _, has := asked[secret]; has {
			t.Fatalf("a requester is served no %s; got %v", secret, asked)
		}
	}
	if asked["name"] != "Asked" || mine["avatar_encryption_key"] != "K2" {
		t.Fatalf("the discovery columns stay, a member's row is whole; got %v / %v", asked, mine)
	}
	for _, c := range ack.Result.Conversations {
		if _, has := c[callerRequestsColumn]; has {
			t.Fatalf("the flag is taken off before the row is served; got %v", c)
		}
	}
}

// Page 0 states AnChat's notices to the caller, read with the
// account topic's tip first in the same batch, so a device past the events
// log's 7 days learns a notice and its withdrawal.
func TestBackfill_page0CarriesTheCallersSystemNotices_withTheAccountTipFirst(t *testing.T) {
	notice := `[{"notice_id":"n-1","user_id":"user-1","title":"T","body":"B","action":null,` +
		`"published_at":1,"expires_at":2,"withdrawn_at":null}]`
	ack, at, _ := pageZeroReading(t, "FROM system_notice_recipients r", rows(notice))
	raw := oh.Host.TxOps[at]
	// MUTATION: read without the account's tip first — the cursor could pass a
	// copy this read did not see, never pulled.
	tip := strings.Index(raw, "MAX(seq) AS max_seq FROM events")
	if tip < 0 || tip > strings.Index(raw, "FROM system_notice_recipients r") ||
		!strings.Contains(raw, `"user/user-1/account"`) {
		t.Fatalf("the notices are read with the account topic's tip first: %s", raw)
	}
	// MUTATION: another account's notices — the read bound to the caller.
	if !strings.Contains(raw, `"args":["user-1",`) {
		t.Fatalf("the caller's own notices: %s", raw)
	}
	if !strings.Contains(ack, `"system_notices":[{`) || !strings.Contains(ack, `"notice_id":"n-1"`) {
		t.Fatalf("page 0 carries the notices; got %s", ack)
	}
}

func TestBackfill_aFailedSystemNoticesRead_leavesTheKeyOut(t *testing.T) {
	failed := `{"results":[{"rows":[],"error":""},{"rows":[],"error":"no such table"}]}`
	ack, _, _ := pageZeroReading(t, "FROM system_notice_recipients r", failed)
	// MUTATION: a failed read stated as none — "not read" and "none" are one answer.
	if strings.Contains(ack, "system_notices") {
		t.Fatalf("a read that failed is not stated; got %s", ack)
	}
	ok, _, _ := pageZeroReading(t, "FROM system_notice_recipients r", rows(`[]`))
	if !strings.Contains(ok, `"system_notices":[]`) {
		t.Fatalf("none is an empty list; got %s", ok)
	}
}

// Page 0 states the caller's suspension, read with the account
// topic's tip first at the leader: null when none was ever made, the row as
// its last event left it otherwise; left out when the read failed.
func TestBackfill_page0StatesTheSuspension_withTheAccountTipFirst(t *testing.T) {
	ack, _, _ := pageZeroReading(t, "FROM account_suspensions", rows(`[{"reason":"spam","until":null,"lifted":0,"seq":7}]`))
	if !strings.Contains(ack, `"account_suspension":{"lifted":0,"reason":"spam","seq":7,"until":null}`) {
		t.Fatalf("the state; got %s", ack)
	}
	none, _, _ := pageZeroReading(t, "FROM account_suspensions", rows(`[]`))
	if !strings.Contains(none, `"account_suspension":null`) {
		t.Fatalf("none is null; got %s", none)
	}
	// MUTATION: a failed read stated as null — a device clears a suspension that holds.
	failedAck, _, _ := pageZeroReading(t, "FROM account_suspensions",
		`{"results":[{"rows":[],"error":""},{"rows":[],"error":"no such table"}]}`)
	if strings.Contains(failedAck, "account_suspension") {
		t.Fatalf("left out; got %s", failedAck)
	}
}

// A page names the groups whose member list it states whole: the caller's own
// row read as an ACCEPTED member, and a GROUP. An invitee, a requester (served
// its own row alone) and a room are never named — a device closes the members
// a named list leaves out.
func TestBackfill_statesCompleteMemberListsOnlyWhereTheCallerIsAnAcceptedMemberOfAGroup(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
	oh.Host.BatchResults = []string{
		rows(`[{"conversation_id":"g-member","conversation_type":"GROUP"},` +
			`{"conversation_id":"g-invited","conversation_type":"GROUP"},` +
			`{"conversation_id":"r-room","conversation_type":"CHANNEL"},` +
			`{"conversation_id":"g-unread","conversation_type":"GROUP"}]`),
		tipped(`[]`), // participants
		tipped(`[` +
			`{"conversation_id":"g-member","acceptance_status":"ACCEPTED"},` +
			`{"conversation_id":"g-invited","acceptance_status":"PENDING"},` +
			`{"conversation_id":"r-room","acceptance_status":"ACCEPTED"}]`),
	}
	ack := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	var got struct {
		Result struct {
			ParticipantLists []string `json:"participant_lists"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &got); err != nil {
		t.Fatalf("ack: %v (%s)", err, ack)
	}
	// MUTATION: every conversation of the page named — a requester's one-row list, or an
	// invitee's, closes every member its device held.
	// MUTATION: the key left out — no device ever converges a departure it missed.
	if len(got.Result.ParticipantLists) != 1 || got.Result.ParticipantLists[0] != "g-member" {
		t.Fatalf("only the accepted member's group is stated whole; got %v (%s)",
			got.Result.ParticipantLists, ack)
	}
}

// A page with no conversation says no list is complete — with the key: a server that states
// lists says so on every page, so a device's run of empty pages knows it.
func TestBackfill_anEmptyPageStatesNoListWithTheKey(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	oh.Host.BatchResults = []string{rows(`[]`)}
	ack := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: the key left out of the empty page — the device never learns the server states them.
	if !strings.Contains(ack, `"participant_lists":[]`) {
		t.Fatalf("an empty page carries participant_lists: []; got %s", ack)
	}
}

// A TOPIC WHOSE EVERY EVENT WAS PRUNED stands where the prune cleared it, not at
// 0: a cursor seeded below the pruned mark is told "gap" on every sync, and
// each gap asks for this whole snapshot again.

// tipStatementsOf returns the first statement of every batch that carries
// tips: the statement that reads them.
func tipStatementsOf(t *testing.T) []struct {
	SQL  string
	Args []interface{}
} {
	t.Helper()
	var out []struct {
		SQL  string
		Args []interface{}
	}
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []struct {
				SQL  string        `json:"sql"`
				Args []interface{} `json:"args"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil || len(batch.Ops) == 0 {
			continue
		}
		if strings.Contains(batch.Ops[0].SQL, "AS max_seq FROM events") {
			out = append(out, struct {
				SQL  string
				Args []interface{}
			}{batch.Ops[0].SQL, batch.Ops[0].Args})
		}
	}
	return out
}

func TestBackfill_aTipIsReadWithItsPrunedMark_inTheSameFirstStatement(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	reads := tipStatementsOf(t)
	if len(reads) == 0 {
		t.Fatal("no read carried its tips")
	}
	for _, r := range reads {
		// MUTATION: the newest event alone, or the mark read in another statement.
		if !strings.Contains(r.SQL, "UNION ALL") ||
			!strings.Contains(r.SQL, "pruned_through AS max_seq FROM event_seq") {
			t.Fatalf("the tip statement reads the pruned mark with the newest event; got %s", r.SQL)
		}
		// Both halves name the same topics.
		if len(r.Args)%2 != 0 {
			t.Fatalf("each half of the tip statement takes the topics; got %v", r.Args)
		}
		half := len(r.Args) / 2
		for i := 0; i < half; i++ {
			if r.Args[i] != r.Args[half+i] {
				t.Fatalf("the mark is read for the topics the newest event is; got %v", r.Args)
			}
		}
	}
}

// Page 0, an account topic pruned whole (events 1..4 gone, the mark at 4) and
// the settings topic with events left above its mark: each reported at the
// higher of the two, in whichever order the rows come.
func TestBackfill_aTopicPrunedWholeIsReportedAtItsMark(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	mark := func(topic string, seq int) string {
		return `{"topic":"user/user-1/` + topic + `","max_seq":` + itoa(seq) + `}`
	}
	oh.Host.BatchResults = []string{
		// subscriptions, then the test tier: the account's mark alone
		`{"results":[{"rows":[` + mark("account", 4) + `],"error":""},{"rows":[],"error":""},{"rows":[],"error":""}]}`,
		// settings: newest event 9 over a mark of 6
		tippedAt(`[`+mark("settings", 9)+`,`+mark("settings", 6)+`]`, `[]`),
		// notices and the suspension: the mark first, a lower event after it
		tippedAt(`[`+mark("account", 4)+`,`+mark("account", 2)+`]`, `[]`),
		tippedAt(`[`+mark("account", 4)+`]`, `[]`),
		exceptionsAnswer(`[`+mark("feed", 5)+`]`, `[]`, `[]`), // privacy exceptions
		tippedAt(`[`+mark("feed", 5)+`]`, `[]`),               // conversations: none
	}
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	// MUTATION: the last row of a topic kept — the account at 2.
	for topic, seq := range map[string]uint64{"account": 4, "settings": 9, "feed": 5} {
		if got, ok := cursorOf(t, out, "user/user-1/"+topic); !ok || got != seq {
			t.Fatalf("%s is reported at %d; got %d (present %v): %s", topic, seq, got, ok, out)
		}
	}
}

// A conversation whose every event was pruned: its row comes with no newest
// event and its mark, and the topic is reported at the mark.
func TestBackfill_aConversationPrunedWholeIsReportedAtItsMark(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	at := func(seq int) string { return `[{"topic":"conversation/c1","max_seq":` + itoa(seq) + `}]` }
	oh.Host.BatchResults[0] = rows(`[{"conversation_id":"c1","backfill_topic_tip":null,"backfill_topic_pruned":7,"backfill_caller_requests":0}]`)
	oh.Host.BatchResults[1] = tippedAt(at(7), `[]`)
	oh.Host.BatchResults[2] = tippedAt(at(7), `[{"conversation_id":"c1","acceptance_status":"ACCEPTED"}]`)
	// One message of long ago, from before the prune.
	oh.Host.BatchResults[3] = `{"results":[{"rows":` + at(7) + `,"error":""},` +
		`{"rows":[{"next_seq":7}],"error":""},` +
		`{"rows":[{"message_id":"m-1","conversation_id":"c1","sender_id":"user-2","created_seq":3}],"error":""}]}`
	for _, i := range []int{4, 5, 6, 7, 8, 9} {
		oh.Host.BatchResults[i] = tippedAt(at(7), `[]`)
	}
	out := oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	// MUTATION: the row's newest event alone — the topic at 0.
	if got, ok := cursorOf(t, out, "conversation/c1"); !ok || got != 7 {
		t.Fatalf("the conversation is reported at its mark (7); got %d (present %v): %s", got, ok, out)
	}
	if strings.Contains(out, "backfill_topic_pruned") {
		t.Fatalf("the mark column is the function's, not the client's; got %s", out)
	}
	// The mark is read in the row's own statement, and only for a caller
	// accepted in the conversation: a requester or a pending invitee is told
	// nothing of it (the data itself: sync-backfill-snapshot-sql.test.ts).
	for _, raw := range oh.Host.TxOps {
		if !strings.Contains(raw, "AS backfill_topic_tip") {
			continue
		}
		mark := strings.Index(raw, "SELECT s.pruned_through FROM event_seq s")
		// MUTATION: the mark read for every row the caller has.
		if mark < 0 || !strings.Contains(raw[strings.LastIndex(raw[:mark], "CASE WHEN"):mark],
			"COALESCE(cp.acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
			t.Fatalf("the row's mark, in its statement, for an accepted caller alone; got %s", raw)
		}
	}
}

// THE REQUESTS TOPIC carries state in the snapshot: an own request's end is
// page 0's list of the conversations the caller's row stands in, its approval
// and the departures its admins are told of are the participants read. So it is
// reported as the feed is: at the lowest tip of the reads that carry it, each
// tip the higher of its newest event and its mark.
func TestBackfill_theRequestsAreReportedAtTheLowestOfTheReadsThatCarryThem(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	req := func(seq int) string { return `{"topic":"user/user-1/requests","max_seq":` + itoa(seq) + `}` }
	fillPage0(4)
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		// The list's read, at the leader: newest event 9 over a mark of 3.
		exceptionsAnswer(`[`+req(9)+`,`+req(3)+`]`, `[]`, `[{"conversation_id":"c1"}]`),
		rows(`[{"conversation_id":"c1","backfill_caller_requests":0}]`),
		// The participants read, on a follower behind: the requests at 7.
		tippedAt(`[`+req(7)+`]`, `[]`),
		tippedAt(`[`+req(8)+`]`, `[{"conversation_id":"c1","acceptance_status":"ACCEPTED"}]`),
		// The conversation's messages, then its pins and their bodies, the
		// released attachments and the rooms: nothing.
		`{"results":[{"rows":[`+req(8)+`],"error":""},{"rows":[],"error":""},{"rows":[],"error":""}]}`,
		tippedAt(`[`+req(8)+`]`, `[]`),
		tippedAt(`[`+req(8)+`]`, `[]`),
		tippedAt(`[`+req(8)+`]`, `[]`),
		tippedAt(`[`+req(8)+`]`, `[]`),
		plain(`[]`), // the groups it administers: none
	)
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	// MUTATION: left out of the participants reads — 8, past what a lagging
	// participants read saw; or out of the list's batch — 7 here, and nothing at
	// all on a page with no conversation.
	if got, ok := cursorOf(t, out, "user/user-1/requests"); !ok || got != 7 {
		t.Fatalf("the requests at the lowest read (7); got %d (present %v): %s", got, ok, out)
	}

	// A page with no conversation: the list's read alone carries them.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	fillPage0(4)
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		exceptionsAnswer(`[`+req(4)+`]`, `[]`, `[]`),
		rows(`[]`),
	)
	out = oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	if got, ok := cursorOf(t, out, "user/user-1/requests"); !ok || got != 4 {
		t.Fatalf("the requests at the list's read (4); got %d (present %v): %s", got, ok, out)
	}
	// And never among the mark-only topics: its newest event is read.
	for _, r := range tipStatementsOf(t) {
		if !strings.Contains(r.SQL, "pruned_through > 0") {
			continue
		}
		last := r.SQL[strings.LastIndex(r.SQL, "UNION ALL"):]
		marks := r.Args[len(r.Args)-strings.Count(last, "?"):]
		for _, a := range marks {
			// MUTATION: the requests kept among the marks.
			if a == "user/user-1/requests" {
				t.Fatalf("the requests are no mark-only topic; got %v", r.Args)
			}
		}
	}
}

// THE PROFILE AND BLOCKS TOPICS carry no state in the snapshot, so
// each is reported at its pruned mark ALONE, read in the account's tip
// statement: a device whose cursor fell below the prune is brought to the mark
// (everything at or below it is gone from the log) and pulls every event left
// above it.

// markOnlyTopics are the topics reported at their mark alone, in the order the
// statement names them.
var markOnlyTopics = []string{"profile", "blocks"}

// page0WithRequests answers page 0 of an account with no conversations; the
// suspension read answers with `suspensionTips`.
func page0WithRequests(suspensionTips string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"revoked":0}]`}
	account := `{"topic":"user/user-1/account","max_seq":9}`
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[` + account + `],"error":""},{"rows":[],"error":""},{"rows":[],"error":""}]}`,
		tippedAt(`[]`, `[]`),               // settings
		tippedAt(`[`+account+`]`, `[]`),    // system notices
		suspensionTips,                     // the suspension
		exceptionsAnswer(`[]`, `[]`, `[]`), // privacy exceptions
		tippedAt(`[]`, `[]`),               // conversations: none
	}
}

// marksStatement is the tip statement that names the mark-only topics.
func marksStatement(t *testing.T) (string, []interface{}) {
	t.Helper()
	for _, r := range tipStatementsOf(t) {
		for _, a := range r.Args {
			if a == "user/user-1/profile" {
				return r.SQL, r.Args
			}
		}
	}
	return "", nil
}

func TestBackfill_theMarkOnlyTopicsAreReportedAtTheirPrunedMarks(t *testing.T) {
	page0WithRequests(tippedAt(`[{"topic":"user/user-1/account","max_seq":9},`+
		`{"topic":"user/user-1/profile","max_seq":6},`+
		`{"topic":"user/user-1/blocks","max_seq":2}]`, `[]`))
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	// MUTATION: a topic left out of the marks — reported nowhere.
	for topic, seq := range map[string]uint64{"profile": 6, "blocks": 2} {
		if got, ok := cursorOf(t, out, "user/user-1/"+topic); !ok || got != seq {
			t.Fatalf("the %s topic is reported at its mark (%d); got %d (present %v): %s", topic, seq, got, ok, out)
		}
	}
	if got, _ := cursorOf(t, out, "user/user-1/account"); got != 9 {
		t.Fatalf("the account stays at its own tip (9); got %d: %s", got, out)
	}
	sql, args := marksStatement(t)
	if sql == "" {
		t.Fatalf("no tip statement names the mark-only topics: %v", oh.Host.TxOps)
	}
	// Read with the account's tip, in the one statement that opens the
	// suspension's batch, at the leader.
	if !strings.Contains(sql, "MAX(seq) AS max_seq FROM events") {
		t.Fatalf("the marks are read in the account's tip statement; got %s", sql)
	}
	// The newest event is read for the account only: each mark-only topic is
	// named once, in the mark-only half, which reads event_seq and nothing else.
	// MUTATION: a mark-only topic read as a full tip — its newest event too.
	want := []interface{}{"user/user-1/account", "user/user-1/account"}
	for _, topic := range markOnlyTopics {
		want = append(want, "user/user-1/"+topic)
	}
	if len(args) != len(want) {
		t.Fatalf("the statement takes %v; got %v", want, args)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("the statement takes %v; got %v", want, args)
		}
	}
	last := sql[strings.LastIndex(sql, "UNION ALL"):]
	if !strings.Contains(last, "FROM event_seq") || strings.Contains(last, "FROM events") ||
		!strings.Contains(last, "pruned_through > 0") {
		t.Fatalf("the mark-only half reads the marks alone, and only above 0; got %s", last)
	}
}

func TestBackfill_aMarkOnlyTopicWithNoMarkIsReportedNowhere(t *testing.T) {
	page0WithRequests(tippedAt(`[{"topic":"user/user-1/account","max_seq":9}]`, `[]`))
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	for _, topic := range markOnlyTopics {
		// MUTATION: a topic with no mark reported at 0.
		if _, ok := cursorOf(t, out, "user/user-1/"+topic); ok {
			t.Fatalf("a %s topic never pruned is not reported; got %s", topic, out)
		}
		if strings.Contains(out, "user/user-1/"+topic) {
			t.Fatalf("nor named unread; got %s", out)
		}
	}
}

func TestBackfill_aFailedMarkReadIsReportedUnread(t *testing.T) {
	page0WithRequests(`{"results":[{"rows":[],"error":"boom"},{"rows":[],"error":""}]}`)
	out := oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)
	for _, topic := range markOnlyTopics {
		if _, ok := cursorOf(t, out, "user/user-1/"+topic); ok {
			t.Fatalf("a %s mark not read is not reported; got %s", topic, out)
		}
	}
	// MUTATION: the failure ignored for the mark-only topics.
	if !strings.Contains(out, `"topic_tips_unread":["user/user-1/account","user/user-1/blocks",`+
		`"user/user-1/profile"]`) {
		t.Fatalf("the mark-only topics are reported unread with the account; got %s", out)
	}
}

// A later page reads no mark-only topic: page 0 reported them.
func TestBackfill_aLaterPageReadsNoMarkOnlyTopic(t *testing.T) {
	scriptWithOneMessage(rows(`[]`))
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	for _, r := range tipStatementsOf(t) {
		for _, a := range r.Args {
			for _, topic := range markOnlyTopics {
				if a == "user/user-1/"+topic {
					t.Fatalf("a later page reads no %s mark; got %s", topic, r.SQL)
				}
			}
		}
	}
}
