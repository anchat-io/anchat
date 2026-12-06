//go:build !wasip1

package oramahost

import (
	"fmt"
	"strings"
	"testing"
)

// The person a Space change ends the partyhood of — kicked, their
// seat freed — is told in the change's own transaction, however large the
// group: their feed is in the first chunk.
func TestSpaceFeedsSubjectFirst_theSubjectIsInTheFirstChunk(t *testing.T) {
	members := make([]string, 0, 3*spaceFanOutChunk)
	for i := 0; i < 3*spaceFanOutChunk; i++ {
		members = append(members, fmt.Sprintf("m%03d", i))
	}
	last := members[len(members)-1]
	for _, key := range []string{"target_user_id", "user_id"} {
		topics := spaceFeedsSubjectFirst(members, map[string]interface{}{key: last})
		// MUTATION: the members' order kept — a kicked member past the first
		// twenty hears of it only after the commit, if that write lands.
		if topics[0] != "user/"+last+"/feed" {
			t.Fatalf("%s: the subject's feed leads: %v", key, topics[:3])
		}
		if len(topics) != len(members) || strings.Count(strings.Join(topics, ","), "/feed") != len(members) {
			t.Fatalf("%s: every member's feed once: %d", key, len(topics))
		}
	}
	// An event about nobody in particular (space.ended, space.started): the
	// members' order.
	topics := spaceFeedsSubjectFirst(members, map[string]interface{}{"space_id": "s1"})
	if topics[0] != "user/m000/feed" || topics[len(topics)-1] != "user/"+last+"/feed" {
		t.Fatalf("no subject, no reorder: %v", topics[:2])
	}
}
