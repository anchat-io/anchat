//go:build !wasip1

// What a caller may hear, read once for every topic. The
// set statements are executed against the per-topic ones by
// tests/specs/readable-topics-sql.test.ts; this holds Allows to TopicAccess.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestReadableTopics_allowsWhatTopicAccessAllows(t *testing.T) {
	r := ReadableTopics{caller: "me",
		members: map[string]bool{"g1": true, "room1": true},
		admins:  map[string]bool{"g1": true, "room1": true}}
	for topic, want := range map[string]bool{
		"conversation/g1":      true,
		"conversation/g2":      false,
		"conversation/g1/call": true, // TopicAccess judges the conversation; the router refuses the shape
		"group/g1/admins":      true,
		"group/g2/admins":      false,
		"group/room1/admins":   true,
		"user/me/feed":         true,
		"user/me":              true,
		"user/other/feed":      false,
		// No presence topic is anyone's (door.presence):
		// MUTATION: the presence branch restored — a socket hears a contact again.
		"presence/u/me":   false,
		"presence/u/peer": false,
		"presence/store":  false,
		"anything":        false,
	} {
		// MUTATION: a topic class judged against the wrong set.
		if got := r.Allows(topic); got != want {
			t.Errorf("%s: want %v, got %v", topic, want, got)
		}
	}
	if (ReadableTopics{}).Allows("user//feed") {
		t.Fatal("no caller, nothing")
	}
}

func TestReadableTopics_onlyTheTopicsThatCanEndAreJudgedAgain(t *testing.T) {
	for topic, want := range map[string]bool{
		"conversation/g1": true, "group/g1/admins": true, "presence/u/peer": false,
		"presence/u/me": false, "user/me/feed": false, "user/me/call-signal": false,
	} {
		if got := IsRevocableTopic("me", topic); got != want {
			t.Errorf("%s: want %v, got %v", topic, want, got)
		}
	}
}

// WRITE_READABLE_TOPICS_VECTORS=1 go test -run TestReadableTopics_vectors .
func TestReadableTopics_vectors(t *testing.T) {
	got := []map[string]string{
		{"name": "participation", "sql": ParticipationSQL},
		{"name": "member_set", "sql": MemberConversationsSQL},
		{"name": "is_admin", "sql": IsAdminSQL},
		{"name": "admin_set", "sql": AdministeredConversationsSQL},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "readable-topics-ops.json")
	if os.Getenv("WRITE_READABLE_TOPICS_VECTORS") == "1" {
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
		t.Fatal("the topic access statements changed: run tests/specs/readable-topics-sql against the new ones — " +
			"WRITE_READABLE_TOPICS_VECTORS=1 go test -run TestReadableTopics_vectors .")
	}
}
