//go:build !wasip1

package oramahost

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// The one projection a device maps a wake's position with. Every
// event kind a wake is about gives the ids its notification is composed from,
// and nothing else; another kind is `other`, nothing there is `absent`.
func TestFeedItemOf_projectsOnlyWhatANotificationNeeds(t *testing.T) {
	row := func(typ, conv, msg, space, device, parent string) []FeedPeekRow {
		return []FeedPeekRow{{Type: typ, ConversationID: conv, MessageID: msg, SpaceID: space, DeviceID: device, ParentGroupID: parent}}
	}
	for name, c := range map[string]struct {
		topic string
		rows  []FeedPeekRow
		want  FeedItem
	}{
		"a group's message": {PositionFeed, row(EventMessageNotice, "g", "m", "", "", ""),
			FeedItem{Seq: 7, Kind: EventMessageNotice, ConversationID: "g", MessageID: "m"}},
		// MUTATION: the room left as the conversation — the tap opens a room with
		// no group header.
		"a room's message": {PositionFeed, row(EventMessageNotice, "r", "m", "", "", "g"),
			FeedItem{Seq: 7, Kind: EventMessageNotice, ConversationID: "g", RoomConversationID: "r", MessageID: "m"}},
		"an invitation": {PositionFeed, row(EventConversationCreated, "g", "", "", "", ""),
			FeedItem{Seq: 7, Kind: EventConversationCreated, ConversationID: "g"}},
		"a Space": {PositionFeed, row(EventSpaceStarted, "g", "", "s", "", ""),
			FeedItem{Seq: 7, Kind: EventSpaceStarted, ConversationID: "g", SpaceID: "s"}},
		// A read is matched as it was read: a room's own id, never its group's.
		"a read": {PositionFeed, row(EventCursorAdvanced, "r", "", "", "", "g"),
			FeedItem{Seq: 7, Kind: EventCursorAdvanced, ConversationID: "r"}},
		"a device's event": {PositionAccount, row("device.join_requested", "", "", "", "d", ""),
			FeedItem{Seq: 7, Kind: "device.join_requested", DeviceID: "d"}},
		// MUTATION: another kind passed with its ids — a position becomes a way
		// to read any event's ids.
		"another kind": {PositionFeed, row("profile.updated", "c", "m", "", "", ""),
			FeedItem{Seq: 7, Kind: FeedItemOther}},
		"an account event naming no device": {PositionAccount, row("recovery.cancelled", "c", "", "", "", ""),
			FeedItem{Seq: 7, Kind: FeedItemOther}},
		"a notice missing its message": {PositionFeed, row(EventMessageNotice, "g", "", "", "", ""),
			FeedItem{Seq: 7, Kind: FeedItemOther}},
		"nothing there": {PositionFeed, nil, FeedItem{Seq: 7, Kind: FeedItemAbsent}},
	} {
		if got := FeedItemOf(c.topic, 7, c.rows); got != c.want {
			t.Errorf("%s: %+v, want %+v", name, got, c.want)
		}
	}
}

func TestFeedPositionsOp_isOneStatementForTheChunkOnTheRefsTopic(t *testing.T) {
	op := FeedPositionsOp(FeedRef{Topic: PositionAccount, Field: FieldDeviceID, Value: "d"}, []string{"a", "b"})
	raw, _ := json.Marshal(op.Args)
	if op.SQL != FeedPositionsSQL || string(raw) != `["/account","/account",256,"","","$.device_id","d","[\"a\",\"b\"]"]` {
		t.Fatalf("%s", raw)
	}
	for name, ref := range map[string]FeedRef{
		"another topic": {Topic: "inbox", Field: FieldMessageID, Value: "m"},
		"no field":      {Topic: PositionFeed, Value: "m"},
		"no value":      {Topic: PositionFeed, Field: FieldMessageID},
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: a ref built wrong is this code's fault", name)
				}
			}()
			FeedPositionsOp(ref, []string{"a"})
		}()
	}
}

// A failed read is an error, never "no position"; an account the read gives 0
// is absent.
func TestFeedPositions_aFailedReadIsAnError(t *testing.T) {
	ResetHost()
	ref := FeedRef{Topic: PositionFeed, EventType: EventMessageNotice, Field: FieldMessageID, Value: "m"}
	if _, err := FeedPositions(ref, []string{"a"}); err == nil {
		t.Fatal("an unscripted read fails")
	}
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"user_id":"a","seq":12},{"user_id":"b","seq":0}]}`}
	got, err := FeedPositions(ref, []string{"a", "b"})
	if err != nil || got["a"] != 12 || len(got) != 1 {
		t.Fatalf("a at 12, b absent: %v %v", got, err)
	}
}

// tests/vectors/feed-peek.json: the bytes a position read and a range read
// sign, and the Go reference signatures, read by the extension's Swift signer
// (tests/harness/ios-nse-peek) and the app's TS check (wake-positions-sql).
//
// WRITE_FEED_PEEK_VECTORS=1 go test -count=1 -run TestFeedPeek_sharedVectors .
func TestFeedPeek_sharedVectors(t *testing.T) {
	type vector struct {
		Name      string `json:"name"`
		SeedHex   string `json:"seed_hex"`
		PubB64    string `json:"peek_pub_b64"`
		MailboxID string `json:"mailbox_id"`
		Topic     string `json:"topic"`
		FeedSeq   int64  `json:"feed_seq"`
		AtMin     int64  `json:"at_min"`
		BytesHex  string `json:"signed_bytes_hex"`
		SigB64    string `json:"sig_b64"`
	}
	type rangeVector struct {
		Name       string `json:"name"`
		SeedHex    string `json:"seed_hex"`
		PubB64     string `json:"peek_pub_b64"`
		MailboxID  string `json:"mailbox_id"`
		Topic      string `json:"topic"`
		AfterSeq   int64  `json:"after_seq"`
		ThroughSeq int64  `json:"through_seq"`
		Limit      int64  `json:"limit"`
		AtMin      int64  `json:"at_min"`
		BytesHex   string `json:"signed_bytes_hex"`
		SigB64     string `json:"sig_b64"`
	}
	keyOf := func(seed string) ed25519.PrivateKey { return ed25519.NewKeyFromSeed([]byte(strings.Repeat(seed, 32))) }
	pubOf := func(key ed25519.PrivateKey) string {
		return base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
	}
	mk := func(name, seed, mailbox, topic string, seq, atMin int64) vector {
		key := keyOf(seed)
		bytes := CanonicalFeedPeek(mailbox, topic, seq, atMin)
		return vector{name, hex.EncodeToString(key.Seed()), pubOf(key),
			mailbox, topic, seq, atMin, hex.EncodeToString(bytes),
			base64.StdEncoding.EncodeToString(ed25519.Sign(key, bytes))}
	}
	mkRange := func(name, seed, mailbox, topic string, after, through, limit, atMin int64) rangeVector {
		key := keyOf(seed)
		bytes := CanonicalFeedPeekRange(mailbox, topic, after, through, limit, atMin)
		return rangeVector{name, hex.EncodeToString(key.Seed()), pubOf(key),
			mailbox, topic, after, through, limit, atMin, hex.EncodeToString(bytes),
			base64.StdEncoding.EncodeToString(ed25519.Sign(key, bytes))}
	}
	cases := []vector{
		mk("a message on the feed", "s", strings.Repeat("b", 32), PositionFeed, 42, 29400000),
		mk("a device on the account topic", "\x07", "00112233445566778899aabbccddeeff", PositionAccount, 4294967296, 29400123),
	}
	rangeCases := []rangeVector{
		mkRange("a catch-up of the feed", "s", strings.Repeat("b", 32), PositionFeed, 37, 42, FeedPeekRangeMax, 29400000),
		mkRange("from nothing told, past 32 bits", "\x07", "00112233445566778899aabbccddeeff", PositionFeed, 0, 4294967296, 1, 29400123),
	}
	out, _ := json.MarshalIndent(map[string]interface{}{
		"_about": "The bytes a mailbox's peek key signs for a POSITION read (label " + LabelFeedPeek +
			") and a RANGE read (the iPhone's catch-up, label " + LabelFeedPeekRange +
			"), and the Go reference signatures. Written by oramahost/feedposition_test.go; read by Swift (tests/harness/ios-nse-peek) and TS (tests/specs/wake-positions-sql.test.ts).",
		"cases":       cases,
		"range_cases": rangeCases,
	}, "", "  ")
	path := filepath.Join("..", "..", "tests", "vectors", "feed-peek.json")
	if os.Getenv("WRITE_FEED_PEEK_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil || string(want) != string(out)+"\n" {
		t.Fatalf("tests/vectors/feed-peek.json is stale: WRITE_FEED_PEEK_VECTORS=1 go test -count=1 -run TestFeedPeek_sharedVectors . (%v)", err)
	}
	for _, c := range cases {
		pub, _ := base64.StdEncoding.DecodeString(c.PubB64)
		sig, _ := base64.StdEncoding.DecodeString(c.SigB64)
		if !VerifyFeedPeek(pub, sig, c.MailboxID, c.Topic, c.FeedSeq, c.AtMin) {
			t.Fatalf("%s: does not verify", c.Name)
		}
		// MUTATION: the page's label — a page's signature reads a position.
		if VerifyMailboxPeek(pub, sig, c.MailboxID, c.FeedSeq, c.AtMin) {
			t.Fatalf("%s: a position's signature is a page's", c.Name)
		}
		// MUTATION: the range's label — a position's signature reads a range ending there.
		if VerifyFeedPeekRange(pub, sig, c.MailboxID, c.Topic, c.FeedSeq-1, c.FeedSeq, 1, c.AtMin) {
			t.Fatalf("%s: a position's signature is a range's", c.Name)
		}
	}
	for _, c := range rangeCases {
		pub, _ := base64.StdEncoding.DecodeString(c.PubB64)
		sig, _ := base64.StdEncoding.DecodeString(c.SigB64)
		if !VerifyFeedPeekRange(pub, sig, c.MailboxID, c.Topic, c.AfterSeq, c.ThroughSeq, c.Limit, c.AtMin) {
			t.Fatalf("%s: does not verify", c.Name)
		}
		// MUTATION: the single read's label — a range's signature reads its top position.
		if VerifyFeedPeek(pub, sig, c.MailboxID, c.Topic, c.ThroughSeq, c.AtMin) {
			t.Fatalf("%s: a range's signature is a position's", c.Name)
		}
		if VerifyMailboxPeek(pub, sig, c.MailboxID, c.AfterSeq, c.AtMin) {
			t.Fatalf("%s: a range's signature is a page's", c.Name)
		}
	}
}

func TestFeedRange_everyPositionOnceAbsenceNamedGatesOnMessagesAlone(t *testing.T) {
	notice := func(seq int64, conv, msg, parent string, own, off int) FeedPeekRangeRow {
		return FeedPeekRangeRow{Seq: seq, FeedPeekRow: FeedPeekRow{Type: EventMessageNotice, ConversationID: conv,
			MessageID: msg, ParentGroupID: parent}, Own: own, NotificationsOff: off}
	}
	rows := []FeedPeekRangeRow{
		notice(5, "room", "m1", "group", 0, 0),
		notice(7, "dm", "m2", "", 1, 1),
		{Seq: 8, FeedPeekRow: FeedPeekRow{Type: EventCursorAdvanced, ConversationID: "dm"}, Own: 1, NotificationsOff: 1},
	}
	got, err := FeedRangeOf(PositionFeed, 4, 8, false, rows)
	if err != nil {
		t.Fatal(err)
	}
	want := FeedRange{FromSeq: 4, ThroughSeq: 8, Items: []FeedRangeItem{
		{FeedItem: FeedItem{Seq: 5, Kind: EventMessageNotice, ConversationID: "group", RoomConversationID: "room", MessageID: "m1"}},
		{FeedItem: FeedItem{Seq: 6, Kind: FeedItemAbsent}},
		{FeedItem: FeedItem{Seq: 7, Kind: EventMessageNotice, ConversationID: "dm", MessageID: "m2"}, Own: true, NotificationsOff: true},
		// MUTATION: a gate carried on another event — a read receipt reads as the account's own message.
		{FeedItem: FeedItem{Seq: 8, Kind: EventCursorAdvanced, ConversationID: "dm"}},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("the window:\n got %+v\nwant %+v", got, want)
	}
	if _, err := FeedRangeOf(PositionFeed, 4, 8, false, []FeedPeekRangeRow{notice(9, "c", "m", "", 0, 0)}); err == nil {
		t.Fatal("a row above the window is a broken read")
	}
	if _, err := FeedRangeOf(PositionFeed, 4, 8, false, []FeedPeekRangeRow{notice(4, "c", "m", "", 0, 0)}); err == nil {
		t.Fatal("a row at the floor (exclusive) is a broken read")
	}
	if _, err := FeedRangeOf(PositionFeed, 4, 8, false, []FeedPeekRangeRow{notice(6, "c", "m", "", 0, 0), notice(6, "c", "m", "", 0, 0)}); err == nil {
		t.Fatal("two rows at one position is a broken read")
	}
	for _, c := range []struct {
		after, through, limit, floor int64
		clipped                      bool
	}{
		{0, 5, 200, 0, false}, {10, 210, 200, 10, false}, {9, 210, 200, 10, true}, {0, 4294967296, 1, 4294967295, true},
	} {
		floor, clipped := FeedRangeFloor(c.after, c.through, c.limit)
		if floor != c.floor || clipped != c.clipped {
			t.Errorf("(%d, %d] limit %d: floor %d clipped %t", c.after, c.through, c.limit, floor, clipped)
		}
	}
}
