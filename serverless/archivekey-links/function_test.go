//go:build !wasip1

// archivekey.links serves a conversation's links between archive keys to a member
// of that conversation and to nobody else, never says who filed one, and bounds
// its answer. Which rows the statement serves — those of the conversation and the
// keys asked, alone — is executed on real rows in
// tests/specs/archivekey-links-sql.test.ts.
package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"me","is_active":1}]`
	isMember = `[{"c":1}]`
	noMember = `[]`
)

func keyID(seed int) string {
	raw := make([]byte, keyIDBytes)
	for i := range raw {
		raw[i] = byte(i*7 + seed)
	}
	raw[0], raw[1] = byte(seed>>8), byte(seed)
	return base64.StdEncoding.EncodeToString(raw)
}

var keyA, keyB, keyC = keyID(1), keyID(2), keyID(3)

// ask is a request for the links of g-1 sealed under the keys named.
func ask(keys ...string) string {
	raw, _ := json.Marshal(map[string]interface{}{"conversation_id": "g-1", "key_ids": keys})
	return string(raw)
}

// run: a finished caller, its membership of the conversation, then the rows read.
func run(t *testing.T, membership, rows, body string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, membership, rows}
	return oh.RunMain(t, main, body)
}

// stored is n rows as the statement returns them, at seqs 7, 10, 13, ...
func stored(n int) string {
	rows := make([]map[string]interface{}, n)
	for i := range rows {
		rows[i] = map[string]interface{}{"seq": 7 + 3*i, "key_id": keyC, "prev_key_id": keyID(100 + i), "sealed": "SEALED"}
	}
	raw, _ := json.Marshal(rows)
	return string(raw)
}

type answer struct {
	OK     bool `json:"ok"`
	Result struct {
		Links []map[string]interface{} `json:"links"`
		More  *bool                    `json:"more"`
		Next  *int64                   `json:"next_seq"`
	} `json:"result"`
}

func answered(t *testing.T, ack string) answer {
	t.Helper()
	var out answer
	if err := json.Unmarshal([]byte(ack), &out); err != nil || !out.OK || out.Result.Links == nil {
		t.Fatalf("answered %s", ack)
	}
	return out
}

func readOf(t *testing.T) oh.SQLCall {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if q.Query == readSQL {
			return q
		}
	}
	t.Fatalf("the function never read the links; it read %v", oh.Host.Queries)
	return oh.SQLCall{}
}

func TestLinks_aMemberIsServedTheLinksAndNeverWhoFiledThem(t *testing.T) {
	ack := run(t, isMember,
		`[{"seq":4,"key_id":"`+keyC+`","prev_key_id":"`+keyB+`","sealed":"SEALED-1"},`+
			`{"seq":9,"key_id":"`+keyC+`","prev_key_id":"`+keyB+`","sealed":"SEALED-2"}]`,
		ask(keyC, keyA))

	got := answered(t, ack)
	if len(got.Result.Links) != 2 || got.Result.Links[0]["key_id"] != keyC || got.Result.Links[0]["prev_key_id"] != keyB ||
		got.Result.Links[0]["sealed"] != "SEALED-1" || got.Result.Links[1]["sealed"] != "SEALED-2" ||
		got.Result.Links[0]["seq"] != float64(4) || got.Result.Links[1]["seq"] != float64(9) {
		t.Fatalf("the rows as stored, two members' rows for one pair both served; got %v", got.Result.Links)
	}
	// MUTATION: the writer selected — every member reads which member's device filed each link.
	for _, l := range got.Result.Links {
		if len(l) != 4 {
			t.Fatalf("a link is four fields; got %v", l)
		}
	}
	if strings.Contains(ack, "user_id") || strings.Contains(strings.SplitN(readSQL, "FROM", 2)[0], "user_id") {
		t.Fatalf("who filed a link is not served; got %s", ack)
	}
	// An answer that was not cut says nothing of more.
	if got.Result.More != nil || got.Result.Next != nil {
		t.Fatalf("no `more` and no `next_seq` on a whole answer; got %s", ack)
	}
}

func TestLinks_theReadIsBoundToTheConversationAndTheKeysAskedOnceEach(t *testing.T) {
	run(t, isMember, `[]`, ask(keyC, keyB, keyC))

	// MUTATION: the conversation left out of the read — a member of one group reads the links of another.
	want, _ := json.Marshal([]interface{}{"g-1", `["` + keyC + `","` + keyB + `"]`, 0, 401})
	if got := readOf(t).Args; got != string(want) {
		t.Fatalf("the conversation, the distinct keys in the order asked, the start, the bound plus one; got %s", got)
	}
	// MUTATION: no ORDER BY, or another order than the cursor's — a page's last seq is not its highest, and the next page skips rows.
	for name, term := range map[string]string{
		"this conversation":        "WHERE conversation_id = ?",
		"the keys asked":           "key_id IN (SELECT value FROM json_each(?))",
		"after the caller's place": "AND seq > ?",
		"the order filed":          "ORDER BY seq\n",
		"a bound":                  "LIMIT ?",
	} {
		if !strings.Contains(readSQL, term) {
			t.Fatalf("the read holds %s; got %s", name, readSQL)
		}
	}
}

func TestLinks_theAnswerIsCutAtFourHundredAndSaysSo(t *testing.T) {
	// Exactly the bound: whole.
	whole := answered(t, run(t, isMember, stored(400), ask(keyC)))
	if len(whole.Result.Links) != 400 || whole.Result.More != nil {
		t.Fatalf("400 links are a whole answer; got %d, more %v", len(whole.Result.Links), whole.Result.More)
	}
	// One past it: the first 400, and told.
	cut := answered(t, run(t, isMember, stored(401), ask(keyC)))
	// MUTATION: every row read served — one answer grows with a group's whole history of links.
	// MUTATION: cut without `more` — the reader takes a cut answer for every link there is.
	if len(cut.Result.Links) != 400 || cut.Result.More == nil || !*cut.Result.More {
		t.Fatalf("the first 400 with more: true; got %d, more %v", len(cut.Result.Links), cut.Result.More)
	}
	// MUTATION: next_seq the seq of the row read past the bound — the next page starts after a link nobody was served.
	if cut.Result.Next == nil || *cut.Result.Next != int64(7+3*399) || cut.Result.Links[399]["seq"] != float64(7+3*399) {
		t.Fatalf("next_seq is the seq of the last link served; got %v", cut.Result.Next)
	}
	if cut.Result.Links[399]["prev_key_id"] != keyID(100+399) {
		t.Fatalf("the first 400 in the statement's order; got %v", cut.Result.Links[399])
	}
}

func TestLinks_theNextPageStartsAfterThePlaceTheCallerNames(t *testing.T) {
	body := func(after string) string {
		return `{"conversation_id":"g-1","key_ids":["` + keyC + `"],"after_seq":` + after + `}`
	}
	want := func(after int64) string {
		raw, _ := json.Marshal([]interface{}{"g-1", `["` + keyC + `"]`, after, 401})
		return string(raw)
	}
	// MUTATION: after_seq not bound — every page is the first, and a pager never ends.
	for text, after := range map[string]int64{"1204": 1204, "0": 0, "null": 0, "9223372036854775807": 9223372036854775807} {
		run(t, isMember, `[]`, body(text))
		if got := readOf(t).Args; got != want(after) {
			t.Fatalf("after_seq %s reads from %d; got %s", text, after, got)
		}
	}
	// MUTATION: anything taken for a place — a negative or fractional one reads from the start again, silently.
	for _, text := range []string{`-1`, `1.5`, `"7"`, `1e3`, `true`, `[]`, `{}`, `9223372036854775808`} {
		ack := run(t, isMember, `[]`, body(text))
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"reason":"after_seq_malformed"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("after_seq %s is refused by name before anything is read; got %s", text, ack)
		}
	}
}

func TestLinks_noRowsIsAnEmptyListNeverNull(t *testing.T) {
	// The store answers no rows as an empty list, or as null.
	for _, none := range []string{`[]`, `null`} {
		ack := run(t, isMember, none, ask(keyC))
		// MUTATION: a nil slice answered — the client reads `links: null`.
		if !strings.Contains(ack, `"links":[]`) {
			t.Fatalf("an empty list for %s; got %s", none, ack)
		}
	}
}

func TestLinks_someoneWhoIsNotAMemberIsRefusedByNameAndReadsNothing(t *testing.T) {
	ack := run(t, noMember, `[{"key_id":"`+keyC+`","prev_key_id":"`+keyB+`","sealed":"S"}]`, ask(keyC))

	// MUTATION: the gate dropped — anyone with an account reads how often any group replaced its key.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, `"reason":"`+oh.ReasonNotAParticipant+`"`) ||
		strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("not a participant, by name; got %s", ack)
	}
	for _, q := range oh.Host.Queries {
		if q.Query == readSQL {
			t.Fatal("no link is read for someone who is not a member")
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

func TestLinks_aMembershipThatCouldNotBeReadIsRetryableNeverARefusal(t *testing.T) {
	ack := run(t, ``, `[]`, ask(keyC))
	// MUTATION: a failed read taken for "not a member" — the device drops a group it is in.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", ack)
	}
}

func TestLinks_aReadThatFailedIsRetryableNeverAnEmptyAnswer(t *testing.T) {
	ack := run(t, isMember, ``, ask(keyC))
	// MUTATION: a failed read answered as no links — the reader takes the older keys for unreachable.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed read is said; got %s", ack)
	}
}

func TestLinks_anUnfinishedAccountReadsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"me","is_active":0}]`, isMember, `[]`}
	ack := oh.RunMain(t, main, ask(keyC))
	if !strings.Contains(ack, `"ACCOUNT_UNFINISHED"`) {
		t.Fatalf("an unfinished account is refused; got %s", ack)
	}
}

func TestLinks_theRequestIsBoundedAndNamed(t *testing.T) {
	keys := func(n int) []string {
		list := make([]string, n)
		for i := range list {
			list[i] = keyID(1000 + i)
		}
		return list
	}
	short := base64.StdEncoding.EncodeToString(make([]byte, 31))
	long := base64.StdEncoding.EncodeToString(make([]byte, 33))
	for name, body := range map[string]string{
		"no keys":              ask(),
		"keys absent":          `{"conversation_id":"g-1"}`,
		"an empty key id":      ask(keyC, ""),
		"a key id of 31 bytes": ask(short),
		"a key id of 33 bytes": ask(long),
		"a key id not base64":  ask(strings.Repeat("!", keyIDChars)),
		"51 keys":              ask(keys(51)...),
		"not a string":         `{"conversation_id":"g-1","key_ids":[7]}`,
	} {
		t.Run(name, func(t *testing.T) {
			ack := run(t, isMember, `[]`, body)
			// MUTATION: no bound — the statement's list grows without limit.
			// MUTATION: any string taken for a key id — the read is asked about text of any length.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
				t.Fatalf("refused before anything is read; got %s after %v", ack, oh.Host.Queries)
			}
			if name != "not a string" && (!strings.Contains(ack, `"reason":"key_ids_required"`) || !strings.Contains(ack, `"max":50`)) {
				t.Fatalf("by name, with the bound; got %s", ack)
			}
		})
	}
	if ack := run(t, isMember, `[]`, `{"key_ids":["`+keyC+`"]}`); !strings.Contains(ack, `"reason":"conversation_id_required"`) || len(oh.Host.Queries) != 0 {
		t.Fatalf("a conversation is required; got %s", ack)
	}
	// Exactly 50 is a request like any other.
	if ack := run(t, isMember, `[]`, ask(keys(50)...)); !strings.Contains(ack, `"links":[]`) {
		t.Fatalf("50 keys are served; got %s", ack)
	}
}

func TestLinks_changesNothing(t *testing.T) {
	run(t, isMember, `[]`, ask(keyC))
	if oh.Wrote() || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a read writes and publishes nothing; got %v %v", oh.Host.TxOps, oh.Host.Publishes)
	}
}
