//go:build !wasip1

// The participant snapshot answers the conversation's owner with its
// participants: a client restoring a refused ownership transfer
// from it must restore the owner too, from the server's word.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"conversation_id":"g1"}`

func TestSnapshot_answersTheOwnerWithTheParticipants(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{{"created_by": "me", "owner_seq": 41}},
		[]map[string]interface{}{{"participant_id": "p-me", "user_id": "me", "role": "OWNER",
			"acceptance_status": "ACCEPTED", "joined_at": "t"}},
	)}

	ack := oh.RunMain(t, main, body)

	// MUTATION: the owner answered with no version — a device puts back an
	// owner a hand-over it applied since moved.
	if !strings.Contains(ack, `"created_by":"me"`) || !strings.Contains(ack, `"owner_seq":41`) ||
		!strings.Contains(ack, `"participants":[`) {
		t.Fatalf("the owner is answered with the participants; got %s", ack)
	}
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "SELECT c.created_by") ||
		!strings.Contains(oh.Host.TxOps[0], "AS owner_seq") {
		t.Fatalf("the owner is read in the participants' one batch; reads were %v", oh.Host.TxOps)
	}
}

func TestSnapshot_anOwnerItCouldNotFindIsAbsentNotEmpty(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{},
		[]map[string]interface{}{{"participant_id": "p-me", "user_id": "me", "role": "OWNER",
			"acceptance_status": "ACCEPTED", "joined_at": "t"}},
	)}

	ack := oh.RunMain(t, main, body)

	if !strings.Contains(ack, `"created_by":null`) {
		t.Fatalf("an owner not found is null — never an empty owner a client would write; got %s", ack)
	}
}

// The snapshot overwrites the device's rows verbatim, so a row without
// its Ghost Trail flag would leave a member hidden (or shown) for good.
func TestSnapshot_carriesEachMembersGhostTrailException(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{{"created_by": "me", "owner_seq": 41}},
		[]map[string]interface{}{
			{"participant_id": "p-me", "user_id": "me", "role": "OWNER", "acceptance_status": "ACCEPTED",
				"joined_at": "t", "ghost_trail_exempt": 0},
			{"participant_id": "p-ann", "user_id": "ann", "role": "MEMBER", "acceptance_status": "ACCEPTED",
				"joined_at": "t", "ghost_trail_exempt": 1},
		},
	)}

	ack := oh.RunMain(t, main, body)

	// MUTATION: the flag left out of the struct or the SELECT — every member
	// reads as not excepted after a reconcile.
	if !strings.Contains(ack, `"user_id":"ann"`) || strings.Count(ack, `"ghost_trail_exempt":1`) != 1 ||
		strings.Count(ack, `"ghost_trail_exempt":0`) != 1 {
		t.Fatalf("each member is answered with its own flag, off and on told apart; got %s", ack)
	}
	if !strings.Contains(oh.Host.TxOps[0], "p.requested_by, p.ghost_trail_exempt, p.server_seq") {
		t.Fatalf("the flag is read with the row; reads were %v", oh.Host.TxOps)
	}
}

// A pending join request is admins-only data. Whether the caller is
// served other people's requests is decided in the read itself, on the state it
// reads: never another person's to a member, the group's to an accepted owner or
// admin, the caller's own always. Executed in
// tests/specs/participants-snapshot-sql.test.ts (vectors_test.go).
func TestSnapshot_bug1218_otherPeoplesRequestsOnlyToAnAdmin(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{{"created_by": "owner", "owner_seq": 41}},
		[]map[string]interface{}{{"participant_id": "p-me", "user_id": "me", "role": "MEMBER",
			"acceptance_status": "ACCEPTED", "joined_at": "t", "ghost_trail_exempt": 0}},
	)}

	oh.RunMain(t, main, body)

	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	read := batch.Ops[1]
	// MUTATION: the filter dropped (every member reconciles other people's
	// requests into its device), the admin clause dropped (an admin's reconcile
	// loses the group's requests), or a role on a row still pending taken for one.
	if !strings.Contains(read.SQL, oh.NotOthersJoinRequestSQL("p")) ||
		!strings.Contains(read.SQL, "me.role IN ('OWNER', 'ADMIN')") ||
		!strings.Contains(read.SQL, oh.AcceptedMemberAsMeSQL) || !strings.Contains(read.SQL, "me.left_at IS NULL") {
		t.Fatalf("the read serves other people's requests to an accepted owner or admin alone: %s", read.SQL)
	}
	if len(read.Args) != 3 || read.Args[0] != "g1" || read.Args[1] != "me" || read.Args[2] != "me" {
		t.Fatalf("bound to the group and the caller, twice; got %v", read.Args)
	}
}

// A device that still holds a group the server no longer
// counts it in reads WHY it was refused from the reason, never the words — and
// the reason is what makes it converge.
func TestBug1231_notAParticipantIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[]`}

	out := oh.RunMain(t, main, `{"conversation_id":"g1"}`)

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
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, ``}

	out := oh.RunMain(t, main, `{"conversation_id":"g1"}`)

	// MUTATION: oh.IsParticipant again — a failed read answers AUTH_FORBIDDEN.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}

// The topic's seq is read BEFORE the list, in the same batch: the list then reflects every
// membership event at or below it, and a device holds the list as whole at that seq.
func TestSnapshot_theSeqIsReadBeforeTheList(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{{"created_by": "me", "owner_seq": 41}},
		[]map[string]interface{}{{"participant_id": "p-me", "user_id": "me", "role": "OWNER",
			"acceptance_status": "ACCEPTED", "joined_at": "t", "ghost_trail_exempt": 0}},
	)}
	oh.RunMain(t, main, body)
	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the list first — a membership event committed between the two reads is in
	// the seq and missing from the list, and a device floors a member it never saw.
	if len(batch.Ops) != 2 || !strings.Contains(batch.Ops[0].SQL, "AS owner_seq") ||
		!strings.Contains(batch.Ops[1].SQL, "FROM conversation_participants p") {
		t.Fatalf("the seq first, then the list: %v", batch.Ops)
	}
}
