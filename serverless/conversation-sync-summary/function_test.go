//go:build !wasip1

// The reconcile names a conversation's newest live message, and no floor
// narrows it: the server holds only archives (migration 0212). And each group's
// membership seq, so a device that missed a membership event reads that group whole.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSummary_namesTheNewestLiveMessageOfAnAcceptedMembersConversation(t *testing.T) {
	for _, must := range []string{
		// MUTATION: a deleted message named as the newest.
		"m.deleted_at IS NULL",
		// MUTATION: an invitee told what a group says.
		"cp.acceptance_status = 'ACCEPTED' OR cp.acceptance_status IS NULL",
		"ORDER BY m.sent_at DESC, m.message_id DESC",
	} {
		if !strings.Contains(summarySQL, must) {
			t.Fatalf("the summary must hold %q; it is %s", must, summarySQL)
		}
	}
	// MUTATION: the join floor back - a private group's rule on archives only.
	for _, gone := range []string{"join_seq", "crypto_model", "created_seq"} {
		if strings.Contains(summarySQL, gone) {
			t.Fatalf("no floor: %q in %s", gone, summarySQL)
		}
	}
}

// Each group's highest membership seq, over the rows the participants snapshot serves the
// caller: a device below it missed a membership event. Only an accepted member's groups, and
// another person's join request only for an owner or admin.
func TestSummary_statesEachGroupsMembershipSeqOverTheRowsTheCallerMayHold(t *testing.T) {
	for _, must := range []string{
		"SELECT MAX(p.server_seq) FROM conversation_participants p",
		// MUTATION: every join request counted — a member's device is behind for good.
		oh.NotOthersJoinRequestSQL("p"),
		"OR cp.role IN ('OWNER', 'ADMIN')",
		"cp.acceptance_status = 'ACCEPTED' OR cp.acceptance_status IS NULL",
		"c.conversation_type = 'GROUP'",
	} {
		if !strings.Contains(membershipSQL, must) {
			t.Fatalf("the membership read must hold %q; it is %s", must, membershipSQL)
		}
	}
	// MUTATION: the left rows filtered out — a departure moves nothing.
	if strings.Contains(strings.ReplaceAll(membershipSQL, "cp.left_at", ""), "p.left_at") {
		t.Fatalf("a departure is a membership event: left rows count, %s", membershipSQL)
	}
}

// The new key rides beside `conversations`, whose entries a build that does not know it reads as
// before: a group with no message is in the new key alone.
func TestSummary_theMembershipSeqsAreAKeyOfTheirOwn(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"conversation_id":"g1","latest_message_id":"m1"},` +
			`{"conversation_id":"g2","latest_message_id":""}],"error":""},` +
			`{"rows":[{"conversation_id":"g1","members_seq":12},{"conversation_id":"g2","members_seq":4},` +
			`{"conversation_id":"g3","members_seq":null}],"error":""}]}`,
	}
	ack := oh.RunMain(t, main, `{}`)
	var got struct {
		Result struct {
			Conversations []map[string]interface{} `json:"conversations"`
			Seqs          []struct {
				ConversationID string `json:"conversation_id"`
				MembersSeq     int64  `json:"members_seq"`
			} `json:"membership_seqs"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &got); err != nil {
		t.Fatalf("ack: %v (%s)", err, ack)
	}
	// MUTATION: the empty group put among `conversations` — an older build reads a group with no
	// message as one to recover.
	if len(got.Result.Conversations) != 1 || got.Result.Conversations[0]["conversation_id"] != "g1" {
		t.Fatalf("conversations unchanged: %s", ack)
	}
	// MUTATION: the key left out — a dropped departure is never repaired.
	if len(got.Result.Seqs) != 2 || got.Result.Seqs[0].MembersSeq != 12 ||
		got.Result.Seqs[1].ConversationID != "g2" {
		t.Fatalf("each group's membership seq, none for a group without rows: %s", ack)
	}
}
