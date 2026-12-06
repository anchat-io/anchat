//go:build !wasip1

// group-state.fetch serves the chain AND the participants it is measured
// against, in one answer: a member
// closing someone else's unsigned departure signs out only who the server says
// is gone, an invitation not yet answered counting as in.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// script answers the reads in order: the caller, its participation, the
// links' sizes and the head (one batch), the membership, then the links served.
func script(sizes, head string, members string, rows string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"c":1}]`, members, rows}
	oh.Host.BatchResults = []string{oh.BatchOf(json.RawMessage(sizes), json.RawMessage(head))}
}

const twoMembers = `[{"user_id":"user-1","role":"OWNER","acceptance_status":"ACCEPTED"},{"user_id":"user-2","role":"MEMBER","acceptance_status":"PENDING","invited":1}]`

func TestFetch_servesTheParticipantsWithTheChain(t *testing.T) {
	script(`[{"seq":0,"bytes":10}]`, `[{"head_seq":0}]`, twoMembers,
		`[{"seq":0,"link_blob":"b","author_user_id":"user-1","author_sig":"s","created_at":"t"}]`)

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","after_seq":-1}`)

	for _, want := range []string{`"links"`, `"members"`, `"acceptance_status":"PENDING"`, `"role":"OWNER"`, `"invited":true`, `"more":false`, `"head_seq":0`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("want %s in %s", want, ack)
		}
	}
	var members string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM conversation_participants p") {
			members = q.Query
		}
	}
	if !strings.Contains(members, "left_at IS NULL") || !strings.Contains(members, "!= 'DECLINED'") || !strings.Contains(members, "invited_by IS NOT NULL") {
		t.Fatalf("every current row, a pending invitation included: %s", members)
	}
}

func TestFetch_aMembershipThatCouldNotBeReadIsRetryable(t *testing.T) {
	script(`[]`, `[{"head_seq":-1}]`, ``, `[]`)

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","after_seq":-1}`)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-tell must not read as nobody; got %s", ack)
	}
}

// Another person's join request is admins-only data. The members read leaves it out for a caller who is not an
// accepted owner or admin, decided in the read itself (executed in
// tests/specs/group-state-fetch-sql.test.ts).
func TestFetch_otherPeoplesJoinRequestsAreAdminsOnly(t *testing.T) {
	script(`[]`, `[{"head_seq":-1}]`, `[]`, `[]`)

	oh.RunMain(t, main, `{"conversation_id":"conv-1","after_seq":-1}`)

	var last oh.SQLCall
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM conversation_participants p") {
			last = q
		}
	}
	if !strings.Contains(last.Query, oh.NotOthersJoinRequestSQL("p")) || !strings.Contains(last.Query, "me.role IN ('OWNER', 'ADMIN')") {
		t.Fatalf("a member must not be served other people's requests: %s", last.Query)
	}
	if last.Args != `["conv-1","user-1","user-1"]` {
		t.Fatalf("the filter is bound to the caller; got %s", last.Args)
	}
}

// big is `n` links of `bytes` each, from seq `from`.
func big(from, n int, bytes int64) string {
	out := make([]linkSize, n)
	for i := range out {
		out[i] = linkSize{Seq: int64(from + i), Bytes: bytes}
	}
	raw, _ := json.Marshal(out)
	return string(raw)
}

func TestFetch_aChainPastAPageIsServedInPagesNeverPastTheBudget(t *testing.T) {
	// Twenty links of a ~100-member group (about 11 KB each): the whole chain
	// passes the budget, so the first page stops short and says there is more.
	script(big(0, 20, 11_000), `[{"head_seq":19}]`, twoMembers, `[]`)

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","after_seq":-1}`)

	// MUTATION: the page not bounded — every link in one answer past the frame.
	if !strings.Contains(ack, `"more":true`) || strings.Contains(ack, `"members"`) {
		t.Fatalf("a first page, more to follow, the membership on the last; got %.300s", ack)
	}
	served := oh.Host.Queries[len(oh.Host.Queries)-1]
	n := pageBudgetBytes / (11_000 + linkOverheadBytes)
	if !strings.Contains(served.Args, `,-1,`+itoa(n-1)+`]`) {
		t.Fatalf("the links up to the budget, %d of them; got %s", n, served.Args)
	}
}

func itoa(n int) string { raw, _ := json.Marshal(n); return string(raw) }

func TestFetch_planPageAlwaysMovesOnAndKeepsTheMembershipForTheLast(t *testing.T) {
	// One link past the budget on its own is served alone, never split, never refused.
	// MUTATION: the first link held to the budget too — a page with nothing, asked for ever.
	if n, last := planPage([]linkSize{{0, 300_000}}, 100, pageBudgetBytes); n != 1 || last {
		t.Fatalf("a link past the budget alone, the membership next; got %d %v", n, last)
	}
	// Every link fits, the membership too: the last page.
	if n, last := planPage([]linkSize{{0, 1000}, {1, 1000}}, 1000, pageBudgetBytes); n != 2 || !last {
		t.Fatalf("all of it in one answer; got %d %v", n, last)
	}
	// Every link fits but not beside the membership: the next page carries it alone.
	if n, last := planPage([]linkSize{{0, 150_000}}, 100_000, pageBudgetBytes); n != 1 || last {
		t.Fatalf("the membership on a page of its own; got %d %v", n, last)
	}
	// Nothing left: the membership alone ends it.
	if n, last := planPage(nil, 100_000, pageBudgetBytes); n != 0 || !last {
		t.Fatalf("the membership alone; got %d %v", n, last)
	}
}

func TestFetch_aBuildBeforePagesIsRefusedByNameNeverAnsweredPastAPage(t *testing.T) {
	script(big(0, 40, 11_000), `[{"head_seq":39}]`, twoMembers, `[]`)

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1"}`)

	// MUTATION: an unpaged request answered whole — an answer past the frame.
	if !strings.Contains(ack, `"`+ChainPaged+`"`) || strings.Contains(ack, `"links"`) {
		t.Fatalf("refused by name; got %.300s", ack)
	}
	// A small chain is still answered whole to it.
	script(`[{"seq":0,"bytes":10}]`, `[{"head_seq":0}]`, twoMembers,
		`[{"seq":0,"link_blob":"b","author_user_id":"user-1","author_sig":"s","created_at":"t"}]`)
	ack = oh.RunMain(t, main, `{"conversation_id":"conv-1"}`)
	if !strings.Contains(ack, `"links"`) || !strings.Contains(ack, `"members"`) {
		t.Fatalf("a chain that fits is answered whole; got %s", ack)
	}
}

// A device that still holds a group the server no longer
// counts it in reads WHY it was refused from the reason, never the words — and
// the reason is what makes it converge.
func TestBug1231_notAParticipantIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[]`}

	out := oh.RunMain(t, main, `{"conversation_id":"conv-1"}`)

	// MUTATION: the refusal without details.reason — the client is left to
	// match the message's words.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+oh.ReasonNotAParticipant+`"`) {
		t.Fatalf("not a participant, by name; got %s", out)
	}
}

// A membership that could not be read is not "not a member": read as
// one, the device would take a storage hiccup for its own removal.
func TestBug1231_anUnreadableMembershipIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, ``}

	out := oh.RunMain(t, main, `{"conversation_id":"conv-1"}`)

	// MUTATION: oh.IsParticipant again — a failed read answers AUTH_FORBIDDEN.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}
