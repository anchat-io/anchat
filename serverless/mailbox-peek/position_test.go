//go:build !wasip1

// A position read: an account wake names no id, only `p`,
// the seq of the event it is about on the account's own topic; the extension
// reads that one event here, under the mailbox's peek key, as ids.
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

const owner = "acct-owner"

var ownerKeyRow = `{"rows":[{"peek_pub":"` + peekPub + `","user_id":"` + owner + `"}]}`

// positionBy is a position read for `mailbox` signed by `key`.
func positionBy(key ed25519.PrivateKey, mailbox, topic string, feedSeq, atMin int64) string {
	sig := ed25519.Sign(key, oh.CanonicalFeedPeek(mailbox, topic, feedSeq, atMin))
	return fmt.Sprintf(`{"mailbox_id":"%s","topic":"%s","feed_seq":%d,"at_min":%d,"sig":"%s"}`,
		mailbox, topic, feedSeq, atMin, base64.StdEncoding.EncodeToString(sig))
}

// positionHost scripts the key row, the budget and the event read.
func positionHost(keyRow, eventRows string) {
	host(keyRow)
	oh.Host.TxResults = []string{spent}
	oh.Host.QueryResults = append(oh.Host.QueryResults, eventRows)
}

func itemOf(t *testing.T, out string) oh.FeedItem {
	t.Helper()
	var a struct {
		OK     bool        `json:"ok"`
		Result oh.FeedItem `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || !a.OK {
		t.Fatalf("an item: %s", out)
	}
	return a.Result
}

func TestPosition_aRoomsMessageIsItsGroupWithTheRoom(t *testing.T) {
	positionHost(ownerKeyRow, `{"rows":[{"type":"message.notice","conversation_id":"room-1","message_id":"m1",`+
		`"space_id":"","device_id":"","parent_group_id":"group-1"}]}`)
	out := oh.RunMain(t, main, positionBy(peekKey, mbox, oh.PositionFeed, 42, nowMin))
	got := itemOf(t, out)
	if got != (oh.FeedItem{Seq: 42, Kind: "message.notice", ConversationID: "group-1", RoomConversationID: "room-1", MessageID: "m1"}) {
		t.Fatalf("the group, the room and the message: %+v", got)
	}
	// MUTATION: another account's topic read, or the seq ignored — the key reads
	// the OWNER's own feed, at the position asked.
	var read *oh.SQLCall
	for i := range oh.Host.Queries {
		if oh.Host.Queries[i].Query == oh.FeedPeekItemSQL {
			read = &oh.Host.Queries[i]
		}
	}
	if read == nil || read.Args != `["user/`+owner+`/feed",42]` {
		t.Fatalf("the owner's feed at 42: %+v", read)
	}
	if oh.Host.Queries[0].Query != oh.MailboxOwnerKeySQL {
		t.Fatalf("the key and the owner are read together: %v", oh.Host.Queries[0])
	}
	// The budget is the mailbox's peek budget, charged before the read.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], `"`+oh.MailboxPeekBudgetKey(mbox)+`"`) {
		t.Fatalf("one unit of the peek budget: %v", oh.Host.TxOps)
	}
}

func TestPosition_theAccountTopicNamesTheDeviceAlone(t *testing.T) {
	positionHost(ownerKeyRow, `{"rows":[{"type":"device.join_requested","conversation_id":"","message_id":"",`+
		`"space_id":"","device_id":"ios-new","parent_group_id":""}]}`)
	out := oh.RunMain(t, main, positionBy(peekKey, mbox, oh.PositionAccount, 9, nowMin))
	if got := itemOf(t, out); got != (oh.FeedItem{Seq: 9, Kind: "device.join_requested", DeviceID: "ios-new"}) {
		t.Fatalf("the device: %+v", got)
	}
	if !strings.Contains(oh.Host.Queries[len(oh.Host.Queries)-1].Args, `"user/`+owner+`/account"`) {
		t.Fatalf("the account topic: %v", oh.Host.Queries)
	}
}

// Two facts, two names: nothing at that seq is `absent`, an event a
// notification takes nothing from is `other`.
func TestPosition_absentAndOtherAreTwoAnswers(t *testing.T) {
	positionHost(ownerKeyRow, `{"rows":[]}`)
	if got := itemOf(t, oh.RunMain(t, main, positionBy(peekKey, mbox, oh.PositionFeed, 3, nowMin))); got.Kind != oh.FeedItemAbsent {
		t.Fatalf("absent: %+v", got)
	}
	positionHost(ownerKeyRow, `{"rows":[{"type":"profile.updated","conversation_id":"c","message_id":"",`+
		`"space_id":"","device_id":"","parent_group_id":""}]}`)
	got := itemOf(t, oh.RunMain(t, main, positionBy(peekKey, mbox, oh.PositionFeed, 3, nowMin)))
	// MUTATION: an event of another kind passed through with its ids.
	if got != (oh.FeedItem{Seq: 3, Kind: oh.FeedItemOther}) {
		t.Fatalf("other, and no id: %+v", got)
	}
}

// A page's signature never reads a position, nor a position's a page: each
// is signed under its own label.
func TestPosition_aSignatureServesOnlyTheKindItSigned(t *testing.T) {
	// A page request signed over the same numbers, sent as a position read.
	pageSig := ed25519.Sign(peekKey, oh.CanonicalMailboxPeek(mbox, 42, nowMin))
	req := fmt.Sprintf(`{"mailbox_id":"%s","topic":"feed","feed_seq":42,"at_min":%d,"sig":"%s"}`,
		mbox, nowMin, base64.StdEncoding.EncodeToString(pageSig))
	positionHost(ownerKeyRow, `{"rows":[]}`)
	// MUTATION: the page's label verified for a position read.
	if out := oh.RunMain(t, main, req); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a page's signature reads no position: %s", out)
	}
	// The topic and the seq are signed.
	for name, req := range map[string]string{
		"another topic": strings.Replace(positionBy(peekKey, mbox, oh.PositionFeed, 42, nowMin), `"topic":"feed"`, `"topic":"account"`, 1),
		"another seq":   strings.Replace(positionBy(peekKey, mbox, oh.PositionFeed, 42, nowMin), `"feed_seq":42`, `"feed_seq":43`, 1),
		"another key":   positionBy(ed25519.NewKeyFromSeed([]byte(strings.Repeat("x", 32))), mbox, oh.PositionFeed, 42, nowMin),
		"a stale one":   positionBy(peekKey, mbox, oh.PositionFeed, 42, nowMin-oh.MailboxPeekWindowMin-1),
	} {
		positionHost(ownerKeyRow, `{"rows":[]}`)
		out := oh.RunMain(t, main, req)
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
			t.Errorf("%s: refused and nothing spent: %s", name, out)
		}
	}
}

func TestPosition_malformedRequestsAreRefusedBeforeAnyRead(t *testing.T) {
	good := positionBy(peekKey, mbox, oh.PositionFeed, 42, nowMin)
	for req, want := range map[string]string{
		strings.Replace(good, `"topic":"feed"`, `"topic":"inbox"`, 1): "topic",
		strings.Replace(good, `"topic":"feed",`, ``, 1):               "topic",
		strings.Replace(good, `"feed_seq":42`, `"feed_seq":0`, 1):     "feed_seq",
		strings.Replace(good, `"feed_seq":42,`, ``, 1):                "feed_seq",
		// One request asks one thing: a page or a position.
		strings.Replace(good, `"feed_seq":42`, `"feed_seq":42,"after_seq":0`, 1): "after_seq",
	} {
		host(ownerKeyRow)
		out := oh.RunMain(t, main, req)
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, want) || len(oh.Host.Queries) != 0 {
			t.Errorf("%s: want %s refused before any read: %s", req, want, out)
		}
	}
}
