//go:build !wasip1

// The commits a vanishing owner's groups take (ResolveOwnedGroups'
// GroupChange), as statements — written to tests/vectors/group-change-ops.json
// and EXECUTED by tests/specs/group-change-sql.test.ts against the server
// schema (nothing of it ran against SQLite before).
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func groupChangeVector(t *testing.T, c GroupChange) json.RawMessage {
	t.Helper()
	Host.TxOps, Host.Executes, Host.Queries = nil, nil, nil
	Host.TxResults = []string{TxAuto}
	if _, _, err := c.Commit(); err != nil {
		t.Fatal(err)
	}
	var b struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(Host.TxOps[0]), &b); err != nil {
		t.Fatal(err)
	}
	return b.Ops
}

func TestGroupChange_vectors(t *testing.T) {
	ResetHost()
	// The server's clock fixed, so the statements are the same on every run.
	Host.ClockMs = 1792742400000
	const key = "account.vanish:vk"
	audience := GroupAudience{ConversationID: "g1", Actor: "owner", ConvTopic: "conversation/g1",
		FeedTopics: []string{"user/owner/feed", "user/a-2/feed", "user/m/feed"}}
	handOver := GroupChange{
		ChangeKey: key, Owner: "owner", Successor: "a-2", Audience: audience,
		EventType: "conversation.owner-changed",
		Data:      map[string]interface{}{"conversation_id": "g1", "new_owner_user_id": "a-2", "old_owner_user_id": "owner"},
		IDs:       map[string]string{"conversation_id": "g1"},
		Canonical: true,
		State:     OwnerHandoverOps("g1", "owner", "a-2", "2026-10-23T12:00:00.000Z", GroupPartApplied(key, "g1")),
	}
	deletion := GroupChange{
		ChangeKey: key, Owner: "owner", Audience: audience,
		EventType: "conversation.deleted",
		Data:      map[string]interface{}{"conversation_id": "g1", "user_id": "owner"},
		IDs:       map[string]string{"conversation_id": "g1"},
		State:     ConversationDeleteOps("g1", "2026-10-23T12:00:00.000Z", GroupPartApplied(key, "g1")),
		DeletedAt: "2026-10-23T12:00:00.000Z",
	}
	got := []struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}{
		{"hand g1 to a-2", groupChangeVector(t, handOver)},
		{"delete g1", groupChangeVector(t, deletion)},
		// The audience both are told, read before the commit (GroupAudienceFor):
		// its one read, executed by the spec over every row state.
		{"the audience of g1", audienceRead(t, "g1")},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "group-change-ops.json")
	if os.Getenv("WRITE_GROUP_CHANGE_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the group change's statements changed: run tests/specs/group-change-sql against the new ones — " +
			"WRITE_GROUP_CHANGE_VECTORS=1 go test -count=1 -run TestGroupChange_vectors .")
	}
}

func TestGroupChange_aStaleDecisionOfThisVanishIsClearedAndTheVanishRunsAgain(t *testing.T) {
	ResetHost()
	change := fiftyMemberChange()
	change.Owner = "owner"
	// The part record is the commit's third statement, after the seq's two.
	Host.TxResults = []string{failedAt(2, "CONSTRAINT_VIOLATION")}

	_, applied, err := change.Commit()

	// MUTATION: the stale record left — every retry of the vanish breaks on
	// it until the record is pruned, a month later.
	if err == nil || applied {
		t.Fatalf("retryable, nothing applied; applied=%v err=%v", applied, err)
	}
	cleared := false
	for _, e := range Host.Executes {
		cleared = cleared || (strings.Contains(e.Query, "DELETE FROM idempotency_log WHERE key = ? AND op = 'account.vanish.group'") &&
			strings.Contains(e.Args, "vanish-key#g1"))
	}
	if !cleared {
		t.Fatalf("its part record cleared; executes %v", Host.Executes)
	}
}

// audienceRead is the read GroupAudienceFor makes for `conv`, as a vector op.
func audienceRead(t *testing.T, conv string) json.RawMessage {
	t.Helper()
	Host.TxOps, Host.Executes, Host.Queries = nil, nil, nil
	Host.QueryResults = []string{`[]`}
	if _, ok := GroupAudienceFor(conv, "owner"); !ok {
		t.Fatal("the audience read")
	}
	if len(Host.Queries) != 1 {
		t.Fatalf("GroupAudienceFor makes one read; got %v", Host.Queries)
	}
	out, err := json.Marshal([]map[string]interface{}{{
		"kind": "query", "sql": Host.Queries[0].Query, "args": json.RawMessage(Host.Queries[0].Args),
	}})
	if err != nil {
		t.Fatal(err)
	}
	return out
}
