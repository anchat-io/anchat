//go:build !wasip1

// The events log serves a public group's whole history to every device of a
// member, and nothing to a device its account removed. The
// join floor and the device floor that withheld a private group's past left the
// server with the private groups (migration 0212).
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func event(seq, typ, conv string, ts string) string {
	data := `{\"conversation_id\":\"` + conv + `\"}`
	return `{"topic":"user/user-1/feed","seq":` + seq + `,"type":"` + typ +
		`","data":"` + data + `","server_timestamp":` + ts + `}`
}

func feedPage() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.BatchResults = []string{`{"results":[{"rows":[` +
		event("1", "message.new", "g-private", "999") + `,` +
		event("2", "message.new", "g-public", "999") + `,` +
		event("3", "message.pinned", "g-private", "999") + `,` +
		event("4", "message.new", "g-private", "1000") +
		`]},{"rows":[{"pruned_through":0}]}]}`}
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
}

func TestDeltas_requireTheAskingDevice(t *testing.T) {
	feedPage()
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":0}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("a catch-up that does not say which device asks is refused: %s", out)
	}
}

func conversationPage() {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	conv := func(seq, ts string) string {
		return `{"topic":"conversation/g-1","seq":` + seq + `,"type":"message.new",` +
			`"data":"{\"conversation_id\":\"g-1\"}","server_timestamp":` + ts + `}`
	}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[` + conv("1", "999") + `,` + conv("2", "1000") + `]},{"rows":[{"pruned_through":0}]}]}`}
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"c":1}]`,
		`[{"revoked":0}]`,
	}
}

func TestDeltas_aPublicGroupTopicKeepsItsWholeHistory(t *testing.T) {
	conversationPage()
	out := oh.RunMain(t, main, `{"topic":"conversation/g-1","since_seq":0,"device_id":"ios-new"}`)
	if !strings.Contains(out, `"seq":1,`) || !strings.Contains(out, `"seq":2,`) {
		t.Fatalf("a public group promises every device its history: %s", out)
	}
	// MUTATION: the join floor read again - a private group's rule asked of a
	// server that holds none, and a second read per page.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "join_seq") || strings.Contains(q.Query, "crypto_model") {
			t.Fatalf("no floor is read: %s", q.Query)
		}
	}
}

func TestDeltas_serveNothingToADeviceItsAccountRemoved(t *testing.T) {
	// A phone removed from its account went on syncing every
	// new conversation — who the account talks to, if not what is said.
	feedPage()
	oh.Host.QueryResults[1] = `[{"revoked":1}]`

	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":0,"device_id":"ios-removed"}`)

	if !strings.Contains(out, `"DEVICE_REVOKED"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a removed device is refused for good: %s", out)
	}
	if strings.Contains(out, `"events"`) {
		t.Fatalf("nothing may be served to it: %s", out)
	}
}

func TestDeltas_askNothingExtraOnAnEmptyPage(t *testing.T) {
	// Most polls come back empty; they tell a removed phone nothing, and must
	// not pay a device read for it.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"pruned_through":0}]}]}`}
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}

	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":5,"device_id":"ios-new"}`)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("an empty page is an ordinary answer: %s", out)
	}
	if len(oh.Host.Queries) != 1 {
		t.Fatalf("only the caller lookup runs on an empty page, ran %d reads", len(oh.Host.Queries))
	}
}

// The gap is judged against what was PRUNED, not against the oldest
// event that remains.

// gapPage answers the two reads of a catch-up from a cursor above 0: the events
// after it (`eventSeqs`, possibly none) and the topic's prune watermark.
func gapPage(eventSeqs []string, watermark string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	rows := ""
	for i, q := range eventSeqs {
		if i > 0 {
			rows += ","
		}
		rows += event(q, "message.new", "g-public", "999")
	}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[` + rows + `]},{"rows":` + watermark + `}]}`}
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"revoked":0}]`,
	}
}

func TestDeltas_aSeqHoleAfterTheCursorIsNotAGap(t *testing.T) {
	// The cursor is 10; seqs 11 and 12 were allocated by writes that applied
	// nowhere, so the oldest retained event is 13. Nothing was pruned (the
	// watermark is below the cursor): the old rule read `13 > 10 + 1` as a gap
	// and sent every device through a snapshot.
	gapPage([]string{"13", "14"}, `[{"pruned_through":4}]`)
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)

	// MUTATION: judging by the oldest retained seq reports a gap here.
	if !strings.Contains(out, `"gap":false`) {
		t.Fatalf("a hole is not a gap: %s", out)
	}
	if !strings.Contains(out, `"seq":13,`) || !strings.Contains(out, `"latest_seq":14`) {
		t.Fatalf("the events after the hole are served and the cursor advances: %s", out)
	}
	if !strings.Contains(out, `"pruned_through_seq":4`) {
		t.Fatalf("the watermark the verdict rests on is reported: %s", out)
	}
}

func TestDeltas_aCursorBelowWhatWasPrunedIsAGap(t *testing.T) {
	gapPage([]string{"13"}, `[{"pruned_through":12}]`)
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)

	// MUTATION: `<=` for `<` is right at the boundary, `>` or a constant false
	// leaves a client advancing over events that are gone.
	if !strings.Contains(out, `"gap":true`) || !strings.Contains(out, `"pruned_through_seq":12`) {
		t.Fatalf("events 11 and 12 were pruned: the cursor must be told: %s", out)
	}
}

func TestDeltas_aCursorAtTheWatermarkIsNotAGap(t *testing.T) {
	// Pruned through 10 and the client holds 10: the next event it needs (11)
	// was never deleted.
	gapPage([]string{"11"}, `[{"pruned_through":10}]`)
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)
	// MUTATION: `<=` for `<` reports a gap for a client that is current with the prune.
	if !strings.Contains(out, `"gap":false`) {
		t.Fatalf("a cursor AT the watermark has missed nothing: %s", out)
	}
}

func TestDeltas_aGapIsReportedWhenNoEventSurvivesAfterTheCursor(t *testing.T) {
	// Every event after the cursor was pruned too: an empty page with a
	// watermark above the cursor is the clearest gap there is, and the old
	// rule read an empty topic as "current".
	gapPage(nil, `[{"pruned_through":30}]`)
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)
	if !strings.Contains(out, `"gap":true`) {
		t.Fatalf("an emptied topic above the cursor is a gap: %s", out)
	}
}

func TestDeltas_aFailedGapCheckIsAnErrorNeverNoGap(t *testing.T) {
	// The events and the watermark are read in one batch; the watermark's
	// statement fails. The page must not be served as one without a gap.
	gapPage([]string{"13"}, `[]`)
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"error":"database is locked"}]}`}
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)

	// MUTATION: ignoring the batch error leaves `gap` false on a cursor that
	// may lie in pruned history.
	if strings.Contains(out, `"ok":true`) || strings.Contains(out, `"gap"`) || strings.Contains(out, `"events"`) {
		t.Fatalf("a failed check answers an error, not a page: %s", out)
	}
	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("the failure is named: %s", out)
	}
}

func TestDeltas_aTopicWithNoSeqRowHasNothingPruned_andSaysZeroNotNull(t *testing.T) {
	gapPage(nil, `[]`)
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":10,"device_id":"ios-1"}`)
	if !strings.Contains(out, `"gap":false`) || !strings.Contains(out, `"pruned_through_seq":0`) {
		t.Fatalf("no seq was ever allocated, so nothing was pruned: %s", out)
	}
}

func TestDeltas_aFreshCursorIsNeverAGap_butTheMarkIsStillRead(t *testing.T) {
	// since_seq 0 is covered by the initial backfill, so it is never a gap —
	// and the watermark is still read and reported: it is where a
	// page from nothing really starts, which the client records as held.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"pruned_through":7}]}]}`}
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	out := oh.RunMain(t, main, `{"topic":"user/user-1/feed","since_seq":0,"device_id":"ios-new"}`)
	// MUTATION: judging the gap for a fresh cursor; MUTATION: not reading the
	// mark (null), which leaves a page from 0 proving nothing.
	if !strings.Contains(out, `"gap":false`) || !strings.Contains(out, `"pruned_through_seq":7`) {
		t.Fatalf("a fresh cursor: no gap, the mark reported: %s", out)
	}
}

// The ban list is secret at the data level. A member's sync of the
// group's admins' topic is refused (authorized:false, no event), an admin's is
// served, and a right that could not be read serves nothing.
func TestDeltas_theAdminsTopicIsServedToItsAdminsAndRefusedToMembers(t *testing.T) {
	page := func(role string) string {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.BatchResults = []string{`{"results":[{"rows":[{"topic":"group/g1/admins","seq":1,"type":"group.ban_set",` +
			`"data":"{\"user_id\":\"user-9\"}","server_timestamp":5}]},{"rows":[{"pruned_through":0}]}]}`}
		oh.Host.QueryResults = []string{
			`[{"user_id":"user-1"}]`,
			role, // the right is read before anything is served
			`[{"revoked":0}]`,
		}
		return oh.RunMain(t, main, `{"topic":"group/g1/admins","since_seq":0,"device_id":"ios-new"}`)
	}

	admin := page(`[{"role":"ADMIN"}]`)
	if !strings.Contains(admin, `"group.ban_set"`) || strings.Contains(admin, `"authorized":false`) {
		t.Fatalf("an admin is served the topic: %s", admin)
	}
	// MUTATION: the gate dropped or read as a conversation's — a member is served the ban list.
	member := page(`[]`)
	if !strings.Contains(member, `"authorized":false`) || strings.Contains(member, "group.ban_set") ||
		strings.Contains(member, "user-9") {
		t.Fatalf("a member is refused and served no event: %s", member)
	}
	unread := page(``)
	if !strings.Contains(unread, `"authorized":false`) || strings.Contains(unread, "user-9") {
		t.Fatalf("a right that could not be read serves nothing: %s", unread)
	}
}
