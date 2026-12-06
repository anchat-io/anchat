//go:build !wasip1

// A range read (the iPhone's catch-up): APNs keeps only the last notification
// for a device it cannot reach, so the extension reads the positions between
// the newest it told and the wake's, here, under the mailbox's peek key, as ids.
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// rangeBy is a range read for `mailbox` signed by `key`.
func rangeBy(key ed25519.PrivateKey, mailbox, topic string, after, through, limit, atMin int64) string {
	sig := ed25519.Sign(key, oh.CanonicalFeedPeekRange(mailbox, topic, after, through, limit, atMin))
	return fmt.Sprintf(`{"mailbox_id":"%s","topic":"%s","after_seq":%d,"through_seq":%d,"limit":%d,"at_min":%d,"sig":"%s"}`,
		mailbox, topic, after, through, limit, atMin, base64.StdEncoding.EncodeToString(sig))
}

func rangeOf(t *testing.T, out string) oh.FeedRange {
	t.Helper()
	var a struct {
		OK     bool         `json:"ok"`
		Result oh.FeedRange `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || !a.OK {
		t.Fatalf("a range: %s", out)
	}
	return a.Result
}

func rangeRead() *oh.SQLCall {
	for i := range oh.Host.Queries {
		if oh.Host.Queries[i].Query == oh.FeedPeekRangeSQL {
			return &oh.Host.Queries[i]
		}
	}
	return nil
}

const noticeRow = `{"seq":%d,"type":"message.notice","conversation_id":"%s","message_id":"%s",` +
	`"space_id":"","device_id":"","parent_group_id":"%s","own":%d,"notifications_off":%d}`

func TestRange_everyPositionOfTheWindowIsAnsweredAbsenceNamed(t *testing.T) {
	rows := `{"rows":[` +
		fmt.Sprintf(noticeRow, 11, "room-1", "m1", "group-1", 0, 0) + `,` +
		fmt.Sprintf(noticeRow, 12, "dm-1", "m2", "", 1, 0) + `,` +
		`{"seq":14,"type":"profile.updated","conversation_id":"c","message_id":"","space_id":"","device_id":"","parent_group_id":"","own":0,"notifications_off":1},` +
		fmt.Sprintf(noticeRow, 15, "g-2", "m3", "", 0, 1) + `]}`
	positionHost(ownerKeyRow, rows)
	got := rangeOf(t, oh.RunMain(t, main, rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin)))
	want := oh.FeedRange{FromSeq: 10, ThroughSeq: 15, Items: []oh.FeedRangeItem{
		{FeedItem: oh.FeedItem{Seq: 11, Kind: "message.notice", ConversationID: "group-1", RoomConversationID: "room-1", MessageID: "m1"}},
		{FeedItem: oh.FeedItem{Seq: 12, Kind: "message.notice", ConversationID: "dm-1", MessageID: "m2"}, Own: true},
		// MUTATION: a position the topic does not hold left out — "absent" and "not asked" are one.
		{FeedItem: oh.FeedItem{Seq: 13, Kind: oh.FeedItemAbsent}},
		// A gate is a message's alone: another event carries none.
		{FeedItem: oh.FeedItem{Seq: 14, Kind: oh.FeedItemOther}},
		{FeedItem: oh.FeedItem{Seq: 15, Kind: "message.notice", ConversationID: "g-2", MessageID: "m3"}, NotificationsOff: true},
	}}
	gotJSON, _ := json.Marshal(got)
	wantJSON, _ := json.Marshal(want)
	if string(gotJSON) != string(wantJSON) {
		t.Fatalf("the window:\n got %s\nwant %s", gotJSON, wantJSON)
	}
	// MUTATION: another account's topic, or the sender test against the request — the owner is the row's.
	read := rangeRead()
	if read == nil || read.Args != `["`+owner+`","`+owner+`","`+owner+`","user/`+owner+`/feed",10,15]` {
		t.Fatalf("the owner's feed over (10, 15]: %+v", read)
	}
	if oh.Host.Queries[0].Query != oh.MailboxOwnerKeySQL {
		t.Fatalf("the key and the owner are read together: %v", oh.Host.Queries[0])
	}
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.MailboxPeekBudgetKey(mbox)+`"`) {
		t.Fatalf("one unit of the peek budget: %v", oh.Host.TxOps)
	}
	// No sender ever travels.
	if strings.Contains(string(gotJSON), "sender") {
		t.Fatalf("a sender in the answer: %s", gotJSON)
	}
}

func TestRange_aLongerWindowIsClippedToTheNewestAndSaysItsFloor(t *testing.T) {
	positionHost(ownerKeyRow, `{"rows":[]}`)
	got := rangeOf(t, oh.RunMain(t, main, rangeBy(peekKey, mbox, oh.PositionFeed, 3, 503, 200, nowMin)))
	// MUTATION: the oldest 200 read — the wake's own position falls outside the window.
	if got.FromSeq != 303 || got.ThroughSeq != 503 || !got.Clipped || len(got.Items) != 200 ||
		got.Items[0].Seq != 304 || got.Items[199].Seq != 503 || got.Items[199].Kind != oh.FeedItemAbsent {
		t.Fatalf("the newest 200, clipped: from=%d through=%d clipped=%t n=%d", got.FromSeq, got.ThroughSeq, got.Clipped, len(got.Items))
	}
	if read := rangeRead(); read == nil || !strings.HasSuffix(read.Args, `,303,503]`) {
		t.Fatalf("the read covers (303, 503]: %+v", read)
	}
}

func TestRange_aRowOutsideTheWindowIsABrokenRead(t *testing.T) {
	positionHost(ownerKeyRow, `{"rows":[`+fmt.Sprintf(noticeRow, 99, "c", "m", "", 0, 0)+`]}`)
	out := oh.RunMain(t, main, rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin))
	if !strings.Contains(out, `"SERVER_ERROR"`) {
		t.Fatalf("a row at 99 for (10, 15] is refused by name: %s", out)
	}
}

// The key reads its OWN account's feed and nothing else: the account is the
// mailbox row's, and no field of the request names an account or a topic path.
func TestRange_oneAccountCannotReadAnothersFeed(t *testing.T) {
	other := strings.Repeat("c", 32)
	// Account A's key signs a range read naming account B's mailbox: B's row holds B's key.
	bKey := ed25519.NewKeyFromSeed([]byte(strings.Repeat("B", 32)))
	bRow := `{"rows":[{"peek_pub":"` + base64.StdEncoding.EncodeToString(bKey.Public().(ed25519.PublicKey)) + `","user_id":"acct-b"}]}`
	positionHost(bRow, `{"rows":[]}`)
	out := oh.RunMain(t, main, rangeBy(peekKey, other, oh.PositionFeed, 0, 5, 200, nowMin))
	// MUTATION: the request's key believed over the row's — A reads B's feed.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 || rangeRead() != nil {
		t.Fatalf("A's key reads nothing of B's: %s", out)
	}
	// A topic is a kind, never a path: B's feed cannot be named.
	for _, topic := range []string{"user/acct-b/feed", "acct-b/feed", "feed/../acct-b"} {
		host(ownerKeyRow)
		req := rangeBy(peekKey, mbox, topic, 0, 5, 200, nowMin)
		if out := oh.RunMain(t, main, req); !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Errorf("topic %q refused before any read: %s", topic, out)
		}
	}
	// B's own range read reads B's feed, never A's.
	positionHost(bRow, `{"rows":[]}`)
	rangeOf(t, oh.RunMain(t, main, rangeBy(bKey, other, oh.PositionFeed, 0, 5, 200, nowMin)))
	if read := rangeRead(); read == nil || !strings.Contains(read.Args, `"user/acct-b/feed"`) || strings.Contains(read.Args, owner) {
		t.Fatalf("B reads B's feed: %+v", read)
	}
}

// A single read's signature never reads a range, nor a range's a single
// position, nor a page's either: each is signed under its own label.
func TestRange_aSignatureServesOnlyTheKindItSigned(t *testing.T) {
	b64 := base64.StdEncoding.EncodeToString
	// A single read signed over (feed, 15), sent as a range ending at 15.
	single := ed25519.Sign(peekKey, oh.CanonicalFeedPeek(mbox, oh.PositionFeed, 15, nowMin))
	asRange := fmt.Sprintf(`{"mailbox_id":"%s","topic":"feed","after_seq":10,"through_seq":15,"limit":200,"at_min":%d,"sig":"%s"}`,
		mbox, nowMin, b64(single))
	positionHost(ownerKeyRow, `{"rows":[]}`)
	// MUTATION: the single read's label verified for a range read.
	if out := oh.RunMain(t, main, asRange); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a single read's signature reads no range: %s", out)
	}
	// A range signed over (10, 15], sent as a single read of 15.
	rng := ed25519.Sign(peekKey, oh.CanonicalFeedPeekRange(mbox, oh.PositionFeed, 10, 15, 200, nowMin))
	asSingle := fmt.Sprintf(`{"mailbox_id":"%s","topic":"feed","feed_seq":15,"at_min":%d,"sig":"%s"}`, mbox, nowMin, b64(rng))
	positionHost(ownerKeyRow, `{"rows":[]}`)
	// MUTATION: the range's label verified for a single read.
	if out := oh.RunMain(t, main, asSingle); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a range's signature reads no single position: %s", out)
	}
	// A page's signature over after_seq 10, sent as a range from 10.
	page := ed25519.Sign(peekKey, oh.CanonicalMailboxPeek(mbox, 10, nowMin))
	pageAsRange := fmt.Sprintf(`{"mailbox_id":"%s","topic":"feed","after_seq":10,"through_seq":15,"limit":200,"at_min":%d,"sig":"%s"}`,
		mbox, nowMin, b64(page))
	positionHost(ownerKeyRow, `{"rows":[]}`)
	if out := oh.RunMain(t, main, pageAsRange); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a page's signature reads no range: %s", out)
	}
	// Every field the read acts on is signed.
	good := rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin)
	for name, req := range map[string]string{
		"another topic":   strings.Replace(good, `"topic":"feed"`, `"topic":"account"`, 1),
		"another floor":   strings.Replace(good, `"after_seq":10`, `"after_seq":9`, 1),
		"another top":     strings.Replace(good, `"through_seq":15`, `"through_seq":16`, 1),
		"another limit":   strings.Replace(good, `"limit":200`, `"limit":199`, 1),
		"another key":     rangeBy(ed25519.NewKeyFromSeed([]byte(strings.Repeat("x", 32))), mbox, oh.PositionFeed, 10, 15, 200, nowMin),
		"a stale one":     rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin-oh.MailboxPeekWindowMin-1),
		"a future one":    rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin+oh.MailboxPeekWindowMin+1),
		"another mailbox": strings.Replace(good, mbox, strings.Repeat("d", 32), 1),
	} {
		positionHost(ownerKeyRow, `{"rows":[]}`)
		out := oh.RunMain(t, main, req)
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 || rangeRead() != nil {
			t.Errorf("%s: refused, nothing spent, nothing read: %s", name, out)
		}
	}
	// The one refusal: a mailbox with no key, or none at all, is answered alike.
	for name, row := range map[string]string{"no key": noKeyRow, "no mailbox": noMailbox} {
		positionHost(row, `{"rows":[]}`)
		out := oh.RunMain(t, main, good)
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, oh.MailboxPeekRefusal) {
			t.Errorf("%s: the one refusal: %s", name, out)
		}
	}
}

func TestRange_overBudgetReadsNothing(t *testing.T) {
	host(ownerKeyRow)
	oh.Host.TxResults = []string{overSpent}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin))
	if !strings.Contains(out, `"RATE_LIMITED"`) || rangeRead() != nil {
		t.Fatalf("over budget: refused before the read: %s", out)
	}
}

func TestRange_malformedRequestsAreRefusedBeforeAnyRead(t *testing.T) {
	good := rangeBy(peekKey, mbox, oh.PositionFeed, 10, 15, 200, nowMin)
	for req, want := range map[string]string{
		strings.Replace(good, `"topic":"feed"`, `"topic":"inbox"`, 1):        "topic",
		strings.Replace(good, `"topic":"feed",`, ``, 1):                      "topic",
		strings.Replace(good, `"after_seq":10,`, ``, 1):                      "after_seq",
		strings.Replace(good, `"after_seq":10`, `"after_seq":-1`, 1):         "after_seq",
		strings.Replace(good, `"through_seq":15`, `"through_seq":10`, 1):     "through_seq",
		strings.Replace(good, `"through_seq":15,`, ``, 1):                    "through_seq",
		strings.Replace(good, `"limit":200`, `"limit":0`, 1):                 "limit",
		strings.Replace(good, `"limit":200`, `"limit":201`, 1):               "limit",
		strings.Replace(good, `"limit":200,`, ``, 1):                         "limit",
		strings.Replace(good, `"at_min":`, `"at_mi":`, 1):                    "at_min",
		strings.Replace(good, `"limit":200`, `"limit":200,"feed_seq":15`, 1): "feed_seq",
	} {
		host(ownerKeyRow)
		out := oh.RunMain(t, main, req)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, want) || len(oh.Host.Queries) != 0 {
			t.Errorf("%s: want %s refused before any read: %s", req, want, out)
		}
	}
}
