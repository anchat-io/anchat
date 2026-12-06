//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// A namespace without its pepper is the operator's to fix: every function that tags
// a name answers NAMESPACE_MISCONFIGURED, retryable, so a queued write waits instead of being
// closed for good while the device's row keeps a value the server never took.
// MUTATION: answering `SERVER_ERROR` or `retryable: false` again fails this test.
func TestAckPepperOrFail_aMissingPepperIsANamespaceWaitNotAFinalRefusal(t *testing.T) {
	ResetHost()
	delete(Host.Secrets, UsernamePepperSecret)
	var ok bool
	ack := RunMain(t, func() { _, ok = AckPepperOrFail("username-set") }, "")
	if ok {
		t.Fatal("no pepper must report ok=false")
	}
	if !strings.Contains(ack, `"code":"NAMESPACE_MISCONFIGURED"`) ||
		!strings.Contains(ack, `"retryable":true`) ||
		!strings.Contains(ack, ReasonPepperMissing) {
		t.Fatalf("a missing pepper must be a retryable namespace wait, got %s", ack)
	}
	SetTestPepper()
	if p, ok := AckPepperOrFail("username-set"); !ok || len(p) != UsernamePepperBytes {
		t.Fatalf("a set pepper is read: ok=%v len=%d", ok, len(p))
	}
}
