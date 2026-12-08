//go:build !wasip1

// One definition of "hidden" (ghosttrail.go). The predicate's truth table — on
// and off, an exception on the group or none, asked for the group or one of its
// rooms, an exception left with its membership — what "showed itself" holds (a
// message or a reaction that stands, in the group or a room), and their agreement
// with the group-card triggers are EXECUTED on a real SQLite by
// tests/specs/hidden-predicate-agrees.test.ts, from the vectors written here.
// The mention filter's statement is executed by tests/specs/mention-filter-sql.test.ts.
// Regenerate after a deliberate change:
// WRITE_DELIVERY_VECTORS=1 go test -count=1 -run _vector .
package oramahost

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestGhostTrail_vector(t *testing.T) {
	CheckOpsVector(t, "ghost-trail-predicate-ops.json", []OpsVectorEntry{
		// Arguments: the account, then the conversation (HiddenIn's order).
		{Name: "hidden in", Kind: "query", SQL: `SELECT ` + HiddenIn("u", "c").SQL + ` AS hidden`},
		{Name: "ghost trail on", Kind: "query", SQL: `SELECT ` + GhostTrailOnSQL("?") + ` AS ghost`},
		// Arguments: the account, the group twice, the account, the group twice (ShowedIn's order).
		{Name: "showed in", Kind: "query", SQL: `SELECT ` + ShowedIn("u", "g").SQL + ` AS showed`},
		// Arguments: HiddenIn's, then ShowedIn's.
		{Name: "card may stand", Kind: "query", SQL: `SELECT ` + CardMayStand("u", "g").SQL + ` AS may_stand`},
		// Arguments: the ids as a JSON array, the conversation three times.
		{Name: "mentionable", Kind: "query", SQL: MentionableQuery("c", nil).SQL},
	})
}

// HiddenIn binds what HiddenInSQL("?", "?") takes, in its order: the account
// twice (the flag, the exception's row), then the conversation twice (the room's
// group, or the conversation itself).
func TestHiddenIn_bindsTheAccountTwiceThenTheConversationTwice(t *testing.T) {
	c := HiddenIn("user-1", "c-1")
	// MUTATION: the arguments in another order — the exception is looked up for
	// a conversation named as an account and never found.
	if !reflect.DeepEqual(c.Args, []interface{}{"user-1", "user-1", "c-1", "c-1"}) ||
		strings.Count(c.SQL, "?") != len(c.Args) {
		t.Fatalf("HiddenIn binds %v for %d placeholders", c.Args, strings.Count(c.SQL, "?"))
	}
	// The flag, never the retired second column.
	if !strings.Contains(c.SQL, "ghost_trail_enabled") || strings.Contains(c.SQL, "read_receipts_enabled") ||
		strings.Contains(c.SQL, "conversation_privacy_exceptions") {
		t.Fatalf("one flag and the participant row's exception: %s", c.SQL)
	}
}

// ShowedIn binds the account, then the group twice, once for messages and once
// for reactions; CardMayStand binds HiddenIn's arguments, then ShowedIn's.
func TestShowedIn_bindsItsArgumentsInTheExpressionsOrder(t *testing.T) {
	c := ShowedIn("user-1", "g-1")
	// MUTATION: the arguments in another order — a group named as an account finds no message.
	if !reflect.DeepEqual(c.Args, []interface{}{"user-1", "g-1", "g-1", "user-1", "g-1", "g-1"}) ||
		strings.Count(c.SQL, "?") != len(c.Args) {
		t.Fatalf("ShowedIn binds %v for %d placeholders", c.Args, strings.Count(c.SQL, "?"))
	}
	m := CardMayStand("user-1", "g-1")
	want := append(append([]interface{}{}, HiddenIn("user-1", "g-1").Args...), c.Args...)
	if !reflect.DeepEqual(m.Args, want) || strings.Count(m.SQL, "?") != len(m.Args) {
		t.Fatalf("CardMayStand binds %v for %d placeholders", m.Args, strings.Count(m.SQL, "?"))
	}
}

func TestMentionsIn_namesOnlyWhatTheKeyHolds(t *testing.T) {
	for _, c := range []struct {
		meta  string
		named bool
		ids   []string
		bad   bool
	}{
		{"", false, nil, false},
		{`{"reply_to":"m-1"}`, false, nil, false},
		{`{"mentioned_user_ids":["a","b"]}`, true, []string{"a", "b"}, false},
		{`{"mentioned_user_ids":[]}`, true, []string{}, false},
		{`{"mentioned_user_ids":"a"}`, false, nil, true},
		{`[1]`, false, nil, true},
	} {
		ids, named, err := MentionsIn(c.meta)
		if (err != nil) != c.bad || named != c.named || (c.named && !reflect.DeepEqual(ids, c.ids)) {
			t.Errorf("%s: ids %v named %v err %v", c.meta, ids, named, err)
		}
	}
}

func TestWithMentions_replacesTheOneKeyAndKeepsEveryOther(t *testing.T) {
	meta := `{"attachments":[{"id":"f-1","size":12}],"mentioned_user_ids":["a","hidden"],"reply_to_message_id":"m-1"}`
	out, err := WithMentions(meta, []string{"a"})
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]interface{}
	_ = json.Unmarshal([]byte(out), &got)
	_ = json.Unmarshal([]byte(meta), &want)
	want["mentioned_user_ids"] = []interface{}{"a"}
	// MUTATION: the metadata rebuilt from known keys — an attachment or a reply
	// the filter does not know is dropped from the stored message.
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("one key replaced, the rest kept: %s", out)
	}
	// Every id cut: an empty list, never a null a reader trips on.
	if out, _ := WithMentions(meta, nil); !strings.Contains(out, `"mentioned_user_ids":[]`) {
		t.Fatalf("no one left is an empty list: %s", out)
	}
}

// A failed read is said, never "everyone can be mentioned".
func TestMentionableAmong_aFailedReadIsNotAll(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{`{"results":[{"rows":[],"error":"leader unavailable"}]}`}
	// MUTATION: the failure taken for the ids as sent.
	if kept, ok := MentionableAmong("c-1", []string{"a"}); ok || kept != nil {
		t.Fatalf("a failed read keeps nobody and says so; got %v %v", kept, ok)
	}
	ResetHost()
	Host.BatchResults = []string{`{"results":[{"rows":[{"user_id":"a"}],"error":""}]}`}
	if kept, ok := MentionableAmong("c-1", []string{"a", "b"}); !ok || !reflect.DeepEqual(kept, []string{"a"}) {
		t.Fatalf("the rows read are the ids kept; got %v %v", kept, ok)
	}
}
