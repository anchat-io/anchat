//go:build !wasip1

// A request the gateway's rate limit refused is answered by name: the
// client learns that nothing ran and when to come back, at once, instead of
// waiting out its deadline. Any other failure is answered as it was.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const refusedForTwo = `{"error":"rate limit exceeded","code":"RATE_LIMITED","retry_after":2}`

func TestGatewayRefusal_anAsyncRefusalIsNamedAndNotTriedAgain(t *testing.T) {
	openDoor(t)
	oh.Host.RejectAsyncInvokes = true
	oh.Host.InvokeFailures = []string{refusedForTwo}
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}

	serveFrame(inboundFrame{Kind: "rpc", ID: "r1", Op: "mailbox.deposit", AppBuild: "1", Payload: []byte(`{}`)})

	// MUTATION: fall through to the synchronous call — charged again, and the
	// answer the gateway named is lost.
	if len(oh.Host.Invokes) != 0 {
		t.Fatalf("no second try: %+v", oh.Host.Invokes)
	}
	code, details := errorCode(t)
	if code != "RATE_LIMITED" || details["reason"] != "gateway_rate_limit" || details["retry_after"] != float64(2) {
		t.Fatalf("named, with the gateway's wait: %s %v", code, details)
	}
	if lastFrame(t)["id"] != "r1" {
		t.Fatalf("answered on the frame's id: %v", lastFrame(t))
	}
	if e := lastFrame(t)["error"].(map[string]interface{}); e["retryable"] != true {
		t.Fatalf("a wait is retryable: %v", e)
	}
	// The host names no scope as a field: none is invented.
	if _, has := details["scope"]; has {
		t.Fatalf("no scope the host did not name: %v", details)
	}
}

func TestGatewayRefusal_backpressureStillFallsThroughToTheSynchronousCall(t *testing.T) {
	openDoor(t)
	oh.Host.RejectAsyncInvokes = true
	oh.Host.InvokeFailures = []string{`{"error":"queue full","code":"UNAVAILABLE"}`, ""}
	oh.Host.InvokeResults = []string{`{"ok":true,"result":{"stored":true}}`}

	serveFrame(inboundFrame{Kind: "rpc", ID: "r2", Op: "door.keys", AppBuild: "1", Payload: []byte(`{}`)})

	// MUTATION: every failure named a rate limit — backpressure answered RATE_LIMITED.
	if len(oh.Host.Invokes) != 1 || oh.Host.Invokes[0].Name != "door-keys" {
		t.Fatalf("the synchronous call, as before: %+v", oh.Host.Invokes)
	}
	if f := lastFrame(t); f["kind"] != "rpc_result" {
		t.Fatalf("the function's answer: %v", f)
	}
}

func TestGatewayRefusal_anOlderGatewayThatAcceptsEveryAsyncCallChangesNothing(t *testing.T) {
	openDoor(t)
	// Admission decided after "accepted": the router is told nothing.
	serveFrame(inboundFrame{Kind: "rpc", ID: "r3", Op: "mailbox.deposit", AppBuild: "1", Payload: []byte(`{}`)})
	if len(oh.Host.AsyncInvokes) != 1 || len(oh.Host.Invokes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("sent off, nothing answered here: async=%d sync=%d frames=%d",
			len(oh.Host.AsyncInvokes), len(oh.Host.Invokes), len(oh.Host.Publishes))
	}
}

func TestGatewayRefusal_aRefusedSynchronousCallIsNamed(t *testing.T) {
	resetSocket()
	// An older gateway names the code with no wait: at least a second.
	oh.Host.InvokeFailures = []string{`{"error":"rate limit exceeded","code":"RATE_LIMITED"}`}

	handleRPC(inboundFrame{Kind: "rpc", ID: "s1", Op: "roster.publish", Payload: []byte(`{}`)})

	code, details := errorCode(t)
	if code != "RATE_LIMITED" || details["reason"] != "gateway_rate_limit" || details["retry_after"] != float64(1) {
		t.Fatalf("named, at least a second: %s %v", code, details)
	}
}

func TestGatewayRefusal_anyOtherSynchronousFailureIsInvokeFailedAsBefore(t *testing.T) {
	for _, failure := range []string{"", `{"error":"no such function","code":"NOT_FOUND"}`, `not json`} {
		resetSocket()
		oh.Host.InvokeFailures = []string{failure}
		handleRPC(inboundFrame{Kind: "rpc", ID: "s2", Op: "roster.publish", Payload: []byte(`{}`)})
		if code, details := errorCode(t); code != "INVOKE_FAILED" || details != nil {
			t.Fatalf("%q: INVOKE_FAILED as before, got %s %v", failure, code, details)
		}
	}
}

func TestGatewayRefusal_aScopeIsHandedOnOnlyWhenTheHostNamesOneAsAField(t *testing.T) {
	openDoor(t)
	oh.Host.RejectAsyncInvokes = true
	oh.Host.InvokeFailures = []string{`{"error":"x","code":"RATE_LIMITED","retry_after":3,"scope":"per_capability"}`}
	serveFrame(inboundFrame{Kind: "rpc", ID: "r4", Op: "door.profile", AppBuild: "1", Payload: []byte(`{}`)})
	if _, details := errorCode(t); details["scope"] != "per_capability" || details["retry_after"] != float64(3) {
		t.Fatalf("the host's scope handed on: %v", details)
	}

	openDoor(t)
	oh.Host.RejectAsyncInvokes = true
	// MUTATION: any scope handed on — a key the limiter counts could reach a client.
	oh.Host.InvokeFailures = []string{`{"error":"x","code":"RATE_LIMITED","retry_after":3,"scope":"ns:abc123"}`}
	serveFrame(inboundFrame{Kind: "rpc", ID: "r5", Op: "door.profile", AppBuild: "1", Payload: []byte(`{}`)})
	if _, details := errorCode(t); details["reason"] != "gateway_rate_limit" {
		t.Fatalf("still named: %v", details)
	} else if _, has := details["scope"]; has {
		t.Fatalf("not a tier's name: not handed on: %v", details)
	}
}

func TestGatewayRefusal_aRefusedCallCapBudgetIsNamed(t *testing.T) {
	resetSocket()
	oh.Host.InvokeFailures = []string{refusedForTwo}
	handleRPC(inboundFrame{Kind: "rpc", ID: "m9", Op: "call-cap.mint", Payload: []byte(`{}`)})
	if code, details := errorCode(t); code != "RATE_LIMITED" || details["reason"] != "gateway_rate_limit" {
		t.Fatalf("named: %s %v", code, details)
	}
	if len(oh.ConcealedMints) != 0 {
		t.Fatalf("nothing minted: %d", len(oh.ConcealedMints))
	}
}

// The refusal's log line names the step and the op, nothing of the caller: no
// door, capability or client id, and none of the gateway's own words.
func TestGatewayRefusal_theLogLineHoldsTheStepAndTheOpOnly(t *testing.T) {
	cases := []struct{ op, want string }{
		{"mailbox.deposit", "rpc-router: rate limited step:dispatch op=mailbox.deposit"},
	}
	for _, c := range cases {
		openDoor(t)
		oh.Host.RejectAsyncInvokes = true
		oh.Host.InvokeFailures = []string{refusedForTwo}
		oh.Host.InvokeResults = []string{`{"ok":true,"result":{}}`}
		before := len(oh.Host.Logs)

		serveFrame(inboundFrame{Kind: "rpc", ID: "r1", Op: c.op, AppBuild: "1", Payload: []byte(`{}`)})

		var limited []string
		for _, l := range oh.Host.Logs[before:] {
			if strings.Contains(l, "rate limited") {
				limited = append(limited, l)
			}
		}
		// MUTATION: the client's id or the raw op in the line — a caller's
		// trace kept for each refusal.
		if len(limited) != 1 || limited[0] != c.want {
			t.Fatalf("op %q: one line, the step and the op only: %q", c.op, limited)
		}
	}
}

// An op that is not an op name is never written into a log line as it came.
func TestGatewayRefusal_anOpThatIsNoOpNameIsLoggedUnnamed(t *testing.T) {
	for _, op := range []string{"", "Mailbox Deposit!", "a/b", strings.Repeat("a", 65)} {
		// MUTATION: the op written as it came — whatever a caller sends lands in the log.
		if got := loggedOp(op); got != "(unnamed)" {
			t.Fatalf("%q logged as %q", op, got)
		}
	}
	if got := loggedOp("door.keys"); got != "door.keys" {
		t.Fatalf("an op name is kept: %q", got)
	}
}
