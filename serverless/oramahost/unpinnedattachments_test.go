//go:build !wasip1

// The state of what the storage network released travels on the message: a device offline past the events log learns it nowhere else.
package oramahost

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAttachUnpinnedAttachments_marksEachMessageWithItsOwnAndAnEmptyListOtherwise(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{
		`{"results":[{"rows":[` +
			`{"message_id":"m-1","attachment_id":"a-1","unpinned_at":1760000000000},` +
			`{"message_id":"m-1","attachment_id":"a-2","unpinned_at":1760000000500}]}]}`,
	}
	history := []map[string]interface{}{{"message_id": "m-1"}, {"message_id": "m-2"}}
	pinned := []map[string]interface{}{{"message_id": "m-1"}}

	if err := AttachUnpinnedAttachments(history, pinned); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	first := history[0]["unpinned_attachments"].([]map[string]interface{})
	if len(first) != 2 || first[0]["attachment_id"] != "a-1" || first[1]["unpinned_at"] != int64(1760000000500) {
		t.Fatalf("m-1 carries both its released attachments; got %v", first)
	}
	// MUTATION: a message with none left without the key — "none released" and
	// "not read" become the same answer.
	// As the client receives it: `[]`, not `null` — a nil slice marshals to null.
	wire, err := json.Marshal(history[1]["unpinned_attachments"])
	if err != nil || string(wire) != "[]" {
		t.Fatalf("m-2 carries an empty list on the wire; got %s (%v)", wire, err)
	}
	// The same message in a second list is marked from the one read.
	if got := pinned[0]["unpinned_attachments"].([]map[string]interface{}); len(got) != 2 {
		t.Fatalf("the pinned copy of m-1 carries them too; got %v", got)
	}
	if len(Host.TxOps) != 1 {
		t.Fatalf("one read for every list; got %d", len(Host.TxOps))
	}
	op := Host.TxOps[0]
	if !strings.Contains(op, "unpinned_at IS NOT NULL") || strings.Count(op, `"m-1"`) != 1 {
		t.Fatalf("asks for released rows of each distinct message once; got %s", op)
	}
}

func TestAttachUnpinnedAttachments_aFailedReadIsReturned(t *testing.T) {
	ResetHost()
	Host.BatchResults = []string{``}
	msgs := []map[string]interface{}{{"message_id": "m-1"}}
	// MUTATION: the error dropped — the page is served as if nothing were released.
	if err := AttachUnpinnedAttachments(msgs); err == nil {
		t.Fatal("a read that failed must fail the page")
	}
	if _, set := msgs[0]["unpinned_attachments"]; set {
		t.Fatal("a message is not marked from a read that failed")
	}
}

func TestAttachUnpinnedAttachments_readsNothingForNoMessages(t *testing.T) {
	ResetHost()
	if err := AttachUnpinnedAttachments(nil, []map[string]interface{}{}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(Host.TxOps) != 0 {
		t.Fatalf("no messages, no read; got %v", Host.TxOps)
	}
}
