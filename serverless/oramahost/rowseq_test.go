//go:build !wasip1

// Ticket 3155: a participant row records the conversation seq of the event
// that changed it, allocated first in the same commit.
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import "testing"

func TestOwnerHandoverAndDelete_rowsRecordTheChangesSeq(t *testing.T) {
	for name, state := range map[string][]DBOp{
		"hand-over": OwnerHandoverOps("g1", "owner", "succ", "t", Always()),
		"delete":    ConversationDeleteOps("g1", "t", Always()),
	} {
		ResetHost()
		Host.TxResults = []string{TxAuto}
		change := GroupChange{
			Audience:  GroupAudience{ConversationID: "g1", Actor: "owner", ConvTopic: "conversation/g1"},
			EventType: "x", Data: map[string]interface{}{}, IDs: map[string]string{},
			State: state,
		}
		if _, _, err := change.Commit(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		ops := CommitWith(t, "UPDATE conversation_participants")
		for _, frag := range map[string][]string{
			"hand-over": {"SET role = 'OWNER'", "SET left_at = ?, role = 'MEMBER'"},
			"delete":    {"SET left_at = ?, server_seq"},
		}[name] {
			AssertRowSeqStamped(t, ops, frag, "conversation/g1")
		}
	}
}
