//go:build !wasip1

// An async-dispatched handler answers on the socket itself; its refusal must
// reach the client whole, `details` included (the
// synchronous path through rpc-router dropped them; this path must not).
package oramahost

import (
	"strings"
	"testing"
)

func TestAckErrorWithDetails_onTheAsyncPathForwardsTheDetails(t *testing.T) {
	ResetHost()
	captureReplyID([]byte(`{"__reply_id":"req-9"}`))
	defer func() { wsReplyID = "" }()

	AckReason("CONFLICT", "join_expired", false, map[string]interface{}{"retry_after_ms": 10})

	if len(Host.Publishes) != 1 {
		t.Fatalf("one frame on the socket; got %d", len(Host.Publishes))
	}
	frame := Host.Publishes[0].Data
	for _, want := range []string{`"id":"req-9"`, `"kind":"rpc_error"`, `"reason":"join_expired"`, `"retry_after_ms":10`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}
