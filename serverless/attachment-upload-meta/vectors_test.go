//go:build !wasip1

// attachment.upload-meta's commit as shared vectors
// (tests/vectors/attachment-upload-meta-ops.json), RUN against a real SQLite by
// tests/specs/attachment-upload-meta-sql.test.ts: the claim inserted unless the
// message holds it already, an id another message holds failing the commit at
// the change, and the event built from the row the commit stored. Regenerate after a deliberate change:
// WRITE_ATTACHMENT_UPLOAD_META_VECTORS=1 go test -count=1 -run TestUploadMeta_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestUploadMeta_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	// An older build's `original_name` rides every body: the commit must
	// neither store nor announce it.
	bodyIn := func(att, msg, conv string) string {
		return `{"attachment_id":"` + att + `","attachment_type":"IMAGE","message_id":"` + msg + `",` +
			`"conversation_id":"` + conv + `","file_id":"11112222333344445555666677778888",` +
			`"thumbnail_file_id":"fedcba9876543210fedcba9876543210","mime_type":"image/jpeg","sealed_bytes":1105,"original_name":"a.jpg"}`
	}
	body := func(att, msg string) string { return bodyIn(att, msg, "c1") }
	cases := []struct{ name, body, msg, caller string }{
		{"att-own for m1", body("att-own", "m1"), "m1", "U"},
		{"att-legacy for m-old", body("att-legacy", "m-old"), "m-old", "U"},
		{"att-alice for m1", body("att-alice", "m1"), "m1", "U"},
		{"att-row for m1", body("att-row", "m1"), "m1", "U"},
		// The reservation the commit requires and consumes.
		{"att-unreserved for m1", body("att-unreserved", "m1"), "m1", "U"},
		{"att-expired for m1", body("att-expired", "m1"), "m1", "U"},
		{"att-resized for m1", body("att-resized", "m1"), "m1", "U"},
		// The member's write, judged in the commit — a join
		// requester's.
		{"att-r for m-r by R", body("att-r", "m-r"), "m-r", "R"},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-u"
		oh.Host.ClockMs = 1792764000000
		conv := "c1"
		oh.Host.QueryResults = []string{`[{"user_id":"` + c.caller + `","is_active":1}]`, oh.NoRecord, `[{"c":1}]`,
			`{"rows":[{"sender_id":"` + c.caller + `","conversation_id":"` + conv + `"}]}`,
			`{"rows":[{"file_id":"11112222333344445555666677778888","message_id":"` + c.msg + `","role":"file"},` +
				`{"file_id":"fedcba9876543210fedcba9876543210","message_id":"` + c.msg + `","role":"thumbnail"}]}`}
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.FileStoredAs("11112222333344445555666677778888", "complete", 1105)
		oh.FileStoredAs("fedcba9876543210fedcba9876543210", "complete", 2048)
		oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: one commit, got %d", c.name, len(oh.Host.TxOps))
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "attachment-upload-meta-ops.json")
	if os.Getenv("WRITE_ATTACHMENT_UPLOAD_META_VECTORS") == "1" {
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
		t.Fatal("attachment.upload-meta's statements changed: run tests/specs/attachment-upload-meta-sql against the new ones — " +
			"WRITE_ATTACHMENT_UPLOAD_META_VECTORS=1 go test -count=1 -run TestUploadMeta_vectors .")
	}
}
