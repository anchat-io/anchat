//go:build !wasip1

// conversation.create-group's commit as shared vectors
// (tests/vectors/conversation-create-group-ops.json), RUN against a real
// SQLite by tests/specs/conversation-create-group-sql.test.ts: the group, its
// slug's claim, its owner, its genesis, its event and the creator's copy built
// from the rows as the commit wrote them — nobody invited —
// and an id or a slug another row holds failing the commit at the change —
// executed, not only matched as text. Regenerate after a deliberate change:
// WRITE_CONVERSATION_CREATE_GROUP_VECTORS=1 go test -count=1 -run TestCreateGroup_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

// withAvatar names the test avatar file as both of a creation's avatars.
func withAvatar(body string) string {
	var m map[string]interface{}
	_ = json.Unmarshal([]byte(body), &m)
	m["avatar_url"] = "ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	m["public_avatar_cid"] = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	raw, _ := json.Marshal(m)
	return string(raw)
}

func TestCreateGroup_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(convID string, isPublic int, slug string) string {
		link := oh.SignTestGroupLink(convID, nil, creator, createdAt, creator)
		raw, _ := json.Marshal(map[string]interface{}{
			"conversation_id": convID, "name": "G", "creator_id": "user-1", "created_at": createdAt,
			"genesis_link_blob": link.Link.LinkBlob, "genesis_author_sig": link.Link.AuthorSig,
			"is_public": isPublic, "slug": slug,
		})
		return string(raw)
	}
	cases := []struct {
		name, body string
		reads      []string
	}{
		{"a public group", body("conv-1", 1, "a-group"), vip},
		{"a public group with its slug", body("conv-2", 1, "a-group"), vip},
		{"a slug another live group holds", body("conv-3", 1, "taken-slug"), vip},
		{"an id another row holds", body("dm-1", 1, "a-group-2"), public()},
		// Its avatar measured, claimed and charged to its creator, the group
		// photos' bound held in the commit.
		{"a public group with its avatar", withAvatar(body("conv-4", 1, "a-group-4")), vip},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = 1761213600000
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservation(c.body, c.reads)...), oh.NothingOwed)
		oh.Host.BatchResults = guardReads()
		oh.Host.TxResults = []string{oh.TxAuto}
		storedAvatars(c.body)
		ack := oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if len(oh.Host.TxOps) < 1 {
			t.Fatalf("%s: no commit; ack %s", c.name, ack)
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[len(oh.Host.TxOps)-1]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "conversation-create-group-ops.json")
	if os.Getenv("WRITE_CONVERSATION_CREATE_GROUP_VECTORS") == "1" {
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
		t.Fatal("conversation.create-group's statements changed: run tests/specs/conversation-create-group-sql " +
			"against the new ones — WRITE_CONVERSATION_CREATE_GROUP_VECTORS=1 go test -count=1 -run TestCreateGroup_vectors .")
	}
}
