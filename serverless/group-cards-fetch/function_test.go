//go:build !wasip1

// group-cards.fetch serves a group's sealed card keys to a member of that group and
// to nobody else, and answers every absence the same way. Which rows the statement
// serves — current, accepted, visible members' alone — is executed on real rows in
// tests/specs/group-cards-fetch-sql.test.ts.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"me","is_active":1}]`
	isMember = `[{"c":1}]`
	noMember = `[]`
)

// run: a finished caller, its membership of the conversation, then the rows read.
func run(t *testing.T, membership, rows, body string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, membership, rows}
	return oh.RunMain(t, main, body)
}

func cards(t *testing.T, ack string) []map[string]interface{} {
	t.Helper()
	var out struct {
		OK     bool `json:"ok"`
		Result struct {
			Cards []map[string]interface{} `json:"cards"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &out); err != nil || !out.OK || out.Result.Cards == nil {
		t.Fatalf("answered %s", ack)
	}
	return out.Result.Cards
}

func readOf(t *testing.T) oh.SQLCall {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if q.Query == readSQL {
			return q
		}
	}
	t.Fatalf("the function never read the cards; it read %v", oh.Host.Queries)
	return oh.SQLCall{}
}

func TestFetch_aMemberIsServedTheRowsThatStandAndNothingAboutTheRest(t *testing.T) {
	ack := run(t, isMember,
		`[{"user_id":"a","archive_key_id":"KEY-A","profile_epoch":2,"sealed":"SEALED-A"},`+
			`{"user_id":"me","archive_key_id":"KEY-M","profile_epoch":1,"sealed":"SEALED-M"}]`,
		`{"conversation_id":"g-1","user_ids":["a","b","me","stranger"]}`)

	got := cards(t, ack)
	if len(got) != 2 || got[0]["user_id"] != "a" || got[0]["archive_key_id"] != "KEY-A" ||
		got[0]["profile_epoch"] != float64(2) || got[0]["sealed"] != "SEALED-A" || got[1]["user_id"] != "me" {
		t.Fatalf("the rows as stored; got %v", got)
	}
	// MUTATION: an entry per id with a status — a hidden member is told apart from one who never published, and a stranger from both.
	for _, absent := range []string{`"b"`, `"stranger"`, "status", "not_published", "no_access"} {
		if strings.Contains(ack, absent) {
			t.Fatalf("an id with no row is not in the answer at all; got %s", ack)
		}
	}
	for _, c := range got {
		if len(c) != 4 {
			t.Fatalf("a card is four fields; got %v", c)
		}
	}
}

func TestFetch_theReadIsBoundToTheConversationAndTheIdsAskedOnceEach(t *testing.T) {
	run(t, isMember, `[]`, `{"conversation_id":"g-1","user_ids":["a","b","a","me"]}`)

	// MUTATION: the conversation left out of the read — a member of one group reads the cards of another.
	if got := readOf(t).Args; got != `["g-1","[\"a\",\"b\",\"me\"]"]` {
		t.Fatalf("the conversation, then the distinct ids in the order asked; got %s", got)
	}
	// The statement itself keeps to current, accepted, visible members.
	// MUTATION: the join dropped — a row that outlived its member is served.
	for name, term := range map[string]string{
		"its member's own row": "ON p.conversation_id = k.conversation_id AND p.user_id = k.user_id",
		"current":              "p.left_at IS NULL",
		"accepted":             "COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'",
		"visible":              "NOT " + oh.HiddenInSQL("k.user_id", "k.conversation_id"),
		"this conversation":    "k.conversation_id = ?",
	} {
		if !strings.Contains(readSQL, term) {
			t.Fatalf("the read serves only %s; got %s", name, readSQL)
		}
	}
}

func TestFetch_noRowsIsAnEmptyListNeverNull(t *testing.T) {
	ack := run(t, isMember, `[]`, `{"conversation_id":"g-1","user_ids":["a"]}`)
	// MUTATION: a nil slice answered — the client reads `cards: null`.
	if !strings.Contains(ack, `"cards":[]`) {
		t.Fatalf("an empty list; got %s", ack)
	}
}

func TestFetch_someoneWhoIsNotAMemberIsRefusedByNameAndReadsNothing(t *testing.T) {
	ack := run(t, noMember, `[{"user_id":"a","archive_key_id":"K","profile_epoch":1,"sealed":"S"}]`,
		`{"conversation_id":"g-1","user_ids":["a"]}`)

	// MUTATION: the gate dropped — anyone with an account reads which members of any group published.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, `"reason":"`+oh.ReasonNotAParticipant+`"`) ||
		strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("not a participant, by name; got %s", ack)
	}
	for _, q := range oh.Host.Queries {
		if q.Query == readSQL {
			t.Fatal("no card is read for someone who is not a member")
		}
	}
	// The membership asked is the caller's own, in the conversation named.
	asked := false
	for _, q := range oh.Host.Queries {
		asked = asked || (q.Query == oh.ParticipationSQL && q.Args == `["g-1","me"]`)
	}
	if !asked {
		t.Fatalf("the caller's membership of g-1; got %v", oh.Host.Queries)
	}
}

func TestFetch_aMembershipThatCouldNotBeReadIsRetryableNeverARefusal(t *testing.T) {
	ack := run(t, ``, `[]`, `{"conversation_id":"g-1","user_ids":["a"]}`)
	// MUTATION: a failed read taken for "not a member" — the device drops a group it is in.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", ack)
	}
}

func TestFetch_aReadThatFailedIsRetryableNeverAnEmptyAnswer(t *testing.T) {
	ack := run(t, isMember, ``, `{"conversation_id":"g-1","user_ids":["a"]}`)
	// MUTATION: a failed read answered as no cards — every member reads as "has not published".
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed read is said; got %s", ack)
	}
}

func TestFetch_anUnfinishedAccountReadsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"me","is_active":0}]`, isMember, `[]`}
	ack := oh.RunMain(t, main, `{"conversation_id":"g-1","user_ids":["a"]}`)
	if !strings.Contains(ack, `"ACCOUNT_UNFINISHED"`) {
		t.Fatalf("an unfinished account is refused; got %s", ack)
	}
}

func TestFetch_theRequestIsBoundedAndNamed(t *testing.T) {
	ids := func(n int) string {
		list := make([]string, n)
		for i := range list {
			list[i] = "u-" + strconv.Itoa(i)
		}
		raw, _ := json.Marshal(list)
		return string(raw)
	}
	for name, body := range map[string]string{
		"no ids":       `{"conversation_id":"g-1","user_ids":[]}`,
		"ids absent":   `{"conversation_id":"g-1"}`,
		"an empty id":  `{"conversation_id":"g-1","user_ids":["a",""]}`,
		"101 ids":      `{"conversation_id":"g-1","user_ids":` + ids(101) + `}`,
		"not a string": `{"conversation_id":"g-1","user_ids":[7]}`,
	} {
		t.Run(name, func(t *testing.T) {
			ack := run(t, isMember, `[]`, body)
			// MUTATION: no bound — one call reads a whole group and the statement's list grows without limit.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
				t.Fatalf("refused before anything is read; got %s after %v", ack, oh.Host.Queries)
			}
			if name != "not a string" && (!strings.Contains(ack, `"reason":"user_ids_required"`) || !strings.Contains(ack, `"max":100`)) {
				t.Fatalf("by name, with the bound; got %s", ack)
			}
		})
	}
	if ack := run(t, isMember, `[]`, `{"user_ids":["a"]}`); !strings.Contains(ack, `"reason":"conversation_id_required"`) || len(oh.Host.Queries) != 0 {
		t.Fatalf("a conversation is required; got %s", ack)
	}
	// Exactly 100 is a request like any other.
	if ack := run(t, isMember, `[]`, `{"conversation_id":"g-1","user_ids":`+ids(100)+`}`); !strings.Contains(ack, `"cards":[]`) {
		t.Fatalf("100 ids are served; got %s", ack)
	}
}

func TestFetch_changesNothing(t *testing.T) {
	run(t, isMember, `[]`, `{"conversation_id":"g-1","user_ids":["a"]}`)
	if oh.Wrote() || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a read writes and publishes nothing; got %v %v", oh.Host.TxOps, oh.Host.Publishes)
	}
}
