//go:build !wasip1

// Scroll-back is served from where THIS device can read.
//
// A direct conversation or a private group is sealed to the devices that
// existed at the time, so a member's new phone is served that history from its
// own registration on; a public group keeps the whole of it for every device.
// And a client that does not say which device is asking is refused, never
// served unfloored.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// script: caller → user id, the participant check, then the device (whether its
// account removed it — asked for every conversation, since a removed device is
// served nothing anywhere). The join and device floors left the server with
// the private groups.
func script(device string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"c":1}]`,
		device,
	}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""},{"rows":[],"error":""}]}`}
}

const live = `[{"revoked":0}]`

func newestPageQuery(t *testing.T) string {
	t.Helper()
	if len(oh.Host.TxOps) == 0 {
		t.Fatal("no history query was made")
	}
	return oh.Host.TxOps[0]
}

func TestHistory_aPublicGroupKeepsItsWholeHistoryOnEveryDevice(t *testing.T) {
	// The device is still asked about (a removed one is served nothing), but
	// nothing floors an archive conversation's history.
	script(live)

	oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-new"}`)

	q := newestPageQuery(t)
	// MUTATION: the device floor back - a member's new device served less.
	if strings.Contains(q, "server_timestamp >=") || strings.Contains(q, "join_seq") {
		t.Fatalf("no floor of any kind; got %s", q)
	}
}

func TestHistory_aClientThatDoesNotSayWhichDeviceIsRefused(t *testing.T) {
	script(live)

	ack := oh.RunMain(t, main, `{"conversation_id":"g-1"}`)

	if !strings.Contains(ack, "VALIDATION_FAILED") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want a refusal before any history is read; got %s", ack)
	}
}

func TestHistory_aRemovedDeviceIsServedNothing(t *testing.T) {
	// A phone removed from its account went on reading.
	script(`[{"revoked":1}]`)

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-removed"}`)

	if !strings.Contains(out, `"DEVICE_REVOKED"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a removed device is refused for good; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("no history may be read for it; ran %v", oh.Host.TxOps)
	}
}

func TestHistory_everyReadIsOnThePositionAndKeepsTheUnsyncedRowOut(t *testing.T) {
	for _, sql := range []string{servedSQL, servedSQLm} {
		// MUTATION: `server_seq > 0` - the edited old message is served by its
		// version, not its position.
		if strings.Contains(sql, "server_seq > ") || !strings.Contains(sql, "created_seq > 0") {
			t.Fatalf("the predicate is on created_seq, not the version: %s", sql)
		}
		// MUTATION: the unsynced-row guard dropped.
		if !strings.Contains(sql, "server_seq IS NOT NULL") {
			t.Fatalf("an unsynced row stays out: %s", sql)
		}
	}
}

// A history page is written by the same device-side writer as the
// snapshot, so it carries what the storage network released on each message.
// The reads, in order: the page, receipts, reactions, message pins, pinned
// bodies, then the released attachments.
func scriptHistoryPage(released string) {
	script(live)
	empty := `{"results":[{"rows":[],"error":""}]}`
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"next_seq":9}],"error":""},{"rows":[{"message_id":"m-1","conversation_id":"g-1","sender_id":"user-2","created_seq":7}],"error":""}]}`,
		empty, empty, empty, empty,
		released,
	}
}

func TestHistory_carriesWhatTheNetworkReleasedOnEachMessage(t *testing.T) {
	scriptHistoryPage(`{"results":[{"rows":[{"message_id":"m-1","attachment_id":"att-1","unpinned_at":1760000000000}],"error":""}]}`)
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-new"}`)
	// MUTATION: the attach dropped — the device reads the attachment as pinned.
	if !strings.Contains(out, `"unpinned_attachments":[{"attachment_id":"att-1","unpinned_at":1760000000000}]`) {
		t.Fatalf("m-1 carries its released attachment; got %s", out)
	}
}

func TestHistory_aFailedReleasedReadFailsThePage(t *testing.T) {
	scriptHistoryPage(``)
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-new"}`)
	if !strings.Contains(out, `"ok":false`) || strings.Contains(out, `"m-1"`) {
		t.Fatalf("a page without the released state is not served; got %s", out)
	}
}

// A page states the interval of positions it covers, and the client
// writes that interval as held. Each assertion below is a claim the client
// would write: "every message in [from_seq, to_seq] is on this page".

// pageOf scripts the page batch (the tip, then the page's reads) and the
// empty sidecar reads that follow it.
func pageOf(t *testing.T, tip int, pageResults ...string) {
	t.Helper()
	script(live)
	empty := `{"results":[{"rows":[],"error":""}]}`
	batch := `{"results":[{"rows":[{"next_seq":` + itoa(tip) + `}],"error":""}`
	for _, r := range pageResults {
		batch += `,{"rows":` + r + `,"error":""}`
	}
	batch += `]}`
	oh.Host.BatchResults = []string{batch, empty, empty, empty, empty, empty}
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

func rowsAt(seqs ...int) string {
	out := "["
	for i, s := range seqs {
		if i > 0 {
			out += ","
		}
		out += `{"message_id":"m-` + itoa(s) + `","conversation_id":"g-1","sender_id":"user-2","created_seq":` + itoa(s) + `}`
	}
	return out + "]"
}

func TestHistory_aNewestPageThatIsNotFullReachesTheStartAndTheTip(t *testing.T) {
	pageOf(t, 40, rowsAt(30, 20, 10))
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","limit":5}`)
	// MUTATION: the newest served position as the top — the reactions and
	// receipts after it (31..40) would be a gap the client fetches for nothing.
	if !strings.Contains(out, `"from_seq":0`) || !strings.Contains(out, `"to_seq":40`) {
		t.Fatalf("all of [0, tip] is on the page: %s", out)
	}
}

func TestHistory_aFullPageStartsAtItsLowestPosition(t *testing.T) {
	// limit 2: three rows read, the third is the probe and is not served.
	pageOf(t, 40, rowsAt(30, 20, 10))
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","limit":2}`)
	// MUTATION: from_seq 0 — the client would draw "Start of conversation"
	// over a history that goes on.
	if !strings.Contains(out, `"from_seq":20`) || !strings.Contains(out, `"to_seq":40`) {
		t.Fatalf("a full page covers from its lowest served position: %s", out)
	}
	if strings.Contains(out, `"m-10"`) {
		t.Fatalf("the probe row is not served: %s", out)
	}
}

func TestHistory_aPageBelowAPositionEndsJustUnderIt(t *testing.T) {
	pageOf(t, 90, rowsAt(48, 41))
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","before_seq":50,"limit":5}`)
	// MUTATION: the tip as the top — positions 50..90 claimed by a page that
	// never read them.
	if !strings.Contains(out, `"from_seq":0`) || !strings.Contains(out, `"to_seq":49`) {
		t.Fatalf("a page below 50 covers [.., 49]: %s", out)
	}
	if !strings.Contains(newestPageQuery(t), `created_seq \u003c ?`) {
		t.Fatalf("the bound is positional: %s", newestPageQuery(t))
	}
}

func TestHistory_aPageAboveAPositionStartsJustOverIt(t *testing.T) {
	pageOf(t, 90, rowsAt(52, 60))
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","after_seq":50,"limit":5}`)
	if !strings.Contains(out, `"from_seq":51`) || !strings.Contains(out, `"to_seq":90`) {
		t.Fatalf("a page above 50 that is not full covers [51, tip]: %s", out)
	}
	// Newest first, as every page.
	if strings.Index(out, `"m-60"`) > strings.Index(out, `"m-52"`) {
		t.Fatalf("newest first: %s", out)
	}
}

func TestHistory_aFullPageAboveEndsAtItsHighestPosition(t *testing.T) {
	pageOf(t, 90, rowsAt(52, 60, 70))
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","after_seq":50,"limit":2}`)
	// MUTATION: the tip as the top of a full page — 61..90 never read.
	if !strings.Contains(out, `"from_seq":51`) || !strings.Contains(out, `"to_seq":60`) {
		t.Fatalf("a full page above covers up to its highest served position: %s", out)
	}
}

func TestHistory_nothingAboveTheTipIsAnEmptyInterval(t *testing.T) {
	pageOf(t, 50, rowsAt())
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","after_seq":50}`)
	if !strings.Contains(out, `"from_seq":51`) || !strings.Contains(out, `"to_seq":50`) {
		t.Fatalf("an interval with nothing in it is [from, from-1]: %s", out)
	}
}

func TestHistory_aWindowAroundAMessageCoversBothHalves(t *testing.T) {
	script(live)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `[{"created_seq":30}]`)
	empty := `{"results":[{"rows":[],"error":""}]}`
	// limit 4 → two each side; the older half has its probe (three rows), the
	// newer half does not.
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"next_seq":99}],"error":""},{"rows":` + rowsAt(30, 25, 20) +
			`,"error":""},{"rows":` + rowsAt(31, 40) + `,"error":""}]}`,
		empty, empty, empty, empty, empty,
	}
	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1","around_message_id":"m-30","limit":4}`)
	// MUTATION: from_seq 0 with the older probe present; to_seq 40 with the
	// newer half short of its probe (41..99 hold no message).
	if !strings.Contains(out, `"from_seq":25`) || !strings.Contains(out, `"to_seq":99`) {
		t.Fatalf("the window covers [25, tip]: %s", out)
	}
	if strings.Count(out, `"m-30"`) != 1 || strings.Contains(out, `"m-20"`) {
		t.Fatalf("the anchor once, the probe not at all: %s", out)
	}
}

func TestHistory_theTipIsReadBeforeTheRowsInOneBatch(t *testing.T) {
	pageOf(t, 9, rowsAt(3))
	oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-1"}`)
	q := newestPageQuery(t)
	// MUTATION: the tip read after the rows — a message committed between the
	// two would be claimed and not served.
	tipAt := strings.Index(q, "FROM event_seq")
	rowsAt := strings.Index(q, "FROM messages")
	if tipAt < 0 || rowsAt < 0 || tipAt > rowsAt {
		t.Fatalf("the tip comes first in the page's batch: %s", q)
	}
}
